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

/** Allowed free Microsoft Edge neural Indian voices. */
export const ALLOWED_EDGE_VOICES = [
  'hi-IN-SwaraNeural',
  'en-IN-NeerjaExpressiveNeural',
  'en-IN-NeerjaNeural',
  'hi-IN-MadhurNeural',
] as const;

/** Natural conversational prosody tuning per mood for hi-IN-SwaraNeural. */
const DELTA: Record<Mood, { rate: number; pitch: number }> = {
  calm: { rate: -2, pitch: 1 },
  happy: { rate: 2, pitch: 3 },
  thinking: { rate: -6, pitch: -1 },
  shy: { rate: -3, pitch: 2 },
};

export const moodRate = (mood: Mood): string => {
  const n = DELTA[mood].rate;
  return `${n >= 0 ? '+' : ''}${Math.round(n)}%`;
};

export const moodPitch = (mood: Mood): string => {
  const n = DELTA[mood].pitch;
  return `${n >= 0 ? '+' : ''}${Math.round(n)}Hz`;
};

/**
 * Normalizes LLM text so Edge-TTS reads Hinglish/English naturally with smooth
 * pauses and proper pronunciation instead of robotic symbol spelling.
 */
export function cleanSpeechText(raw: string): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    // Preserve markdown link label instead of dropping the word
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|www\.)[^)]+\)/gi, '$1')
    .replace(/https?:\/\/\S+|www\.\S+/gi, ' ')
    .replace(/\[(happy|shy|thinking|calm|neutral|teasing)\]/gi, ' ')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{200D}]/gu, ' ')
    .replace(/[*_~>#|]+/g, '')
    // Natural spoken pauses for ellipses and repeated punctuation
    .replace(/\.{2,}|…/g, ', ')
    .replace(/!{2,}/g, '!')
    .replace(/\?{2,}/g, '?')
    // Everyday assistant abbreviation expansions
    .replace(/\bmsgs\b/gi, 'messages')
    .replace(/\bmsg\b/gi, 'message')
    .replace(/\bpls\b|\bplz\b/gi, 'please')
    .replace(/\bbtw\b/gi, 'by the way')
    .replace(/\bDr\./g, 'Doctor')
    .replace(/\bMr\./g, 'Mister')
    .replace(/\bMrs\./g, 'Misses')
    .replace(/\bvs\.?/gi, 'versus')
    .replace(/\be\.g\./gi, 'for example')
    .replace(/\bi\.e\./gi, 'that is')
    .replace(/\betc\./gi, 'et cetera')
    .replace(/\bWi-Fi\b/gi, 'WiFi')
    .replace(/\bPDF\b/g, 'P D F')
    .replace(/\bURL\b/g, 'U R L')
    .replace(/\bOTP\b/g, 'O T P')
    .replace(/\bASAP\b/g, 'A S A P')
    // strip control characters that edge-tts rejects with HTTP 400; Devanagari is untouched
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/\s*,\s*,+/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, 600);
}

/**
 * Proxies speech synthesis to the local FastAPI edge-tts sidecar (127.0.0.1:8765/api/speak),
 * automatically falling back to the built-in Node msedge-tts endpoint (127.0.0.1:3000/api/speak)
 * when the Python sidecar is unavailable or Python TTS packages are not installed.
 */
export class EdgeTts implements TtsProvider {
  private readonly endpoint: string;
  private readonly fallbackEndpoint: string;
  private primarySkipUntil = 0;

  constructor(private readonly c: EdgeTtsConfig) {
    this.endpoint = c.endpoint ?? 'http://127.0.0.1:8765/api/speak';
    this.fallbackEndpoint =
      this.endpoint.includes(':3000/') ? this.endpoint : 'http://127.0.0.1:3000/api/speak';
  }

  private async requestAudio(url: string, cleaned: string, mood: Mood, signal: AbortSignal): Promise<Uint8Array> {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: cleaned,
        rate: moodRate(mood),
        pitch: moodPitch(mood),
        voice: this.c.voiceHi || this.c.voice || 'hi-IN-SwaraNeural',
      }),
      signal,
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => res.statusText);
      this.note(`error ${res.status} from ${url}: ${String(msg).slice(0, 160)}`);
      throw new Error(`TTS ${res.status}: ${String(msg).slice(0, 160)}`);
    }
    const data = new Uint8Array(await res.arrayBuffer());
    if (data.byteLength === 0) {
      this.note(`error: sidecar ${url} returned 0 bytes for ${cleaned.length} chars`);
      throw new Error('TTS sidecar returned empty audio');
    }
    this.note(`synthesized ${data.byteLength} bytes (${cleaned.length} chars) via ${url}`);
    return data;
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
      const targets =
        this.endpoint === this.fallbackEndpoint
          ? [this.endpoint]
          : Date.now() < this.primarySkipUntil
            ? [this.fallbackEndpoint, this.endpoint]
            : [this.endpoint, this.fallbackEndpoint];

      let lastErr: unknown = null;
      for (const url of targets) {
        if (ctrl.signal.aborted) throw new Error('aborted');
        try {
          const data = await this.requestAudio(url, cleaned, o.mood, ctrl.signal);
          if (url === this.endpoint) this.primarySkipUntil = 0;
          return data;
        } catch (err) {
          lastErr = err;
          if (url === this.endpoint && this.endpoint !== this.fallbackEndpoint) {
            this.primarySkipUntil = Date.now() + 60_000;
          }
        }
      }
      throw lastErr ?? new Error('TTS synthesis failed');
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
