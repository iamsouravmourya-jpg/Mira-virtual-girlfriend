import type { AudioChunk, Mood } from '../shared/ipc';
import { cleanSpeechText, moodPitch, moodRate } from '../voice/clean';
import type { Utterance } from '../voice/sentence';

export interface VoiceQueueOptions {
  endpoint: string;
  getHeaders?: () => Record<string, string>;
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
  private epoch = 0;
  private gen = 0;
  private seq = 0;
  private activeMood: Mood = 'calm';
  private ctrl: AbortController | null = null;
  private tail: Promise<void> = Promise.resolve();
  private started = false;
  private closed = true;

  constructor(private readonly opts: VoiceQueueOptions) {}

  begin(utteranceId: string, initialMood: Mood = 'calm', epoch = 0): void {
    this.cancel();
    this.utteranceId = utteranceId;
    this.epoch = epoch;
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
    const epoch = this.epoch;
    const seq = this.seq++;
    const signal = this.ctrl.signal;

    const synthPromise = this.fetchAudio(cleaned, mood, signal);

    this.tail = this.tail.then(async () => {
      if (gen !== this.gen || signal.aborted) return;
      const res = await synthPromise;
      if (gen !== this.gen || signal.aborted || !res || res.bytes.byteLength === 0) return;

      if (!this.started) {
        this.started = true;
        this.opts.onSpeakingStart();
      }
      this.opts.onMoodChange?.(mood);
      this.opts.onChunk({ utteranceId, epoch, seq, mood, mime: res.mime, data: res.bytes, last: false });
    });
  }

  async finish(): Promise<boolean> {
    if (this.closed) return false;
    const gen = this.gen;
    const utteranceId = this.utteranceId;
    const epoch = this.epoch;
    const mood = this.activeMood;
    this.closed = true;

    await this.tail;
    if (gen !== this.gen || !this.started) return false;

    this.opts.onChunk({
      utteranceId,
      epoch,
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

  private async fetchAudio(
    text: string,
    mood: Mood,
    signal: AbortSignal,
  ): Promise<{ bytes: Uint8Array; mime: string } | null> {
    try {
      const res = await fetch(this.opts.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.opts.getHeaders?.() ?? {}),
        },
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
      const mime = res.headers.get('content-type') || 'audio/mpeg';
      return { bytes: new Uint8Array(await res.arrayBuffer()), mime };
    } catch (err) {
      if (!signal.aborted) {
        this.opts.onError?.(`TTS error: ${err instanceof Error ? err.message : String(err)}`);
      }
      return null;
    }
  }
}
