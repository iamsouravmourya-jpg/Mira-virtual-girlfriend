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
  return raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/https?:\/\/\S+|www\.\S+/gi, ' ')
    .replace(/\[(happy|shy|thinking|calm|neutral|teasing)\]/gi, ' ')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u200D]/gu, ' ')
    .replace(/[*_~>#|]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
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

    const res = await fetch(this.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: cleaned,
        rate: moodRate(o.mood),
        pitch: moodPitch(o.mood),
      }),
      signal: o.signal,
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => res.statusText);
      throw new Error(`TTS ${res.status}: ${msg}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  }
}
