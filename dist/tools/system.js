"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.InputDriver = exports.AppLauncher = void 0;
const electron_1 = require("electron");
const node_fs_1 = require("node:fs");
const zod_1 = require("zod");
const nut_js_1 = require("@nut-tree-fork/nut-js");
const Entry = zod_1.z.object({
    id: zod_1.z.string(),
    aliases: zod_1.z.array(zod_1.z.string()).default([]),
    kind: zod_1.z.enum(['exe', 'url']),
    target: zod_1.z.string(),
});
const DEFAULTS = [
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
const expand = (s) => s.replace(/%([^%]+)%/g, (_m, v) => process.env[v] ?? '');
/** Explicit allowlist (defaults + userData/allowlist.json overrides). Nothing outside it can be launched. */
class AppLauncher {
    entries;
    constructor(overrideFile) {
        const extra = (0, node_fs_1.existsSync)(overrideFile) ? zod_1.z.array(Entry).parse(JSON.parse((0, node_fs_1.readFileSync)(overrideFile, 'utf8'))) : [];
        const merged = new Map(DEFAULTS.map((e) => [e.id, e]));
        for (const e of extra)
            merged.set(e.id, e);
        this.entries = [...merged.values()];
    }
    names() {
        return this.entries.map((e) => e.id);
    }
    async launch(nameOrPath) {
        const q = nameOrPath.trim().toLowerCase();
        const e = this.entries.find((x) => x.id === q ||
            x.aliases.some((alias) => alias.toLowerCase() === q) ||
            x.target.toLowerCase() === q ||
            expand(x.target).toLowerCase() === q);
        if (!e)
            throw new Error(`"${nameOrPath}" is not on the allowlist. Allowed: ${this.names().join(', ')}`);
        if (e.kind === 'url') {
            await electron_1.shell.openExternal(e.target);
            return e.id;
        }
        const err = await electron_1.shell.openPath(expand(e.target)); // ShellExecute: resolves App Paths / PATH
        if (err)
            throw new Error(err);
        await new Promise((r) => setTimeout(r, 800)); // let the launched window appear and gain focus
        return e.id;
    }
}
exports.AppLauncher = AppLauncher;
// Explicit Key lookup avoids unsafe keyof typeof Key dynamic indexing under strict: true.
const KEY_MAP = {
    ctrl: nut_js_1.Key.LeftControl,
    control: nut_js_1.Key.LeftControl,
    alt: nut_js_1.Key.LeftAlt,
    shift: nut_js_1.Key.LeftShift,
    win: nut_js_1.Key.LeftSuper,
    windows: nut_js_1.Key.LeftSuper,
    cmd: nut_js_1.Key.LeftSuper,
    super: nut_js_1.Key.LeftSuper,
    enter: nut_js_1.Key.Enter,
    return: nut_js_1.Key.Enter,
    tab: nut_js_1.Key.Tab,
    esc: nut_js_1.Key.Escape,
    escape: nut_js_1.Key.Escape,
    space: nut_js_1.Key.Space,
    backspace: nut_js_1.Key.Backspace,
    delete: nut_js_1.Key.Delete,
    up: nut_js_1.Key.Up,
    down: nut_js_1.Key.Down,
    left: nut_js_1.Key.Left,
    right: nut_js_1.Key.Right,
    home: nut_js_1.Key.Home,
    end: nut_js_1.Key.End,
    pageup: nut_js_1.Key.PageUp,
    pagedown: nut_js_1.Key.PageDown,
    a: nut_js_1.Key.A, b: nut_js_1.Key.B, c: nut_js_1.Key.C, d: nut_js_1.Key.D, e: nut_js_1.Key.E, f: nut_js_1.Key.F, g: nut_js_1.Key.G, h: nut_js_1.Key.H, i: nut_js_1.Key.I,
    j: nut_js_1.Key.J, k: nut_js_1.Key.K, l: nut_js_1.Key.L, m: nut_js_1.Key.M, n: nut_js_1.Key.N, o: nut_js_1.Key.O, p: nut_js_1.Key.P, q: nut_js_1.Key.Q, r: nut_js_1.Key.R,
    s: nut_js_1.Key.S, t: nut_js_1.Key.T, u: nut_js_1.Key.U, v: nut_js_1.Key.V, w: nut_js_1.Key.W, x: nut_js_1.Key.X, y: nut_js_1.Key.Y, z: nut_js_1.Key.Z,
    '0': nut_js_1.Key.Num0, '1': nut_js_1.Key.Num1, '2': nut_js_1.Key.Num2, '3': nut_js_1.Key.Num3, '4': nut_js_1.Key.Num4,
    '5': nut_js_1.Key.Num5, '6': nut_js_1.Key.Num6, '7': nut_js_1.Key.Num7, '8': nut_js_1.Key.Num8, '9': nut_js_1.Key.Num9,
    f1: nut_js_1.Key.F1, f2: nut_js_1.Key.F2, f3: nut_js_1.Key.F3, f4: nut_js_1.Key.F4, f5: nut_js_1.Key.F5, f6: nut_js_1.Key.F6,
    f7: nut_js_1.Key.F7, f8: nut_js_1.Key.F8, f9: nut_js_1.Key.F9, f10: nut_js_1.Key.F10, f11: nut_js_1.Key.F11, f12: nut_js_1.Key.F12,
};
function toKey(name) {
    const key = KEY_MAP[name.trim().toLowerCase()];
    if (key === undefined)
        throw new Error(`Unsupported key "${name}"`);
    return key;
}
const MEDIA = {
    play_pause: nut_js_1.Key.AudioPlay,
    next: nut_js_1.Key.AudioNext,
    prev: nut_js_1.Key.AudioPrev,
    volume_up: nut_js_1.Key.AudioVolUp,
    volume_down: nut_js_1.Key.AudioVolDown,
    mute: nut_js_1.Key.AudioMute,
};
class InputDriver {
    constructor() {
        nut_js_1.keyboard.config.autoDelayMs = 8;
        nut_js_1.mouse.config.autoDelayMs = 15;
    }
    async typeText(text) {
        await nut_js_1.keyboard.type(text);
    }
    async hotkey(keys) {
        const codes = keys.map(toKey);
        await nut_js_1.keyboard.pressKey(...codes);
        await nut_js_1.keyboard.releaseKey(...[...codes].reverse());
    }
    async media(action, repeat = 1) {
        const count = Math.max(1, Math.min(10, Math.round(repeat)));
        const key = MEDIA[action];
        for (let i = 0; i < count; i++) {
            await nut_js_1.keyboard.pressKey(key);
            await nut_js_1.keyboard.releaseKey(key);
        }
    }
    async click(x, y, button, double) {
        await nut_js_1.mouse.setPosition(new nut_js_1.Point(Math.round(x), Math.round(y)));
        const btn = button === 'left' ? nut_js_1.Button.LEFT : nut_js_1.Button.RIGHT;
        if (double)
            await nut_js_1.mouse.doubleClick(btn);
        else
            await nut_js_1.mouse.click(btn);
    }
}
exports.InputDriver = InputDriver;
