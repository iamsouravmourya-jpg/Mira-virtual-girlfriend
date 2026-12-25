import { globalShortcut } from 'electron';
import { randomUUID } from 'node:crypto';
import type { ConfirmRequest, ConfirmResponse, ElevationScope } from '../shared/ipc';
import type { OverlayWindow } from './window';
import type { ConfirmGateLike } from '../tools/registry';

interface Pending {
  finish(res: { approved: boolean; scope?: ElevationScope }): void;
}

/** Approval comes ONLY from the on-screen card or Ctrl+Alt+Y/N, never from model output or voice. Default = deny. */
export class ConfirmGate implements ConfirmGateLike {
  private pending = new Map<string, Pending>();

  constructor(private readonly win: OverlayWindow) {}

  requestWithScope(
    r: Omit<ConfirmRequest, 'id' | 'timeoutMs'>,
    signal: AbortSignal,
  ): Promise<{ approved: boolean; scope?: ElevationScope }> {
    const id = randomUUID();
    const timeoutMs = 45_000;
    return new Promise((resolve) => {
      const onAbort = (): void => finish({ approved: false });
      const timer = setTimeout(() => finish({ approved: false }), timeoutMs);
      const finish = (res: { approved: boolean; scope?: ElevationScope }): void => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.win.send('confirm:dismiss', { id });
        this.refresh();
        resolve(res);
      };
      this.pending.set(id, { finish });
      if (signal.aborted) {
        finish({ approved: false });
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      this.refresh();
      this.win.send('confirm:request', { id, ...r, timeoutMs });
    });
  }

  async request(
    r: { toolName: string; summary: string; reason: 'policy' | 'untrusted_context' | 'civic_firewall' },
    signal: AbortSignal,
  ): Promise<boolean> {
    const res = await this.requestWithScope(r, signal);
    return res.approved;
  }

  respond(id: string, approved: boolean, scope?: ElevationScope): void {
    this.pending.get(id)?.finish({ approved, scope });
  }

  respondMsg(msg: ConfirmResponse): void {
    this.respond(msg.id, msg.approved, msg.scope);
  }

  denyAll(): void {
    for (const p of [...this.pending.values()]) p.finish({ approved: false });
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
        if (id) this.respond(id, true, 'once');
      });
      globalShortcut.register('Control+Alt+N', () => {
        const id = this.latest();
        if (id) this.respond(id, false);
      });
    }
  }
}