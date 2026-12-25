import type { Mood } from '../shared/ipc';
import { ALLOWED_EDGE_VOICES, cleanSpeechText, moodPitch, moodRate } from './clean';

export { ALLOWED_EDGE_VOICES, cleanSpeechText, moodPitch, moodRate };

export interface TtsAudioResult {
  bytes: Uint8Array;
  mime: string;
}

export interface TtsProvider {
  synthesize(text: string, o: { mood: Mood; signal: AbortSignal }): Promise<Uint8Array>;
  synthesizeWithMime?(text: string, o: { mood: Mood; signal: AbortSignal }): Promise<TtsAudioResult>;
}

export interface EdgeTtsConfig {
  voice: string;
  voiceHi: string;
  ratePct: number;
  pitchHz: number;
  endpoint?: string;
  fallbackEndpoint?: string;
  authToken?: string;
  log?: (m: string) => void;
}

/**
 * Proxies speech synthesis to the local FastAPI voice sidecar (127.0.0.1:8765/api/speak)
 * which provides edge-tts + Piper ONNX offline fallback, with secondary fallback to Node msedge-tts.
 */
export class EdgeTts implements TtsProvider {
  private readonly endpoint: string;
  private readonly fallbackEndpoint: string;
  private primarySkipUntil = 0;

  constructor(private readonly c: EdgeTtsConfig) {
    this.endpoint = c.endpoint ?? 'http://127.0.0.1:8765/api/speak';
    this.fallbackEndpoint =
      c.fallbackEndpoint ?? (this.endpoint.includes(':3000/') ? this.endpoint : 'http://127.0.0.1:3000/api/speak');
  }

  private async requestAudio(url: string, cleaned: string, mood: Mood, signal: AbortSignal): Promise<TtsAudioResult> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.c.authToken && (url.includes(':3000/') || url.includes(':8765/'))) {
      headers.Authorization = `Bearer ${this.c.authToken}`;
    }
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        text: cleaned,
        rate: moodRate(mood),
        pitch: moodPitch(mood),
        voice: this.c.voiceHi || this.c.voice || 'hi-IN-SwaraNeural',
        precleaned: true,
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
    const mime = res.headers.get('content-type') || 'audio/mpeg';
    this.note(`synthesized ${data.byteLength} bytes (${cleaned.length} chars, ${mime}) via ${url}`);
    return { bytes: data, mime };
  }

  async synthesizeWithMime(text: string, o: { mood: Mood; signal: AbortSignal }): Promise<TtsAudioResult> {
    if (o.signal.aborted) throw new Error('aborted');
    const cleaned = cleanSpeechText(text);
    if (!cleaned) return { bytes: new Uint8Array(0), mime: 'audio/mpeg' };

    const ctrl = new AbortController();
    const onAbort = (): void => ctrl.abort();
    o.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => ctrl.abort(), 16_000);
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
          const out = await this.requestAudio(url, cleaned, o.mood, ctrl.signal);
          if (url === this.endpoint) this.primarySkipUntil = 0;
          return out;
        } catch (err) {
          lastErr = err;
          if (url === this.endpoint && this.endpoint !== this.fallbackEndpoint) {
            this.primarySkipUntil = Date.now() + 20_000;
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

  async synthesize(text: string, o: { mood: Mood; signal: AbortSignal }): Promise<Uint8Array> {
    const res = await this.synthesizeWithMime(text, o);
    return res.bytes;
  }

  private note(m: string): void {
    (this.c.log ?? ((s: string): void => console.warn(s)))(`[TTS] ${m}`);
  }
}
