export type Mood = 'calm' | 'happy' | 'shy' | 'thinking';
export type AssistantState = 'idle' | 'listening' | 'transcribing' | 'thinking' | 'acting' | 'speaking';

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
  reason: 'policy' | 'untrusted_context';
  timeoutMs: number;
}

/**
 * Binary payload shape on the wire. Typed arrays do not reliably survive the
 * contextBridge in every Electron build, so audio bytes may arrive as a base64
 * string instead; every consumer normalizes via toAudioBytes()/Buffer.
 */
export type WireData = Uint8Array | string;

export interface AudioChunk {
  // one complete MP3 per sentence; empty data + last=true marks end of utterance
  utteranceId: string;
  seq: number;
  mood: Mood;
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

export interface MainToRendererEvents {
  'state:change': { state: AssistantState };
  'avatar:mood': { mood: Mood }; // state-driven mood (e.g. thinking); tag-driven moods ride on audio:chunk
  'mic:start': { turnId: string };
  'mic:stop': { turnId: string };
  'audio:chunk': AudioChunk;
  'audio:stop': { reason: 'barge_in' | 'cancel' };
  'transcript': { role: 'user' | 'assistant'; text: string };
  'action:log': { text: string; ok?: boolean };
  'sys:stats': SystemStats;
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
  'audio:level': { rms: number }; // playback amplitude telemetry
  'audio:ended': { utteranceId: string }; // playback truly finished -> echo guard + state machine
  'confirm:response': { id: string; approved: boolean };
  'ui:interactive': { interactive: boolean }; // hover over clickable UI while overlay is click-through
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