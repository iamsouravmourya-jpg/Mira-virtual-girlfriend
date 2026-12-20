import { z } from 'zod';

export interface SttProvider {
  transcribe(audio: { data: Uint8Array; mime: string }, signal: AbortSignal): Promise<string>;
}

const HALLUCINATIONS = /^(thanks? for watching[.!]?|thank you[.!]?|subscribe[.!]?|you|bye[.!]?|\.+)$/i;
const BIAS = 'Hinglish conversation, Hindi and English mixed, written in Roman script. Kal yaar, kya haal hai, YouTube pe gaana laga do.';
const Out = z.object({ text: z.string() });

/** Groq Whisper and local faster-whisper servers (speaches / faster-whisper-server) share this OpenAI-style endpoint. */
export class OpenAiCompatStt implements SttProvider {
  constructor(
    private readonly c: {
      baseUrl: string;
      apiKey?: string;
      model: string;
      fallbackModel?: string;
      log?: (m: string) => void;
    },
  ) {}

  private note(m: string): void {
    const line = `[STT] ${m}`;
    (this.c.log ?? ((s: string): void => console.warn(s)))(line);
  }

  private async once(model: string, audio: { data: Uint8Array; mime: string }, signal: AbortSignal): Promise<string> {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(audio.data)], { type: audio.mime }), 'speech.webm');
    form.append('model', model);
    form.append('response_format', 'json');
    form.append('temperature', '0');
    form.append('prompt', BIAS);
    const res = await fetch(`${this.c.baseUrl.replace(/\/+$/, '')}/audio/transcriptions`, {
      method: 'POST',
      body: form,
      signal,
      headers: this.c.apiKey ? { Authorization: `Bearer ${this.c.apiKey}` } : {},
    });
    if (!res.ok) throw new Error(`STT ${res.status} (${model}): ${(await res.text()).slice(0, 200)}`);
    const text = Out.parse(await res.json()).text.trim();
    if (!text) this.note(`model ${model} returned an empty transcript`);
    return HALLUCINATIONS.test(text) ? '' : text;
  }

  /** Tries the active Whisper model, then falls back (e.g. whisper-large-v3-turbo -> whisper-large-v3) when the primary model is unavailable. */
  async transcribe(audio: { data: Uint8Array; mime: string }, signal: AbortSignal): Promise<string> {
    const models =
      this.c.fallbackModel && this.c.fallbackModel !== this.c.model ? [this.c.model, this.c.fallbackModel] : [this.c.model];
    let lastErr = 'STT failed';
    for (let i = 0; i < models.length; i++) {
      try {
        const out = await this.once(models[i], audio, signal);
        this.note(`transcribed with ${models[i]} (${audio.data.byteLength} bytes in)`);
        return out;
      } catch (e) {
        if (signal.aborted) throw e;
        lastErr = e instanceof Error ? e.message : String(e);
        this.note(`model ${models[i]} failed: ${lastErr}`);
        const retriable = /(40[034]|410)|model|decommission|not found|unsupported/i.test(lastErr);
        if (!retriable || i === models.length - 1) throw new Error(lastErr);
      }
    }
    throw new Error(lastErr);
  }
}
