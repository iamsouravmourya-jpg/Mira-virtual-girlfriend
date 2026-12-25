import type { FailureMemory } from '../memory/failure-memory';
import type {
  CapabilityPort,
  CoreChatMessage,
  CoreToolCall,
  DagNodeRecord,
  DagRecord,
  EventSink,
  LlmPort,
  WorkerScope,
} from '../ports';
import type { DagStore } from './dag-store';
import { WORKER_SYSTEM_HINTS } from './workers';

interface NodeCheckpoint {
  step: number;
  messages: CoreChatMessage[];
  lastSummary: string;
}

/**
 * Non-blocking Background Subagent DAG Scheduler.
 * Runs multi-step workflows asynchronously with per-step SQLite checkpoints so voice barge-ins
 * never interrupt background autonomy and process restarts resume from the last checkpoint.
 */
export class DagScheduler {
  private runningControllers = new Map<string, AbortController>();
  private pumping = false;
  private pumpQueued = false;
  private readonly maxConcurrentDags: number;

  constructor(
    private readonly deps: {
      store: DagStore;
      llm: LlmPort;
      capabilities: CapabilityPort;
      failureMemory: FailureMemory;
      events: EventSink;
      log?: (m: string) => void;
    },
    opts: { maxConcurrentDags?: number } = {},
  ) {
    this.maxConcurrentDags = opts.maxConcurrentDags ?? 2;
  }

  recoverAndResume(): string[] {
    const recovered = this.deps.store.recoverInterrupted();
    if (recovered.length > 0) {
      this.deps.log?.(`[DAG] recovered ${recovered.length} interrupted workflow(s)`);
      this.kick();
    }
    return recovered;
  }

  enqueue(dagId: string): void {
    const d = this.deps.store.getDag(dagId);
    if (d) this.deps.events.emit({ type: 'dag:updated', dag: d });
    this.kick();
  }

  cancel(dagId: string): boolean {
    const ctrl = this.runningControllers.get(dagId);
    if (ctrl) ctrl.abort();
    const dag = this.deps.store.getDag(dagId);
    if (!dag) return false;
    this.deps.store.setDagStatus(dagId, 'cancelled');
    for (const n of dag.nodes) {
      if (n.status === 'pending' || n.status === 'ready' || n.status === 'running') {
        this.deps.store.setNodeState(n.id, { status: 'skipped', finishedAt: Date.now() });
      }
    }
    const updated = this.deps.store.getDag(dagId)!;
    this.deps.events.emit({ type: 'dag:updated', dag: updated });
    this.deps.failureMemory.recordEpisode(`Workflow cancelled: ${updated.title}`, 'aborted', dagId);
    return true;
  }

  activeDagIds(): string[] {
    return [...this.runningControllers.keys()];
  }

  kick(): void {
    if (this.pumping) {
      this.pumpQueued = true;
      return;
    }
    void this.pumpLoop();
  }

  private async pumpLoop(): Promise<void> {
    this.pumping = true;
    try {
      do {
        this.pumpQueued = false;
        const active = this.deps.store.listActiveDags();
        for (const dag of active) {
          if (this.runningControllers.has(dag.id)) continue;
          if (this.runningControllers.size >= this.maxConcurrentDags) break;
          const ctrl = new AbortController();
          this.runningControllers.set(dag.id, ctrl);
          void this.runDag(dag.id, ctrl.signal).finally(() => {
            this.runningControllers.delete(dag.id);
            this.kick();
          });
        }
      } while (this.pumpQueued);
    } finally {
      this.pumping = false;
    }
  }

  private async runDag(dagId: string, signal: AbortSignal): Promise<void> {
    this.deps.store.setDagStatus(dagId, 'running');
    this.emitUpdate(dagId);

    while (!signal.aborted) {
      const ready = this.deps.store.promoteReadyNodes(dagId);
      const dag = this.deps.store.getDag(dagId);
      if (!dag || dag.status === 'cancelled') return;

      if (ready.length === 0) {
        const anyFailed = dag.nodes.some((n) => n.status === 'failed');
        const allDoneOrSkipped = dag.nodes.every((n) => n.status === 'done' || n.status === 'skipped');
        if (anyFailed) {
          this.deps.store.setDagStatus(dagId, 'failed');
          const finalDag = this.deps.store.getDag(dagId)!;
          this.deps.failureMemory.recordEpisode(`Workflow failed: ${finalDag.title}`, 'failed', dagId);
          this.deps.events.emit({ type: 'dag:failed', dag: finalDag, error: 'One or more DAG nodes failed.' });
          this.emitUpdate(dagId);
          return;
        }
        if (allDoneOrSkipped) {
          this.deps.store.setDagStatus(dagId, 'completed');
          const finalDag = this.deps.store.getDag(dagId)!;
          this.deps.failureMemory.recordEpisode(`Workflow completed: ${finalDag.title}`, 'success', dagId);
          this.deps.events.emit({ type: 'dag:completed', dag: finalDag });
          this.emitUpdate(dagId);
          return;
        }
        // Unresolvable dependency cycle -> fail cleanly
        this.deps.store.setDagStatus(dagId, 'failed');
        this.emitUpdate(dagId);
        return;
      }

      // Execute ready nodes up to 2 parallel worker slots
      const batch = ready.slice(0, 2);
      await Promise.all(batch.map((node) => this.executeNodeWithRetries(dag, node, signal)));
    }
  }

  private async executeNodeWithRetries(dag: DagRecord, node: DagNodeRecord, signal: AbortSignal): Promise<void> {
    let attempt = node.attempt;
    while (attempt < node.maxAttempts && !signal.aborted) {
      attempt++;
      this.deps.store.setNodeState(node.id, {
        status: 'running',
        attempt,
        startedAt: node.startedAt ?? Date.now(),
        errorText: null,
      });
      this.emitUpdate(dag.id);

      try {
        const resultText = await this.runWorkerNode(dag, node, signal);
        this.deps.store.setNodeState(node.id, {
          status: 'done',
          outputJson: JSON.stringify({ summary: resultText }),
          finishedAt: Date.now(),
        });
        this.deps.events.emit({
          type: 'worker:log',
          dagId: dag.id,
          nodeId: node.id,
          text: `✓ [${node.workerRole}] ${node.title}: ${resultText.slice(0, 140)}`,
          ok: true,
        });
        this.emitUpdate(dag.id);
        return;
      } catch (err) {
        if (signal.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
        this.deps.failureMemory.recordLesson({
          domain: node.workerRole,
          targetKey: node.title,
          errorSignature: msg,
          remediation: 'Retry with refined parameters or inspect live state.',
        });
        this.deps.events.emit({
          type: 'worker:log',
          dagId: dag.id,
          nodeId: node.id,
          text: `✗ [${node.workerRole}] ${node.title} (attempt ${attempt}/${node.maxAttempts}): ${msg}`,
          ok: false,
        });
        if (attempt >= node.maxAttempts) {
          this.deps.store.setNodeState(node.id, {
            status: 'failed',
            errorText: msg.slice(0, 400),
            finishedAt: Date.now(),
          });
          this.emitUpdate(dag.id);
          return;
        }
        await new Promise((r) => setTimeout(r, 400 * attempt));
      }
    }
  }

  private async runWorkerNode(dag: DagRecord, node: DagNodeRecord, signal: AbortSignal): Promise<string> {
    const allowed = new Set(node.toolAllowlist);
    const tools = this.deps.capabilities.specsFor(allowed);
    const upstream = this.deps.store.getNodeOutputs(dag.id);
    const lessons = this.deps.failureMemory
      .findLessons(`${node.workerRole} ${node.title} ${dag.goal}`, 4)
      .map((l) => `- [${l.domain}] ${l.errorSignature} -> ${l.remediation}`)
      .join('\n');

    let ckpt: NodeCheckpoint | null = null;
    if (node.checkpointJson) {
      try {
        ckpt = JSON.parse(node.checkpointJson) as NodeCheckpoint;
      } catch {
        ckpt = null;
      }
    }

    const systemPrompt = `You are Ammu's scoped subagent worker (${node.workerRole}).
Role guidance: ${WORKER_SYSTEM_HINTS[node.workerRole]}
Workflow Goal: ${dag.goal}
Node Task: ${node.title}
Upstream Completed Outputs: ${JSON.stringify(upstream).slice(0, 2500)}
${lessons ? `Past Failure Lessons (avoid repeating):\n${lessons}` : ''}
Rules: Use ONLY the provided scoped tools. Produce a concise factual summary when finished.`;

    const messages: CoreChatMessage[] = ckpt?.messages?.length
      ? ckpt.messages
      : [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: node.prompt },
        ];

    const startStep = ckpt?.step ?? 0;
    let finalSummary = ckpt?.lastSummary ?? '';

    for (let step = startStep; step < node.maxSteps; step++) {
      if (signal.aborted) throw new Error('Workflow cancelled.');
      let stepText = '';
      let raw: unknown;
      const calls: CoreToolCall[] = [];

      for await (const ev of this.deps.llm.stream({ messages, tools, signal })) {
        if (ev.type === 'text') stepText += ev.delta;
        else if (ev.type === 'tool_call') calls.push(ev.call);
        else raw = ev.providerRaw;
      }
      if (stepText.trim()) finalSummary = stepText.trim();
      if (calls.length === 0) {
        return finalSummary || `Completed ${node.title}.`;
      }

      messages.push({ role: 'assistant', content: stepText, toolCalls: calls, providerRaw: raw });
      const scope: WorkerScope = {
        dagId: dag.id,
        nodeId: node.id,
        workerRole: node.workerRole,
        allowedTools: allowed,
        userText: `${dag.goal} ${node.prompt}`,
      };

      for (const call of calls) {
        if (signal.aborted) throw new Error('Workflow cancelled.');
        const out = await this.deps.capabilities.execute(call, scope, signal);
        this.deps.events.emit({
          type: 'worker:log',
          dagId: dag.id,
          nodeId: node.id,
          text: `  • ${call.name}: ${out.ok ? 'ok' : out.message}`,
          ok: out.ok,
        });
        messages.push({
          role: 'tool',
          toolCallId: call.id,
          name: call.name,
          content: JSON.stringify(out),
        });
      }

      // Persist step-level checkpoint to SQLite after every tool round
      const nextCkpt: NodeCheckpoint = {
        step: step + 1,
        messages: messages.slice(-16),
        lastSummary: finalSummary,
      };
      this.deps.store.setNodeState(node.id, { checkpointJson: JSON.stringify(nextCkpt) });
    }

    return finalSummary || `Reached max step budget (${node.maxSteps}) for ${node.title}.`;
  }

  private emitUpdate(dagId: string): void {
    const dag = this.deps.store.getDag(dagId);
    if (dag) this.deps.events.emit({ type: 'dag:updated', dag });
  }
}
