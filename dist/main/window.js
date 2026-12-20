"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.OverlayWindow = void 0;
exports.resolveRendererEntry = resolveRendererEntry;
const electron_1 = require("electron");
const node_path_1 = __importDefault(require("node:path"));
/**
 * Resolves either the Vite dev server URL or the built dist/renderer/index.html.
 * Compiled path layout: dist/main/window.js -> ../renderer/index.html == dist/renderer/index.html.
 */
function resolveRendererEntry(envUrl, mainDir) {
    const trimmed = envUrl?.trim();
    if (trimmed) {
        const parsed = new URL(trimmed);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            return { kind: 'url', value: parsed.toString() };
        }
        throw new Error(`Invalid VITE_DEV_SERVER_URL protocol: ${parsed.protocol}`);
    }
    return { kind: 'file', value: node_path_1.default.resolve(mainDir, '..', 'renderer', 'index.html') };
}
class OverlayWindow {
    win;
    clickThrough = true;
    hover = false;
    confirmPending = false;
    constructor() {
        const wa = electron_1.screen.getPrimaryDisplay().workArea;
        const w = Math.min(1260, wa.width - 40);
        const h = Math.min(780, wa.height - 40);
        this.win = new electron_1.BrowserWindow({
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
                preload: node_path_1.default.resolve(__dirname, 'preload.js'),
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
                backgroundThrottling: false,
            },
        });
        electron_1.session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(wc === this.win.webContents && perm === 'media'));
        electron_1.session.defaultSession.setPermissionCheckHandler((_wc, perm) => perm === 'media');
        this.win.once('ready-to-show', () => this.win.show());
        this.apply();
        const entry = resolveRendererEntry(process.env.VITE_DEV_SERVER_URL, __dirname);
        if (entry.kind === 'url') {
            void this.win.loadURL(entry.value);
        }
        else {
            void this.win.loadFile(entry.value);
        }
    }
    send(ch, payload) {
        if (!this.win.isDestroyed())
            this.win.webContents.send(ch, payload);
    }
    toggleClickThrough() {
        this.clickThrough = !this.clickThrough;
        this.apply();
    }
    setHover(v) {
        this.hover = v;
        this.apply();
    }
    setConfirmPending(v) {
        this.confirmPending = v;
        this.apply();
    }
    setInputFocus(_focusable) {
        // Full HUD window is always focusable; no-op kept for IPC compatibility.
    }
    apply() {
        this.win.setIgnoreMouseEvents(false);
        this.send('overlay:mode', { clickThrough: false });
    }
}
exports.OverlayWindow = OverlayWindow;
