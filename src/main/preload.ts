import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { MainToRendererEvents, MiraApi, RendererToMainEvents } from '../shared/ipc';

/**
 * Typed arrays / Buffers do not reliably cross the contextBridge as bytes in every
 * Electron build (they can arrive as an empty object in the main world). Audio payloads
 * are therefore always converted to base64 strings on the wire and decoded by the
 * receiving side (renderer audio player / main orchestrator).
 */
const toBase64 = (d: unknown): string | null => {
  try {
    if (typeof d === 'string') return d;
    if (d instanceof Uint8Array) {
      let binary = '';
      const step = 0x8000;
      for (let i = 0; i < d.length; i += step) {
        binary += String.fromCharCode(...d.subarray(i, i + step));
      }
      return btoa(binary);
    }
    if (d instanceof ArrayBuffer) return toBase64(new Uint8Array(d));
    // Buffer duck-typing (main -> renderer chunks may arrive as Buffer views)
    if (d && typeof (d as { toString?: (e: string) => string }).toString === 'function') {
      const s = (d as { toString(e: string): string }).toString('base64');
      if (s && s !== '[object Object]') return s;
    }
  } catch {
    /* fall through */
  }
  return null;
};

const api: MiraApi = {
  on: (channel, cb) => {
    const listener = (_e: IpcRendererEvent, payloadIn: unknown): void => {
      let payload = payloadIn;
      if (channel === 'audio:chunk' && payload && typeof payload === 'object') {
        const c = payload as { data?: unknown };
        const b64 = toBase64(c.data);
        if (b64 !== null) payload = { ...(payload as Record<string, unknown>), data: b64 };
      }
      cb(payload as Parameters<typeof cb>[0]);
    };
    ipcRenderer.on(channel, listener);
    return () => {
      ipcRenderer.removeListener(channel, listener);
    };
  },
  send: (channel, payloadIn) => {
    let payload = payloadIn as Record<string, unknown> | undefined;
    if (channel === 'mic:audio' && payload && typeof payload === 'object') {
      const b64 = toBase64(payload.data);
      if (b64 !== null) {
        payload = { ...payload, dataB64: b64 };
        delete payload.data;
      }
    }
    ipcRenderer.send(channel, payload);
  },
};

contextBridge.exposeInMainWorld('mira', api);
