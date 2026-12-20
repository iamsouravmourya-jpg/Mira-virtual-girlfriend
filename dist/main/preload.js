// src/main/preload.ts
var import_electron = require("electron");
var toBase64 = (d) => {
  try {
    if (typeof d === "string") return d;
    if (d instanceof Uint8Array) {
      let binary = "";
      const step = 32768;
      for (let i = 0; i < d.length; i += step) {
        binary += String.fromCharCode(...d.subarray(i, i + step));
      }
      return btoa(binary);
    }
    if (d instanceof ArrayBuffer) return toBase64(new Uint8Array(d));
    if (d && typeof d.toString === "function") {
      const s = d.toString("base64");
      if (s && s !== "[object Object]") return s;
    }
  } catch {
  }
  return null;
};
var api = {
  on: (channel, cb) => {
    const listener = (_e, payloadIn) => {
      let payload = payloadIn;
      if (channel === "audio:chunk" && payload && typeof payload === "object") {
        const c = payload;
        const b64 = toBase64(c.data);
        if (b64 !== null) payload = { ...payload, data: b64 };
      }
      cb(payload);
    };
    import_electron.ipcRenderer.on(channel, listener);
    return () => {
      import_electron.ipcRenderer.removeListener(channel, listener);
    };
  },
  send: (channel, payloadIn) => {
    let payload = payloadIn;
    if (channel === "mic:audio" && payload && typeof payload === "object") {
      const b64 = toBase64(payload.data);
      if (b64 !== null) {
        payload = { ...payload, dataB64: b64 };
        delete payload.data;
      }
    }
    import_electron.ipcRenderer.send(channel, payload);
  }
};
import_electron.contextBridge.exposeInMainWorld("mira", api);
