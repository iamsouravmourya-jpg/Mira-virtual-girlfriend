export type WorkerRole =
  | 'planner'
  | 'uia_desktop'
  | 'browser'
  | 'workspace_search'
  | 'coder'
  | 'qa_auditor';

export interface CoreToolCall {
  id: string;
  name: string;
  args: unknown;
}

export interface CoreToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type CoreChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: CoreToolCall[]; providerRaw?: unknown }
  | { role: 'tool'; toolCallId: string; name: string; content: string };

export type CoreLlmEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool_call'; call: CoreToolCall }
  | { type: 'done'; providerRaw?: unknown };

export interface LlmPort {
  readonly name: string;
  stream(req: {
    messages: CoreChatMessage[];
    tools: CoreToolSpec[];
    signal: AbortSignal;
    temperature?: number;
  }): AsyncGenerator<CoreLlmEvent>;
  completeJson(req: { system: string; user: string; signal: AbortSignal }): Promise<string>;
}

export interface CapabilityResult {
  ok: boolean;
  message: string;
  data?: unknown;
  untrusted?: boolean;
}

export interface WorkerScope {
  dagId: string;
  nodeId: string;
  workerRole: WorkerRole;
  allowedTools: ReadonlySet<string>;
  userText: string;
}

export interface CapabilityPort {
  specsFor(allowedTools: ReadonlySet<string>): CoreToolSpec[];
  execute(
    call: CoreToolCall,
    scope: WorkerScope,
    signal: AbortSignal,
  ): Promise<CapabilityResult>;
}

export interface ApprovalPort {
  request(
    req: {
      toolName: string;
      summary: string;
      reason: 'policy' | 'untrusted_context' | 'civic_firewall';
    },
    signal: AbortSignal,
  ): Promise<boolean>;
}

export type DagStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'waiting_approval'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type NodeStatus =
  | 'pending'
  | 'ready'
  | 'running'
  | 'waiting_approval'
  | 'done'
  | 'failed'
  | 'skipped';

export interface DagNodeInput {
  id: string;
  workerRole: WorkerRole;
  title: string;
  prompt: string;
  toolAllowlist?: string[];
  maxSteps?: number;
  dependsOn?: string[];
  idempotencyKey?: string;
}

export interface DagCreateSpec {
  id?: string;
  title: string;
  goal: string;
  priority?: number;
  budgetTokens?: number;
  nodes: DagNodeInput[];
}

export interface DagNodeRecord {
  id: string;
  dagId: string;
  workerRole: WorkerRole;
  title: string;
  prompt: string;
  toolAllowlist: string[];
  maxSteps: number;
  status: NodeStatus;
  attempt: number;
  maxAttempts: number;
  idempotencyKey: string;
  checkpointJson: string | null;
  outputJson: string | null;
  errorText: string | null;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface DagRecord {
  id: string;
  title: string;
  goal: string;
  status: DagStatus;
  priority: number;
  budgetTokens: number;
  spentTokens: number;
  createdAt: number;
  updatedAt: number;
  nodes: DagNodeRecord[];
}

export type CoreEvent =
  | { type: 'dag:updated'; dag: DagRecord }
  | { type: 'dag:completed'; dag: DagRecord }
  | { type: 'dag:failed'; dag: DagRecord; error: string }
  | { type: 'worker:log'; dagId: string; nodeId: string; text: string; ok?: boolean };

export interface EventSink {
  emit(ev: CoreEvent): void;
}
