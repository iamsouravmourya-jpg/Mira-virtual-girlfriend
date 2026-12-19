import { z } from 'zod';

export interface SttProvider {
  transcribe(audio: { data: Uint8Array; mime: string }, signal: AbortSignal): Promise<string>;
}

const HALLUCINATIONS = /^(thanks? for watching[.!]?|thank you[.!]?|subscribe[.!]?|you|bye[.!]?|\.+)$/i;
const BIAS = 'Hinglish conversation, Hindi and English mixed, written in Roman script. Kal yaar, kya haal hai, YouTube pe gaana laga do.';
const Out = z.object({ text: z.string() });

/** Groq Whisper and local faster-whisper servers (speaches / faster-whisper-server) share this OpenAI-style endpoint. */
export class OpenAiCompatStt implements SttProvider {
  constructor(private readonly c: { baseUrl: string; apiKey?: string; model: string }) {}

  async transcribe(audio: { data: Uint8Array; mime: string }, signal: AbortSignal): Promise<string> {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(audio.data)], { type: audio.mime }), 'speech.webm');
    form.append('model', this.c.model);
    form.append('response_format', 'json');
    form.append('temperature', '0');
    form.append('prompt', BIAS);
    const res = await fetch(`${this.c.baseUrl}/audio/transcriptions`, {
      method: 'POST',
      body: form,
      signal,
      headers: this.c.apiKey ? { Authorization: `Bearer ${this.c.apiKey}` } : {},
    });
    if (!res.ok) throw new Error(`STT ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const text = Out.parse(await res.json()).text.trim();
    return HALLUCINATIONS.test(text) ? '' : text;
  }
}