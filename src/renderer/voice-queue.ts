import type { AudioChunk, Mood } from '../shared/ipc';
import { cleanSpeechText, moodPitch, moodRate } from '../voice/tts';
import type { Utterance } from '../voice/sentence';

export interface VoiceQueueOptions {
  endpoint: string;
  onChunk: (chunk: AudioChunk) => void;
  onSpeakingStart: () => void;
  onError?: (msg: string) => void;
  onMoodChange?: (mood: Mood) => void;
}

/**
 * Sentence-by-sentence TTS queue with parallel background pre-fetching.
 * Sentence 1 starts synthesizing & playing immediately while sentences 2+ fetch in the background.
 * Calling cancel() aborts every in-flight request and prevents any overlapping voice playback.
 */
export class VoiceQueue {
  private utteranceId = '';
  private gen = 0;
  private seq = 0;
  private activeMood: Mood = 'calm';
  private ctrl: AbortController | null = null;
  private tail: Promise<void> = Promise.resolve();
  private started = false;
  private closed = true;

  constructor(private readonly opts: VoiceQueueOptions) {}

  begin(utteranceId: string, initialMood: Mood = 'calm'): void {
    this.cancel();
    this.utteranceId = utteranceId;
    this.activeMood = initialMood;
    this.seq = 0;
    this.started = false;
    this.closed = false;
    this.ctrl = new AbortController();
    this.tail = Promise.resolve();
  }

  enqueue(u: Utterance): void {
    if (this.closed || !this.ctrl) return;
    const cleaned = cleanSpeechText(u.text);
    if (!cleaned) return;

    const mood = u.mood ?? this.activeMood;
    this.activeMood = mood;

    const gen = this.gen;
    const utteranceId = this.utteranceId;
    const seq = this.seq++;
    const signal = this.ctrl.signal;

    // Pre-fetch immediately in background so next sentence is ready before previous finishes.
    const synthPromise = this.fetchAudio(cleaned, mood, signal);

    this.tail = this.tail.then(async () => {
      if (gen !== this.gen || signal.aborted) return;
      const data = await synthPromise;
      if (gen !== this.gen || signal.aborted || !data || data.byteLength === 0) return;

      if (!this.started) {
        this.started = true;
        this.opts.onSpeakingStart();
      }
      this.opts.onMoodChange?.(mood);
      this.opts.onChunk({ utteranceId, seq, mood, data, last: false });
    });
  }

  async finish(): Promise<boolean> {
    if (this.closed) return false;
    const gen = this.gen;
    const utteranceId = this.utteranceId;
    const mood = this.activeMood;
    this.closed = true;

    await this.tail;
    if (gen !== this.gen || !this.started) return false;

    this.opts.onChunk({
      utteranceId,
      seq: this.seq,
      mood,
      data: new Uint8Array(0),
      last: true,
    });
    return true;
  }

  cancel(): void {
    this.gen++;
    this.closed = true;
    this.started = false;
    this.ctrl?.abort();
    this.ctrl = null;
  }

  private async fetchAudio(text: string, mood: Mood, signal: AbortSignal): Promise<Uint8Array | null> {
    try {
      const res = await fetch(this.opts.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          rate: moodRate(mood),
          pitch: moodPitch(mood),
        }),
        signal,
      });
      if (!res.ok) {
        const errTxt = await res.text().catch(() => res.statusText);
        if (!signal.aborted) this.opts.onError?.(`TTS unavailable (${res.status}): ${errTxt.slice(0, 120)}`);
        return null;
      }
      return new Uint8Array(await res.arrayBuffer());
    } catch (err) {
      if (!signal.aborted) {
        this.opts.onError?.(`TTS error: ${err instanceof Error ? err.message : String(err)}`);
      }
      return null;
    }
  }
}
