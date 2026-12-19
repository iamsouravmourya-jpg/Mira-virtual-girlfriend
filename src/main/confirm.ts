import { globalShortcut } from 'electron';
import { randomUUID } from 'node:crypto';
import type { OverlayWindow } from './window';
import type { ConfirmGateLike } from '../tools/registry';

interface Pending {
  finish(ok: boolean): void;
}

/** Approval comes ONLY from the on-screen card or Ctrl+Alt+Y/N, never from model output or voice. Default = deny. */
export class ConfirmGate implements ConfirmGateLike {
  private pending = new Map<string, Pending>();

  constructor(private readonly win: OverlayWindow) {}

  request(
    r: { toolName: string; summary: string; reason: 'policy' | 'untrusted_context' },
    signal: AbortSignal,
  ): Promise<boolean> {
    const id = randomUUID();
    const timeoutMs = 30_000;
    return new Promise<boolean>((resolve) => {
      const onAbort = (): void => finish(false);
      const timer = setTimeout(() => finish(false), timeoutMs);
      const finish = (ok: boolean): void => {
        if (!this.pending.delete(id)) return;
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

  respond(id: string, approved: boolean): void {
    this.pending.get(id)?.finish(approved); // unknown/expired ids are ignored
  }

  denyAll(): void {
    for (const p of [...this.pending.values()]) p.finish(false);
  }

  private latest(): string | undefined {
    return [...this.pending.keys()].pop();
  }

  private refresh(): void {
    this.win.setConfirmPending(this.pending.size > 0);
    globalShortcut.unregister('Control+Alt+Y');
    globalShortcut.unregister('Control+Alt+N');
    if (this.pending.size > 0) {
      globalShortcut.register('Control+Alt+Y', () => {
        const id = this.latest();
        if (id) this.respond(id, true);
      });
      globalShortcut.register('Control+Alt+N', () => {
        const id = this.latest();
        if (id) this.respond(id, false);
      });
    }
  }
}