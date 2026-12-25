import net from 'node:net';
import type { WinHostFocusEvent, WinHostRpc, WindowSnapshot } from '../../shared/win-host-ipc';

interface PendingRpc {
  resolve(v: unknown): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout;
}

/**
 * Length-prefixed JSON-RPC 2.0 Named Pipe client connecting to Ammu.WinHost.exe.
 * Falls back gracefully when running on non-Windows dev/CI machines or before WinHost binary is compiled.
 */
export class WinHostClient {
  private socket: net.Socket | null = null;
  private rxBuf = Buffer.alloc(0);
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private connectPromise: Promise<boolean> | null = null;
  private activeWindow: WindowSnapshot | null = null;
  private focusListeners = new Set<(w: WindowSnapshot) => void>();

  constructor(private readonly pipeName = `ammu-win11-${process.pid}`) {}

  get pipePath(): string {
    return process.platform === 'win32' ? `\\\\.\\pipe\\${this.pipeName}` : `/tmp/${this.pipeName}.sock`;
  }

  get isConnected(): boolean {
    return Boolean(this.socket && !this.socket.destroyed);
  }

  get lastActiveWindow(): WindowSnapshot | null {
    return this.activeWindow;
  }

  onFocusChanged(cb: (w: WindowSnapshot) => void): () => void {
    this.focusListeners.add(cb);
    return () => this.focusListeners.delete(cb);
  }

  async connect(timeoutMs = 1500): Promise<boolean> {
    if (this.isConnected) return true;
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (ok: boolean): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.connectPromise = null;
        resolve(ok);
      };
      const sock = net.createConnection(this.pipePath);
      const timer = setTimeout(() => {
        sock.removeAllListeners();
        sock.destroy();
        finish(false);
      }, timeoutMs);

      sock.once('connect', () => {
        this.socket = sock;
        this.attachSocket(sock);
        finish(true);
      });
      sock.once('error', () => {
        sock.removeAllListeners();
        sock.destroy();
        finish(false);
      });
    });
    return this.connectPromise;
  }

  private attachSocket(sock: net.Socket): void {
    sock.on('data', (chunk: Buffer) => {
      if (this.rxBuf.length + chunk.length > 24 * 1024 * 1024) {
        this.disconnect();
        return;
      }
      this.rxBuf = Buffer.concat([this.rxBuf, chunk]);
      while (this.rxBuf.length >= 4) {
        const len = this.rxBuf.readInt32LE(0);
        if (len <= 0 || len > 16 * 1024 * 1024) {
          this.disconnect();
          return;
        }
        if (this.rxBuf.length < 4 + len) break;
        const body = this.rxBuf.subarray(4, 4 + len).toString('utf8');
        this.rxBuf = this.rxBuf.subarray(4 + len);
        this.handleMessage(body);
      }
    });
    sock.on('close', () => this.disconnect());
    sock.on('error', () => this.disconnect());
  }

  private handleMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof msg.event === 'string' && msg.event === 'os:focus_changed') {
      const ev = msg as unknown as WinHostFocusEvent;
      this.activeWindow = ev.params;
      for (const cb of this.focusListeners) cb(ev.params);
      return;
    }
    const id = typeof msg.id === 'number' ? msg.id : -1;
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    if (msg.error && typeof msg.error === 'object') {
      const errMsg = String((msg.error as { message?: unknown }).message ?? 'WinHost RPC error');
      p.reject(new Error(errMsg));
    } else {
      p.resolve(msg.result);
    }
  }

  async call<M extends keyof WinHostRpc>(
    method: M,
    params: WinHostRpc[M]['params'],
    timeoutMs = 5000,
  ): Promise<WinHostRpc[M]['result']> {
    if (!this.isConnected) {
      const ok = await this.connect(1200);
      if (!ok) throw new Error('Win11 native host pipe is unavailable.');
    }
    const sock = this.socket;
    if (!sock || sock.destroyed) throw new Error('WinHost socket disconnected.');

    const id = this.nextId++;
    const payload = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }), 'utf8');
    const frame = Buffer.allocUnsafe(4 + payload.length);
    frame.writeInt32LE(payload.length, 0);
    payload.copy(frame, 4);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`WinHost RPC timeout (${method})`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      sock.write(frame, (err) => {
        if (err) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  disconnect(): void {
    if (this.socket) {
      const s = this.socket;
      this.socket = null;
      s.removeAllListeners();
      s.destroy();
    }
    this.connectPromise = null;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('WinHost disconnected'));
      this.pending.delete(id);
    }
    this.rxBuf = Buffer.alloc(0);
  }
}
