import type { Mood } from '../shared/ipc';

export interface TtsProvider {
  synthesize(text: string, o: { mood: Mood; signal: AbortSignal }): Promise<Uint8Array>;
}

export interface EdgeTtsConfig {
  voice: string;
  voiceHi: string;
  ratePct: number;
  pitchHz: number;
  endpoint?: string;
  log?: (m: string) => void;
}

const DELTA: Record<Mood, { rate: number; pitch: number }> = {
  calm: { rate: -4, pitch: 3 },
  happy: { rate: 0, pitch: 5 },
  thinking: { rate: -8, pitch: 1 },
  shy: { rate: -5, pitch: 4 },
};

export const moodRate = (mood: Mood): string => {
  const n = DELTA[mood].rate;
  return `${n >= 0 ? '+' : ''}${Math.round(n)}%`;
};

export const moodPitch = (mood: Mood): string => {
  const n = DELTA[mood].pitch;
  return `${n >= 0 ? '+' : ''}${Math.round(n)}Hz`;
};

export function cleanSpeechText(raw: string): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/https?:\/\/\S+|www\.\S+/gi, ' ')
    .replace(/\[(happy|shy|thinking|calm|neutral|teasing)\]/gi, ' ')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{200D}]/gu, ' ')
    .replace(/[*_~>#|]+/g, '')
    // strip control characters that edge-tts rejects with HTTP 400; Devanagari is untouched
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, 600);
}

/** Proxies speech synthesis to the local FastAPI edge-tts sidecar (POST /api/speak). */
export class EdgeTts implements TtsProvider {
  private readonly endpoint: string;

  constructor(private readonly c: EdgeTtsConfig) {
    this.endpoint = c.endpoint ?? 'http://127.0.0.1:8765/api/speak';
  }

  async synthesize(text: string, o: { mood: Mood; signal: AbortSignal }): Promise<Uint8Array> {
    if (o.signal.aborted) throw new Error('aborted');
    const cleaned = cleanSpeechText(text);
    if (!cleaned) return new Uint8Array(0);

    const ctrl = new AbortController();
    const onAbort = (): void => ctrl.abort();
    o.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => ctrl.abort(), 30_000); // never stall a turn on a hung sidecar
    try {
      const res = await fetch(this.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: cleaned,
          rate: moodRate(o.mood),
          pitch: moodPitch(o.mood),
        }),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const msg = await res.text().catch(() => res.statusText);
        this.note(`error ${res.status} from ${this.endpoint}: ${String(msg).slice(0, 160)}`);
        throw new Error(`TTS ${res.status}: ${String(msg).slice(0, 160)}`);
      }
      const data = new Uint8Array(await res.arrayBuffer());
      if (data.byteLength === 0) {
        this.note(`error: sidecar ${this.endpoint} returned 0 bytes for ${cleaned.length} chars`);
        throw new Error('TTS sidecar returned empty audio');
      }
      this.note(`synthesized ${data.byteLength} bytes (${cleaned.length} chars) via ${this.endpoint}`);
      return data;
    } catch (e) {
      if (!o.signal.aborted) this.note(`error: ${e instanceof Error ? e.message : String(e)}`);
      throw e;
    } finally {
      clearTimeout(timer);
      o.signal.removeEventListener('abort', onAbort);
    }
  }

  private note(m: string): void {
    (this.c.log ?? ((s: string): void => console.warn(s)))(`[TTS] ${m}`);
  }
}
