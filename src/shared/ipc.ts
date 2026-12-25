export type Mood = 'calm' | 'happy' | 'shy' | 'thinking';
export type AssistantState = 'idle' | 'listening' | 'transcribing' | 'thinking' | 'acting' | 'speaking';
export type AudioPhase = 'IDLE' | 'LISTENING' | 'TRANSCRIBING' | 'THINKING' | 'SPEAKING' | 'BARGE_IN_STOPPING';
export type ElevationScope = 'once' | 'session' | 'add_authorized_root';

export function normalizeMood(raw?: string | null): Mood {
  const m = raw?.toLowerCase().trim();
  if (m === 'happy') return 'happy';
  if (m === 'shy' || m === 'teasing') return 'shy';
  if (m === 'thinking') return 'thinking';
  return 'calm';
}

export interface ConfirmRequest {
  id: string;
  toolName: string;
  summary: string; // built by trusted code, never by the LLM
  reason: 'policy' | 'untrusted_context' | 'civic_firewall';
  timeoutMs: number;
  elevation?: {
    targetPath: string;
    operation: 'read' | 'write' | 'delete' | 'exec';
    requestingAgent: string;
    scopes: ElevationScope[];
  };
}

export interface ConfirmResponse {
  id: string;
  approved: boolean;
  scope?: ElevationScope;
}

/**
 * Binary payload shape on the wire. Typed arrays do not reliably survive the
 * contextBridge in every Electron build, so audio bytes may arrive as a base64
 * string instead; every consumer normalizes via toAudioBytes()/Buffer.
 */
export type WireData = Uint8Array | string;

export interface AudioChunk {
  // one complete MP3/WAV per sentence; empty data + last=true marks end of utterance
  utteranceId: string;
  epoch: number;
  seq: number;
  mood: Mood;
  mime?: string;
  data: WireData;
  last: boolean;
}

export interface MicResult {
  turnId: string;
  mime: string;
  data: Uint8Array;
  durationMs: number;
  peakRms: number;
}

/** mic:audio payload as it crosses the preload bridge: raw bytes OR base64 (dataB64). */
export type MicWire = Omit<MicResult, 'data'> & {
  data?: Uint8Array | string;
  dataB64?: string;
  auto?: boolean;
};

export interface SystemStats {
  cpuPct: number;
  ramPct: number;
  ramUsedGb: number;
  ramTotalGb: number;
  uptimeMin: number;
}

export interface DagNodeSummary {
  id: string;
  title: string;
  workerRole: string;
  status: 'pending' | 'ready' | 'running' | 'waiting_approval' | 'done' | 'failed' | 'skipped';
  attempt: number;
  errorText?: string;
}

export interface DagSummary {
  id: string;
  title: string;
  goal: string;
  status: 'queued' | 'running' | 'paused' | 'waiting_approval' | 'completed' | 'failed' | 'cancelled';
  createdAt: number;
  updatedAt: number;
  nodes: DagNodeSummary[];
}

export interface ProcessHealthSnapshot {
  name: string;
  pid: number | null;
  status: 'healthy' | 'degraded' | 'restarting' | 'down' | 'disabled';
  restartsLastHour: number;
  lastError?: string;
}

export interface SelfStateSnapshot {
  ts: number;
  runtime: { uptimeSec: number; rssMb: number; cpuPct: number; platform: string };
  processes: Record<string, ProcessHealthSnapshot>;
  audio: { phase: AudioPhase; epoch: number; micPaused: boolean; wakeEngine: 'oww_local' | 'vad_cloud' | 'off' };
  llm: {
    activePrimary: string;
    providers: Record<string, { healthy: boolean; cooldownRemainingSec: number }>;
  };
  tasks: {
    activeDagCount: number;
    runningNodes: { dagId: string; title: string; workerRole: string }[];
    waitingApprovalCount: number;
  };
  sandbox: {
    authorizedRoots: string[];
    sessionGrants: string[];
  };
}

export interface MainToRendererEvents {
  'state:change': { state: AssistantState };
  'audio:phase': { phase: AudioPhase; epoch: number };
  'avatar:mood': { mood: Mood };
  'mic:start': { turnId: string };
  'mic:stop': { turnId: string };
  'mic:resume': { epoch: number };
  'audio:chunk': AudioChunk;
  'audio:stop': { reason: 'barge_in' | 'cancel'; epoch: number };
  'transcript': { role: 'user' | 'assistant'; text: string };
  'action:log': { text: string; ok?: boolean };
  'sys:stats': SystemStats;
  'self:state': SelfStateSnapshot;
  'dag:snapshot': { dags: DagSummary[] };
  'confirm:request': ConfirmRequest;
  'confirm:dismiss': { id: string };
  'overlay:mode': { clickThrough: boolean };
  'stage:action': { scene?: 'terrace' | 'garden' | 'room'; pose?: 'wave' | 'walk' | 'shy' | 'calm'; walkTo?: number };
  'notice': { level: 'info' | 'error'; message: string };
  'llm:provider': { label: string; chain?: string[] };
}

export interface RendererToMainEvents {
  'ui:ready': Record<string, never>;
  'mic:audio': MicWire;
  'mic:error': { message: string };
  'chat:send': { text: string };
  'chat:stop': Record<string, never>;
  'mic:toggle': Record<string, never>;
  'ui:focus': { focusable: boolean };
  'ui:quit': Record<string, never>;
  'ui:minimize': Record<string, never>;
  'ui:maximize': Record<string, never>;
  'audio:level': { rms: number };
  'audio:ended': { utteranceId: string; epoch: number };
  'confirm:response': ConfirmResponse;
  'dag:cancel': { dagId: string };
  'ui:interactive': { interactive: boolean };
}

export interface MiraApi {
  on<K extends keyof MainToRendererEvents>(ch: K, cb: (p: MainToRendererEvents[K]) => void): () => void;
  send<K extends keyof RendererToMainEvents>(ch: K, p: RendererToMainEvents[K]): void;
}

declare global {
  interface Window {
    mira: MiraApi;
  }
}