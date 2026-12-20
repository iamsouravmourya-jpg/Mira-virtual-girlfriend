import { globalShortcut } from 'electron';

export interface HotkeyHandlers {
  pttDown(): void;
  pttUp(): void;
  cancel(): void;
  toggleClickThrough(): void;
}

/** Hold Ctrl+Space = push-to-talk (needs key-up, so uiohook). Falls back to toggle mode if the native hook is unavailable. */
export function registerHotkeys(h: HotkeyHandlers): () => void {
  globalShortcut.register('Control+Alt+M', h.toggleClickThrough);
  try {
    const { uIOhook, UiohookKey } = require('uiohook-napi') as typeof import('uiohook-napi');
    let ctrl = false;
    let space = false;
    let ptt = false;
    const isCtrl = (k: number): boolean => k === UiohookKey.Ctrl || k === UiohookKey.CtrlRight;
    uIOhook.on('keydown', (e) => {
      if (isCtrl(e.keycode)) ctrl = true;
      if (e.keycode === UiohookKey.Space) space = true;
      if (e.keycode === UiohookKey.Escape) h.cancel(); // not swallowed; orchestrator ignores it when idle
      if (ctrl && space && !ptt) {
        ptt = true;
        h.pttDown();
      }
    });
    uIOhook.on('keyup', (e) => {
      if (isCtrl(e.keycode)) ctrl = false;
      if (e.keycode === UiohookKey.Space) space = false;
      if (ptt && !(ctrl && space)) {
        ptt = false;
        h.pttUp();
      }
    });
    uIOhook.start();
    return () => {
      try {
        uIOhook.stop();
      } catch {
        /* ignore native hook teardown error during Windows sleep/exit */
      }
      globalShortcut.unregisterAll();
    };
  } catch {
    let on = false;
    globalShortcut.register('Control+Space', () => {
      on = !on;
      if (on) h.pttDown();
      else h.pttUp();
    });
    globalShortcut.register('Control+Alt+X', h.cancel); // Escape cannot be globally registered without stealing it
    return () => globalShortcut.unregisterAll();
  }
}