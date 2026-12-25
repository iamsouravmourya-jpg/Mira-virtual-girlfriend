import type { AudioChunk, Mood } from '../shared/ipc';
import type { TtsProvider } from './tts';
import type { Utterance } from './sentence';

export interface SpeechOptions {
  utteranceId: string;
  epoch: number;
  tts: TtsProvider;
  signal: AbortSignal;
  send(c: AudioChunk): void;
  onStart(): void;
  waitPlayback(): Promise<void>;
  log(m: string): void;
  onError?(msg: string): void;
}

/** Synthesis starts the moment a sentence is complete (parallel), delivery is strictly ordered and epoch-stamped. */
export class SpeechPipeline {
  private seq = 0;
  private tail: Promise<void> = Promise.resolve();
  private mood: Mood = 'calm';
  private started = false;
  private errorShown = false;

  constructor(private readonly o: SpeechOptions) {}

  say(u: Utterance): void {
    if (!u.text || this.o.signal.aborted) return;
    const mood = u.mood ?? this.mood;
    this.mood = mood;
    const seq = this.seq++;
    const audioPromise = (
      this.o.tts.synthesizeWithMime
        ? this.o.tts.synthesizeWithMime(u.text, { mood, signal: this.o.signal })
        : this.o.tts.synthesize(u.text, { mood, signal: this.o.signal }).then((bytes) => ({ bytes, mime: 'audio/mpeg' }))
    ).catch((e: unknown) => {
      const msg = e instanceof Error ? e.message : String(e);
      if (!this.o.signal.aborted) {
        this.o.log(`tts: ${msg}`);
        if (!this.errorShown) {
          this.errorShown = true;
          this.o.onError?.(`Voice unavailable (${msg.slice(0, 120)})`);
        }
      }
      return null;
    });

    this.tail = this.tail.then(async () => {
      const res = await audioPromise;
      if (!res || res.bytes.byteLength === 0 || this.o.signal.aborted) return;
      this.o.send({
        utteranceId: this.o.utteranceId,
        epoch: this.o.epoch,
        seq,
        mood,
        mime: res.mime,
        data: res.bytes,
        last: false,
      });
      if (!this.started) {
        this.started = true;
        this.o.onStart();
      }
    });
  }

  async finish(): Promise<void> {
    await this.tail;
    if (!this.started || this.o.signal.aborted) return;
    this.o.send({
      utteranceId: this.o.utteranceId,
      epoch: this.o.epoch,
      seq: this.seq,
      mood: this.mood,
      data: new Uint8Array(0),
      last: true,
    });
    await this.o.waitPlayback();
  }
}