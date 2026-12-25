import type { FailureMemory } from '../../core/memory/failure-memory';
import type { UiaNode } from '../../shared/win-host-ipc';
import type { WinHostClient } from './win-host-client';

export class UiaBridge {
  constructor(
    private readonly host: WinHostClient,
    private readonly failureMem?: FailureMemory,
  ) {}

  async inspectTree(opts: { hwnd?: string; maxDepth?: number; maxNodes?: number; filterText?: string } = {}): Promise<{
    hwnd: string;
    root: UiaNode;
  }> {
    return this.host.call('uia.tree', opts, 6000);
  }

  async act(opts: {
    appOrOrigin?: string;
    intentKey?: string;
    refId: string;
    action: 'invoke' | 'focus' | 'set_value' | 'toggle' | 'scroll_up' | 'scroll_down' | 'click_center';
    value?: string;
  }): Promise<{ ok: boolean; error?: string }> {
    const res = await this.host.call('uia.act', {
      refId: opts.refId,
      action: opts.action,
      value: opts.value,
    });
    if (this.failureMem && opts.appOrOrigin && opts.intentKey) {
      this.failureMem.recordSelectorOutcome({
        appOrOrigin: opts.appOrOrigin,
        intentKey: opts.intentKey,
        strategy: 'uia_ref',
        selectorValue: opts.refId,
        success: res.ok,
      });
      if (!res.ok && res.error) {
        this.failureMem.recordLesson({
          domain: 'uia',
          targetKey: `${opts.appOrOrigin}#${opts.intentKey}`,
          errorSignature: res.error,
          remediation: 'Re-inspect live UIA tree before invoking or fall back to click_center/Vision.',
        });
      }
    }
    return res;
  }

  async typeUnicodeDirect(text: string, pressEnter = false): Promise<boolean> {
    const res = await this.host.call('input.unicode', { text, pressEnter });
    return res.ok;
  }
}
