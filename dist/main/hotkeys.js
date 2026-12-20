"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerHotkeys = registerHotkeys;
const electron_1 = require("electron");
/** Hold Ctrl+Space = push-to-talk (needs key-up, so uiohook). Falls back to toggle mode if the native hook is unavailable. */
function registerHotkeys(h) {
    electron_1.globalShortcut.register('Control+Alt+M', h.toggleClickThrough);
    try {
        const { uIOhook, UiohookKey } = require('uiohook-napi');
        let ctrl = false;
        let space = false;
        let ptt = false;
        const isCtrl = (k) => k === UiohookKey.Ctrl || k === UiohookKey.CtrlRight;
        uIOhook.on('keydown', (e) => {
            if (isCtrl(e.keycode))
                ctrl = true;
            if (e.keycode === UiohookKey.Space)
                space = true;
            if (e.keycode === UiohookKey.Escape)
                h.cancel(); // not swallowed; orchestrator ignores it when idle
            if (ctrl && space && !ptt) {
                ptt = true;
                h.pttDown();
            }
        });
        uIOhook.on('keyup', (e) => {
            if (isCtrl(e.keycode))
                ctrl = false;
            if (e.keycode === UiohookKey.Space)
                space = false;
            if (ptt && !(ctrl && space)) {
                ptt = false;
                h.pttUp();
            }
        });
        uIOhook.start();
        return () => {
            uIOhook.stop();
            electron_1.globalShortcut.unregisterAll();
        };
    }
    catch {
        let on = false;
        electron_1.globalShortcut.register('Control+Space', () => {
            on = !on;
            if (on)
                h.pttDown();
            else
                h.pttUp();
        });
        electron_1.globalShortcut.register('Control+Alt+X', h.cancel); // Escape cannot be globally registered without stealing it
        return () => electron_1.globalShortcut.unregisterAll();
    }
}
