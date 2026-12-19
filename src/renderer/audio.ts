import type { AudioChunk, Mood } from '../shared/ipc';

export class AudioPlayer {
  readonly analyser: AnalyserNode;
  private readonly ctx = new AudioContext({ latencyHint: 'interactive' });
  private nextAt = 0;
  private gen = 0;
  private currentUtteranceId: string | null = null;
  private chain: Promise<void> = Promise.resolve();
  private sources = new Set<AudioBufferSourceNode>();
  private moods: { at: number; mood: Mood }[] = [];

  constructor(
    private readonly onMood: (m: Mood) => void,
    private readonly onEnded: (utteranceId: string) => void,
    private readonly onResetMouth?: () => void,
  ) {
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.analyser.smoothingTimeConstant = 0.3;
    this.analyser.connect(this.ctx.destination);
  }

  /** Decode strictly in arrival order (decodeAudioData is async and can otherwise reorder sentences). */
  enqueue(c: AudioChunk): void {
    if (this.currentUtteranceId && this.currentUtteranceId !== c.utteranceId) {
      this.stop(); // prevent overlapping voices when a new reply starts
    }
    this.currentUtteranceId = c.utteranceId;
    const gen = this.gen;
    void this.ctx.resume();
    this.chain = this.chain
      .then(async () => {
        if (gen !== this.gen) return;
        if (c.last) {
          await this.idle(gen);
          if (gen === this.gen) {
            this.currentUtteranceId = null;
            this.onResetMouth?.();
            this.onEnded(c.utteranceId);
          }
          return;
        }
        if (c.data.byteLength === 0) return;
        const ab = c.data.buffer.slice(c.data.byteOffset, c.data.byteOffset + c.data.byteLength) as ArrayBuffer;
        const buf = await this.ctx.decodeAudioData(ab);
        if (gen !== this.gen) return;
        const src = this.ctx.createBufferSource();
        src.buffer = buf;
        src.connect(this.analyser);
        const at = Math.max(this.ctx.currentTime + 0.03, this.nextAt);
        src.start(at);
        this.nextAt = at + buf.duration;
        this.moods.push({ at, mood: c.mood });
        this.sources.add(src);
        src.onended = (): void => {
          this.sources.delete(src);
          if (this.sources.size === 0) this.onResetMouth?.();
        };
      })
      .catch((e: unknown) => {
        console.warn('audio decode failed', e);
        this.onResetMouth?.();
      });
  }

  tick(): void {
    // called every frame: apply a sentence's mood exactly when it starts playing
    const m = this.moods[0];
    if (m && m.at <= this.ctx.currentTime) {
      this.moods.shift();
      this.onMood(m.mood);
    }
  }

  stop(): void {
    // barge-in / cancel: kill playback instantly
    this.gen++;
    for (const s of this.sources) {
      try {
        s.stop();
      } catch {
        /* already ended */
      }
    }
    this.sources.clear();
    this.moods = [];
    this.nextAt = 0;
    this.currentUtteranceId = null;
    this.onResetMouth?.();
  }

  private idle(gen: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setInterval(() => {
        if (gen !== this.gen || this.sources.size === 0) {
          clearInterval(t);
          resolve();
        }
      }, 50);
    });
  }
}