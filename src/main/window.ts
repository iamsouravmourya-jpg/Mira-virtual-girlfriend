import { BrowserWindow, screen, session } from 'electron';
import path from 'node:path';
import type { MainToRendererEvents } from '../shared/ipc';

export type RendererEntry = { kind: 'url'; value: string } | { kind: 'file'; value: string };

/**
 * Resolves either the Vite dev server URL or the built dist/renderer/index.html.
 * Compiled path layout: dist/main/window.js -> ../renderer/index.html == dist/renderer/index.html.
 */
export function resolveRendererEntry(envUrl: string | undefined, mainDir: string): RendererEntry {
  const trimmed = envUrl?.trim();
  if (trimmed) {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return { kind: 'url', value: parsed.toString() };
    }
    throw new Error(`Invalid VITE_DEV_SERVER_URL protocol: ${parsed.protocol}`);
  }
  return { kind: 'file', value: path.resolve(mainDir, '..', 'renderer', 'index.html') };
}

function isLocalOrFileRendererUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  if (rawUrl.startsWith('file://')) return true;
  try {
    const u = new URL(rawUrl);
    return (u.protocol === 'http:' || u.protocol === 'https:') && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
  } catch {
    return false;
  }
}

export class OverlayWindow {
  readonly win: BrowserWindow;
  private clickThrough = false;
  private hover = false;
  private confirmPending = false;

  constructor() {
    const wa = screen.getPrimaryDisplay().workArea;
    const margin = Math.max(16, Math.round(wa.width * 0.02));
    const w = Math.max(480, Math.min(1400, wa.width - 2 * margin));
    const h = Math.max(420, Math.min(940, wa.height - 2 * margin));
    const maxWidth = Math.max(480, wa.width);
    const maxHeight = Math.max(420, wa.height);
    this.win = new BrowserWindow({
      width: Math.min(w, maxWidth),
      height: Math.min(h, maxHeight),
      x: wa.x + Math.max(0, Math.round((wa.width - Math.min(w, maxWidth)) / 2)),
      y: wa.y + Math.max(0, Math.round((wa.height - Math.min(h, maxHeight)) / 2)),
      minWidth: Math.min(760, maxWidth),
      minHeight: Math.min(520, maxHeight),
      maxWidth,
      maxHeight,
      useContentSize: true,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: true,
      hasShadow: false,
      alwaysOnTop: false,
      skipTaskbar: false,
      show: false,
      focusable: true,
      webPreferences: {
        preload: path.resolve(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });

    this.win.on('move', () => this.clampToWorkArea());
    screen.on('display-metrics-changed', () => this.clampToWorkArea());

    // Hardened navigation & popup lock: renderer must never navigate off local app or spawn BrowserWindows.
    this.win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    this.win.webContents.on('will-navigate', (event, targetUrl) => {
      if (!isLocalOrFileRendererUrl(targetUrl)) {
        event.preventDefault();
        console.warn(`[ammu] Blocked unexpected renderer navigation: ${targetUrl}`);
      }
    });

    const isOurRenderer = (url: string): boolean => isLocalOrFileRendererUrl(url);
    const urlOf = (wc: Electron.WebContents | null): string => {
      try {
        return wc?.getURL() ?? this.win.webContents.getURL();
      } catch {
        return 'file://';
      }
    };
    session.defaultSession.setPermissionRequestHandler((wc, perm, cb) =>
      cb(perm === 'media' && (wc === this.win.webContents || isOurRenderer(urlOf(wc)))),
    );
    session.defaultSession.setPermissionCheckHandler((wc, perm) =>
      perm === 'media' && ((wc ?? this.win.webContents) === this.win.webContents || isOurRenderer(urlOf(wc))),
    );

    const fallbackFile = path.resolve(__dirname, '..', 'renderer', 'index.html');
    let triedFileFallback = false;
    this.win.webContents.on('did-fail-load', (_ev, errorCode, errorDesc, validatedUrl, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return;
      console.warn(`[ammu] Renderer failed to load (${errorCode} ${errorDesc}) for ${validatedUrl}`);
      if (!triedFileFallback && validatedUrl.startsWith('http')) {
        triedFileFallback = true;
        void this.win.loadFile(fallbackFile);
      }
    });
    this.win.webContents.on('render-process-gone', (_ev, details) => {
      console.error(`[ammu] Renderer process exited (${details.reason}).`);
    });

    this.win.once('ready-to-show', () => this.win.show());
    this.apply();

    const entry = resolveRendererEntry(process.env.VITE_DEV_SERVER_URL, __dirname);
    if (entry.kind === 'url') {
      void session.defaultSession
        .clearCache()
        .catch(() => undefined)
        .finally(() => {
          if (!this.win.isDestroyed()) void this.win.loadURL(entry.value);
        });
    } else {
      triedFileFallback = true;
      void session.defaultSession
        .clearCache()
        .catch(() => undefined)
        .finally(() => {
          if (!this.win.isDestroyed()) void this.win.loadFile(entry.value);
        });
    }
  }

  private clampToWorkArea(): void {
    if (this.win.isDestroyed() || this.win.isMaximized() || this.win.isFullScreen()) return;
    const wa = screen.getPrimaryDisplay().workArea;
    const [w, h] = this.win.getSize();
    const [x, y] = this.win.getPosition();
    const nx = Math.min(Math.max(x, wa.x), wa.x + Math.max(0, wa.width - w));
    const ny = Math.min(Math.max(y, wa.y), wa.y + Math.max(0, wa.height - h));
    if (nx !== x || ny !== y) this.win.setPosition(Math.round(nx), Math.round(ny), false);
  }

  send<K extends keyof MainToRendererEvents>(ch: K, payload: MainToRendererEvents[K]): void {
    if (!this.win.isDestroyed()) this.win.webContents.send(ch, payload);
  }

  toggleClickThrough(): void {
    this.clickThrough = !this.clickThrough;
    this.apply();
  }

  isClickThrough(): boolean {
    return this.clickThrough;
  }

  setHover(v: boolean): void {
    if (this.hover === v) return;
    this.hover = v;
    this.apply();
  }

  setConfirmPending(v: boolean): void {
    this.confirmPending = v;
    this.apply();
  }

  setInputFocus(_focusable: boolean): void {
    if (!this.win.isDestroyed() && !this.win.isFocused()) this.win.focus();
  }

  /**
   * Real mouse input is the DEFAULT (clickThrough starts false): every button, input and card
   * receives normal OS clicks immediately. setIgnoreMouseEvents(true, {forward:true}) is only
   * armed while the user explicitly enabled Click-Through Mode, and hovering interactive UI
   * (ui:interactive) or a pending confirm card always re-grabs real input.
   */
  private apply(): void {
    const ignore = this.clickThrough && !this.hover && !this.confirmPending;
    if (!this.win.isDestroyed()) {
      if (ignore) this.win.setIgnoreMouseEvents(true, { forward: true });
      else this.win.setIgnoreMouseEvents(false);
    }
    this.send('overlay:mode', { clickThrough: this.clickThrough });
  }
}
