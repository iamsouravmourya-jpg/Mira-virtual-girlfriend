import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import type { ProcessHealthSnapshot } from '../../shared/ipc';

const execFileAsync = promisify(execFile);

export interface SupervisedWorkerSpec {
  name: string;
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  ping: () => Promise<boolean>;
  autoRestart?: boolean;
  onRecovered?: () => Promise<void> | void;
  onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
}

interface ManagedProcess {
  spec: SupervisedWorkerSpec;
  child: ChildProcess | null;
  status: ProcessHealthSnapshot['status'];
  missedPings: number;
  restartTimestamps: number[];
  backoffMs: number;
  lastError?: string;
  stopping: boolean;
  restartTimer: NodeJS.Timeout | null;
}

const HEARTBEAT_INTERVAL_MS = 3_000;
const PING_TIMEOUT_MS = 1_500;
const MAX_RESTARTS_PER_MIN = 5;

export async function killProcessTree(pid: number, timeoutMs = 4000): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    await execFileAsync('taskkill', ['/F', '/T', '/PID', String(pid)], {
      timeout: timeoutMs,
      windowsHide: true,
    }).catch(() => undefined);
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  const deadline = Date.now() + Math.min(1500, timeoutMs);
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      await new Promise((r) => setTimeout(r, 100));
    } catch {
      return;
    }
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* already dead */
  }
}

/**
 * Supervises long-running child workers (Win11 Host, Voice Sidecar, etc.) with
 * 3s health heartbeats, exponential backoff restarts, 5/min circuit breaker,
 * and guaranteed tree teardown on shutdown.
 */
export class ProcessSupervisor {
  private workers = new Map<string, ManagedProcess>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private shuttingDown = false;

  constructor(private readonly log: (msg: string) => void = (m) => console.log(`[supervisor] ${m}`)) {}

  register(spec: SupervisedWorkerSpec): void {
    if (this.workers.has(spec.name)) return;
    this.workers.set(spec.name, {
      spec,
      child: null,
      status: 'down',
      missedPings: 0,
      restartTimestamps: [],
      backoffMs: 500,
      stopping: false,
      restartTimer: null,
    });
  }

  startAll(): void {
    this.shuttingDown = false;
    for (const name of this.workers.keys()) {
      this.spawnWorker(name);
    }
    if (!this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => {
        void this.checkHeartbeats();
      }, HEARTBEAT_INTERVAL_MS);
      this.heartbeatTimer.unref?.();
    }
  }

  startWorker(name: string): void {
    if (!this.workers.has(name)) return;
    this.spawnWorker(name);
  }

  private spawnWorker(name: string): void {
    const entry = this.workers.get(name);
    if (!entry || this.shuttingDown || entry.stopping) return;
    if (entry.child && entry.child.exitCode === null && !entry.child.killed) return;

    try {
      const child = spawn(entry.spec.command, entry.spec.args, {
        cwd: entry.spec.cwd,
        env: entry.spec.env ?? process.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      entry.child = child;
      entry.status = 'restarting';
      entry.missedPings = 0;

      const wireLines = (stream: NodeJS.ReadableStream | null, kind: 'stdout' | 'stderr') => {
        if (!stream) return;
        let buf = '';
        stream.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          let nl = buf.indexOf('\n');
          while (nl >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line) entry.spec.onLine?.(line, kind);
            nl = buf.indexOf('\n');
          }
        });
      };
      wireLines(child.stdout, 'stdout');
      wireLines(child.stderr, 'stderr');

      child.on('error', (err) => {
        entry.lastError = err.message;
        entry.status = 'degraded';
        this.log(`${name} spawn error: ${err.message}`);
      });

      child.on('exit', (code, signal) => {
        entry.child = null;
        if (this.shuttingDown || entry.stopping) {
          entry.status = 'down';
          return;
        }
        entry.lastError = `exited (code=${code}, signal=${signal})`;
        entry.status = 'degraded';
        this.log(`${name} ${entry.lastError}`);
        if (entry.spec.autoRestart !== false) {
          this.scheduleRestart(entry);
        }
      });
    } catch (err) {
      entry.lastError = err instanceof Error ? err.message : String(err);
      entry.status = 'down';
      this.log(`${name} failed to start: ${entry.lastError}`);
    }
  }

  private scheduleRestart(entry: ManagedProcess): void {
    if (this.shuttingDown || entry.stopping || entry.restartTimer) return;
    const now = Date.now();
    entry.restartTimestamps = entry.restartTimestamps.filter((t) => now - t < 60_000);
    if (entry.restartTimestamps.length >= MAX_RESTARTS_PER_MIN) {
      entry.status = 'down';
      entry.lastError = 'Circuit breaker tripped (>5 restarts/min)';
      this.log(`${entry.spec.name}: ${entry.lastError}`);
      return;
    }
    entry.restartTimestamps.push(now);
    const delay = entry.backoffMs;
    entry.backoffMs = Math.min(8_000, entry.backoffMs * 2);
    entry.status = 'restarting';
    entry.restartTimer = setTimeout(() => {
      entry.restartTimer = null;
      this.spawnWorker(entry.spec.name);
      void Promise.resolve(entry.spec.onRecovered?.()).catch(() => undefined);
    }, delay);
  }

  private async checkHeartbeats(): Promise<void> {
    if (this.shuttingDown) return;
    for (const entry of this.workers.values()) {
      if (!entry.child || entry.stopping) continue;
      let ok = false;
      try {
        ok = await Promise.race([
          entry.spec.ping(),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), PING_TIMEOUT_MS)),
        ]);
      } catch {
        ok = false;
      }
      if (ok) {
        entry.missedPings = 0;
        entry.backoffMs = 500;
        entry.status = 'healthy';
        entry.lastError = undefined;
      } else {
        entry.missedPings++;
        if (entry.missedPings >= 2) {
          this.log(`${entry.spec.name} missed ${entry.missedPings} heartbeats; restarting tree...`);
          const pid = entry.child.pid;
          entry.child = null;
          if (pid) await killProcessTree(pid);
          if (entry.spec.autoRestart !== false) {
            this.scheduleRestart(entry);
          }
        } else {
          entry.status = 'degraded';
        }
      }
    }
  }

  snapshot(): Record<string, ProcessHealthSnapshot> {
    const now = Date.now();
    const out: Record<string, ProcessHealthSnapshot> = {};
    for (const [name, e] of this.workers) {
      out[name] = {
        name,
        pid: e.child?.pid ?? null,
        status: e.status,
        restartsLastHour: e.restartTimestamps.filter((t) => now - t < 3_600_000).length,
        lastError: e.lastError,
      };
    }
    return out;
  }

  async shutdownAll(): Promise<void> {
    this.shuttingDown = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    const kills: Promise<void>[] = [];
    for (const entry of this.workers.values()) {
      entry.stopping = true;
      if (entry.restartTimer) {
        clearTimeout(entry.restartTimer);
        entry.restartTimer = null;
      }
      const pid = entry.child?.pid;
      entry.child = null;
      if (pid) kills.push(killProcessTree(pid));
    }
    await Promise.allSettled(kills);
  }
}
