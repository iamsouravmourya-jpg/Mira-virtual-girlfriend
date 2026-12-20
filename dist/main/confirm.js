"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ConfirmGate = void 0;
const electron_1 = require("electron");
const node_crypto_1 = require("node:crypto");
/** Approval comes ONLY from the on-screen card or Ctrl+Alt+Y/N, never from model output or voice. Default = deny. */
class ConfirmGate {
    win;
    pending = new Map();
    constructor(win) {
        this.win = win;
    }
    request(r, signal) {
        const id = (0, node_crypto_1.randomUUID)();
        const timeoutMs = 30_000;
        return new Promise((resolve) => {
            const onAbort = () => finish(false);
            const timer = setTimeout(() => finish(false), timeoutMs);
            const finish = (ok) => {
                if (!this.pending.delete(id))
                    return;
                clearTimeout(timer);
                signal.removeEventListener('abort', onAbort);
                this.win.send('confirm:dismiss', { id });
                this.refresh();
                resolve(ok);
            };
            this.pending.set(id, { finish });
            if (signal.aborted) {
                finish(false);
                return;
            }
            signal.addEventListener('abort', onAbort, { once: true });
            this.refresh();
            this.win.send('confirm:request', { id, ...r, timeoutMs });
        });
    }
    respond(id, approved) {
        this.pending.get(id)?.finish(approved); // unknown/expired ids are ignored
    }
    denyAll() {
        for (const p of [...this.pending.values()])
            p.finish(false);
    }
    latest() {
        return [...this.pending.keys()].pop();
    }
    refresh() {
        this.win.setConfirmPending(this.pending.size > 0);
        electron_1.globalShortcut.unregister('Control+Alt+Y');
        electron_1.globalShortcut.unregister('Control+Alt+N');
        if (this.pending.size > 0) {
            electron_1.globalShortcut.register('Control+Alt+Y', () => {
                const id = this.latest();
                if (id)
                    this.respond(id, true);
            });
            electron_1.globalShortcut.register('Control+Alt+N', () => {
                const id = this.latest();
                if (id)
                    this.respond(id, false);
            });
        }
    }
}
exports.ConfirmGate = ConfirmGate;
