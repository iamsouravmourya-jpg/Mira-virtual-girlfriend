import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { MiraApi } from '../shared/ipc';

const api: MiraApi = {
  on: (channel, cb) => {
    const listener = (_e: IpcRendererEvent, payload: Parameters<typeof cb>[0]): void => cb(payload);
    ipcRenderer.on(channel, listener);
    return () => {
      ipcRenderer.removeListener(channel, listener);
    };
  },
  send: (channel, payload) => ipcRenderer.send(channel, payload),
};

contextBridge.exposeInMainWorld('mira', api);