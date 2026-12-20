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

export class OverlayWindow {
  readonly win: BrowserWindow;
  private clickThrough = true;
  private hover = false;
  private confirmPending = false;

  constructor() {
    const wa = screen.getPrimaryDisplay().workArea;
    const w = Math.min(1400, wa.width - 40);
    const h = Math.min(900, wa.height - 40);
    this.win = new BrowserWindow({
      width: w,
      height: h,
      x: wa.x + Math.round((wa.width - w) / 2),
      y: wa.y + Math.round((wa.height - h) / 2),
      minWidth: 920,
      minHeight: 600,
      frame: false,
      transparent: false,
      backgroundColor: '#060a14',
      resizable: true,
      hasShadow: true,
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
    session.defaultSession.setPermissionRequestHandler((wc, perm, cb) =>
      cb(wc === this.win.webContents && perm === 'media'),
    );
    session.defaultSession.setPermissionCheckHandler((_wc, perm) => perm === 'media');
    this.win.once('ready-to-show', () => this.win.show());
    this.apply();

    const entry = resolveRendererEntry(process.env.VITE_DEV_SERVER_URL, __dirname);
    if (entry.kind === 'url') {
      void this.win.loadURL(entry.value);
    } else {
      void this.win.loadFile(entry.value);
    }
  }

  send<K extends keyof MainToRendererEvents>(ch: K, payload: MainToRendererEvents[K]): void {
    if (!this.win.isDestroyed()) this.win.webContents.send(ch, payload);
  }

  toggleClickThrough(): void {
    this.clickThrough = !this.clickThrough;
    this.apply();
  }

  setHover(v: boolean): void {
    this.hover = v;
    this.apply();
  }

  setConfirmPending(v: boolean): void {
    this.confirmPending = v;
    this.apply();
  }

  setInputFocus(_focusable: boolean): void {
    // Full HUD window is always focusable; no-op kept for IPC compatibility.
  }

  private apply(): void {
    this.win.setIgnoreMouseEvents(false);
    this.send('overlay:mode', { clickThrough: false });
  }
}