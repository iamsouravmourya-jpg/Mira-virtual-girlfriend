export interface WindowSnapshot {
  hwnd: string;
  pid: number;
  processName: string;
  exePath: string;
  title: string;
  className: string;
  active: boolean;
  dpi: number;
  rect: { x: number; y: number; w: number; h: number };
}

export type UiaPattern = 'Invoke' | 'Value' | 'Toggle' | 'Scroll' | 'SelectionItem';

export interface UiaNode {
  refId: string;
  automationId: string;
  name: string;
  controlType: string;
  className: string;
  rect: { x: number; y: number; w: number; h: number; dpi: number };
  patterns: UiaPattern[];
  valuePreview?: string;
  enabled: boolean;
  offscreen: boolean;
  children?: UiaNode[];
}

export interface EverythingHit {
  path: string;
  name: string;
  size: number;
  mtimeMs: number;
  isDir: boolean;
}

export interface WinHostRpc {
  'host.ping': { params: Record<string, never>; result: { ok: boolean; pid: number; uptimeSec: number; jobBound: boolean } };
  'host.bindJob': { params: { pid: number }; result: { ok: boolean } };
  'window.list': { params: { includeCloaked?: boolean }; result: { active: WindowSnapshot | null; windows: WindowSnapshot[] } };
  'window.focus': { params: { hwnd?: string; query?: string }; result: { ok: boolean; window?: WindowSnapshot } };
  'uia.tree': { params: { hwnd?: string; maxDepth?: number; maxNodes?: number; filterText?: string }; result: { hwnd: string; root: UiaNode } };
  'uia.act': {
    params: { refId: string; action: 'invoke' | 'focus' | 'set_value' | 'toggle' | 'scroll_up' | 'scroll_down' | 'click_center'; value?: string };
    result: { ok: boolean; error?: string };
  };
  'input.unicode': { params: { text: string; pressEnter?: boolean }; result: { ok: boolean } };
  'search.everything': { params: { query: string; roots: string[]; limit?: number }; result: { backend: 'everything' | 'fs_walk'; hits: EverythingHit[] } };
}

export interface WinHostFocusEvent {
  event: 'os:focus_changed';
  params: WindowSnapshot;
}
