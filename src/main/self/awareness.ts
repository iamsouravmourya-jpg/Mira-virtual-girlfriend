import os from 'node:os';
import type { DagStore } from '../../core/orchestrator/dag-store';
import type { SelfStateSnapshot } from '../../shared/ipc';
import type { PolicyStore } from '../security/policy-store';
import type { ProcessSupervisor } from '../supervisor/watchdog';
import type { AudioFsm } from '../voice/audio-fsm';

export interface LlmHealthProvider {
  getHealthSnapshot(): {
    activePrimary: string;
    providers: Record<string, { healthy: boolean; cooldownRemainingSec: number }>;
  };
}

export class SelfAwarenessService {
  private prevCpu = os.cpus().map((c) => c.times);

  constructor(
    private readonly deps: {
      supervisor: ProcessSupervisor;
      policy: PolicyStore;
      audioFsm: AudioFsm;
      llm: LlmHealthProvider;
      dagStore: DagStore;
      wakeEngine: () => 'oww_local' | 'vad_cloud' | 'off';
    },
  ) {}

  private sampleCpuPct(): number {
    const curCpu = os.cpus().map((c) => c.times);
    let idleDiff = 0;
    let totalDiff = 0;
    for (let i = 0; i < curCpu.length; i++) {
      const a = this.prevCpu[i];
      const b = curCpu[i];
      if (!a || !b) continue;
      const idle = b.idle - a.idle;
      const total = b.user - a.user + (b.nice - a.nice) + (b.sys - a.sys) + (b.irq - a.irq) + idle;
      idleDiff += idle;
      totalDiff += total;
    }
    this.prevCpu = curCpu;
    return totalDiff > 0 ? Math.round(((totalDiff - idleDiff) / totalDiff) * 100) : 0;
  }

  capture(): SelfStateSnapshot {
    const activeDags = this.deps.dagStore.listActiveDags();
    const runningNodes = activeDags.flatMap((d) =>
      d.nodes
        .filter((n) => n.status === 'running')
        .map((n) => ({ dagId: d.id, title: n.title, workerRole: n.workerRole })),
    );
    const waitingApprovalCount = activeDags.reduce(
      (acc, d) => acc + d.nodes.filter((n) => n.status === 'waiting_approval').length,
      0,
    );

    return {
      ts: Date.now(),
      runtime: {
        uptimeSec: Math.round(process.uptime()),
        rssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
        cpuPct: this.sampleCpuPct(),
        platform: process.platform,
      },
      processes: this.deps.supervisor.snapshot(),
      audio: {
        phase: this.deps.audioFsm.phase,
        epoch: this.deps.audioFsm.epoch,
        micPaused: this.deps.audioFsm.micPaused,
        wakeEngine: this.deps.wakeEngine(),
      },
      llm: this.deps.llm.getHealthSnapshot(),
      tasks: {
        activeDagCount: activeDags.length,
        runningNodes,
        waitingApprovalCount,
      },
      sandbox: {
        authorizedRoots: this.deps.policy.listAuthorizedRoots(),
        sessionGrants: this.deps.policy.listSessionGrants(),
      },
    };
  }

  formatPromptBlock(snap = this.capture()): string {
    const procs = Object.values(snap.processes)
      .map((p) => `${p.name}:${p.status}(pid=${p.pid ?? 'none'})`)
      .join(', ');
    const llms = Object.entries(snap.llm.providers)
      .map(([k, v]) => `${k}:${v.healthy ? 'ok' : `cooldown(${v.cooldownRemainingSec}s)`}`)
      .join(', ');
    return `<self_state>
Audio=${snap.audio.phase}(epoch=${snap.audio.epoch},wake=${snap.audio.wakeEngine}) | RSS=${snap.runtime.rssMb}MB CPU=${snap.runtime.cpuPct}%
Processes=[${procs || 'none'}] | LLMs=[${llms || snap.llm.activePrimary}]
ActiveBackgroundDAGs=${snap.tasks.activeDagCount} (runningNodes=${snap.tasks.runningNodes.length})
AuthorizedRoots=[${snap.sandbox.authorizedRoots.join('; ') || 'none'}]
</self_state>`;
  }
}
