import { clipboard, shell } from 'electron';
import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { keyboard, Key, mouse, Button, Point } from '@nut-tree-fork/nut-js';
import type { WinHostClient } from '../main/os/win-host-client';

const Entry = z.object({
  id: z.string(),
  aliases: z.array(z.string()).default([]),
  kind: z.enum(['exe', 'url']),
  target: z.string(),
});
export type AppEntry = z.infer<typeof Entry>;

const DEFAULTS: AppEntry[] = [
  { id: 'notepad', aliases: ['notepad'], kind: 'exe', target: 'notepad.exe' },
  { id: 'calculator', aliases: ['calc', 'calculator'], kind: 'exe', target: 'calc.exe' },
  { id: 'explorer', aliases: ['file explorer', 'explorer', 'files'], kind: 'exe', target: 'explorer.exe' },
  { id: 'edge', aliases: ['edge', 'browser'], kind: 'exe', target: 'msedge.exe' },
  { id: 'vscode', aliases: ['vscode', 'vs code', 'code'], kind: 'exe', target: '%LOCALAPPDATA%\\Programs\\Microsoft VS Code\\Code.exe' },
  { id: 'spotify', aliases: ['spotify'], kind: 'exe', target: '%APPDATA%\\Spotify\\Spotify.exe' },
  { id: 'youtube', aliases: ['youtube'], kind: 'url', target: 'https://www.youtube.com' },
  { id: 'gmail', aliases: ['gmail', 'mail'], kind: 'url', target: 'https://mail.google.com' },
  { id: 'github', aliases: ['github'], kind: 'url', target: 'https://github.com' },
];

const expand = (s: string): string => s.replace(/%([^%]+)%/g, (_m, v: string) => process.env[v] ?? '');

/** Explicit allowlist (defaults + userData/allowlist.json overrides). Nothing outside it can be launched. */
export class AppLauncher {
  private readonly entries: AppEntry[];

  constructor(overrideFile: string) {
    let extra: AppEntry[] = [];
    if (existsSync(overrideFile)) {
      try {
        extra = z.array(Entry).parse(JSON.parse(readFileSync(overrideFile, 'utf8')));
      } catch (err) {
        console.warn(`[AppLauncher] Ignoring invalid allowlist (${overrideFile}):`, err instanceof Error ? err.message : String(err));
      }
    }
    const merged = new Map(DEFAULTS.map((e) => [e.id, e]));
    for (const e of extra) merged.set(e.id, e);
    this.entries = [...merged.values()];
  }

  names(): string[] {
    return this.entries.map((e) => e.id);
  }

  async launch(nameOrPath: string): Promise<string> {
    const q = nameOrPath.trim().toLowerCase();
    const e = this.entries.find(
      (x) =>
        x.id === q ||
        x.aliases.some((alias) => alias.toLowerCase() === q) ||
        x.target.toLowerCase() === q ||
        expand(x.target).toLowerCase() === q,
    );
    if (!e) throw new Error(`"${nameOrPath}" is not on the allowlist. Allowed: ${this.names().join(', ')}`);
    if (e.kind === 'url') {
      await shell.openExternal(e.target);
      return e.id;
    }
    const err = await shell.openPath(expand(e.target));
    if (err) throw new Error(err);
    await new Promise((r) => setTimeout(r, 800));
    return e.id;
  }
}

const KEY_MAP: Readonly<Record<string, Key>> = {
  ctrl: Key.LeftControl,
  control: Key.LeftControl,
  alt: Key.LeftAlt,
  shift: Key.LeftShift,
  win: Key.LeftSuper,
  windows: Key.LeftSuper,
  cmd: Key.LeftSuper,
  super: Key.LeftSuper,
  enter: Key.Enter,
  return: Key.Enter,
  tab: Key.Tab,
  esc: Key.Escape,
  escape: Key.Escape,
  space: Key.Space,
  backspace: Key.Backspace,
  delete: Key.Delete,
  up: Key.Up,
  down: Key.Down,
  left: Key.Left,
  right: Key.Right,
  home: Key.Home,
  end: Key.End,
  pageup: Key.PageUp,
  pagedown: Key.PageDown,
  a: Key.A, b: Key.B, c: Key.C, d: Key.D, e: Key.E, f: Key.F, g: Key.G, h: Key.H, i: Key.I,
  j: Key.J, k: Key.K, l: Key.L, m: Key.M, n: Key.N, o: Key.O, p: Key.P, q: Key.Q, r: Key.R,
  s: Key.S, t: Key.T, u: Key.U, v: Key.V, w: Key.W, x: Key.X, y: Key.Y, z: Key.Z,
  '0': Key.Num0, '1': Key.Num1, '2': Key.Num2, '3': Key.Num3, '4': Key.Num4,
  '5': Key.Num5, '6': Key.Num6, '7': Key.Num7, '8': Key.Num8, '9': Key.Num9,
  f1: Key.F1, f2: Key.F2, f3: Key.F3, f4: Key.F4, f5: Key.F5, f6: Key.F6,
  f7: Key.F7, f8: Key.F8, f9: Key.F9, f10: Key.F10, f11: Key.F11, f12: Key.F12,
};

function toKey(name: string): Key {
  const key = KEY_MAP[name.trim().toLowerCase()];
  if (key === undefined) throw new Error(`Unsupported key "${name}"`);
  return key;
}

export type MediaAction = 'play_pause' | 'next' | 'prev' | 'volume_up' | 'volume_down' | 'mute';

const MEDIA: Readonly<Record<MediaAction, Key>> = {
  play_pause: Key.AudioPlay,
  next: Key.AudioNext,
  prev: Key.AudioPrev,
  volume_up: Key.AudioVolUp,
  volume_down: Key.AudioVolDown,
  mute: Key.AudioMute,
};

export class InputDriver {
  constructor(private readonly winHost?: WinHostClient) {
    keyboard.config.autoDelayMs = 8;
    mouse.config.autoDelayMs = 15;
  }

  /**
   * Prefers native Win32 SendInput KEYEVENTF_UNICODE via WinHost (zero clipboard mutation),
   * falling back to nut-js / clipboard restore when WinHost is unavailable.
   */
  async typeText(text: string): Promise<void> {
    if (this.winHost?.isConnected) {
      try {
        const res = await this.winHost.call('input.unicode', { text, pressEnter: false }, 4000);
        if (res.ok) return;
      } catch {
        /* fall back below */
      }
    }

    if (/[^\x20-\x7E]/.test(text)) {
      const prev = clipboard.readText();
      clipboard.writeText(text);
      try {
        await this.hotkey(['ctrl', 'v']);
        await new Promise((r) => setTimeout(r, 260));
      } finally {
        if (clipboard.readText() === text) clipboard.writeText(prev);
      }
      return;
    }
    await keyboard.type(text);
  }

  async typeAndSend(text: string): Promise<void> {
    if (this.winHost?.isConnected) {
      try {
        const res = await this.winHost.call('input.unicode', { text, pressEnter: true }, 4000);
        if (res.ok) return;
      } catch {
        /* fall back below */
      }
    }
    await this.typeText(text);
    await new Promise((r) => setTimeout(r, 120));
    await keyboard.pressKey(Key.Enter);
    await keyboard.releaseKey(Key.Enter);
  }

  async hotkey(keys: string[]): Promise<void> {
    const codes = keys.map(toKey);
    await keyboard.pressKey(...codes);
    await keyboard.releaseKey(...[...codes].reverse());
  }

  async media(action: MediaAction, repeat = 1): Promise<void> {
    const count = Math.max(1, Math.min(10, Math.round(repeat)));
    const key = MEDIA[action];
    for (let i = 0; i < count; i++) {
      await keyboard.pressKey(key);
      await keyboard.releaseKey(key);
    }
  }

  async click(x: number, y: number, button: 'left' | 'right', double: boolean): Promise<void> {
    await mouse.setPosition(new Point(Math.round(x), Math.round(y)));
    const btn = button === 'left' ? Button.LEFT : Button.RIGHT;
    if (double) await mouse.doubleClick(btn);
    else await mouse.click(btn);
  }

  async scroll(direction: 'up' | 'down', amount = 4): Promise<void> {
    const steps = Math.max(1, Math.min(20, Math.round(amount))) * 120;
    if (direction === 'up') await mouse.scrollUp(steps);
    else await mouse.scrollDown(steps);
  }
}