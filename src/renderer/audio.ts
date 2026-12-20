import type { AudioChunk, Mood } from '../shared/ipc';

/**
 * Single reused Web Audio API player + AnalyserNode.
 * AudioContext is created lazily and resumed on user gesture to satisfy browser autoplay rules.
 */
export class AudioPlayer {
  private ctx: AudioContext | null = null;
  private analyserNode: AnalyserNode | null = null;
  private nextAt = 0;
  private gen = 0;
  private currentUtteranceId: string | null = null;
  private chain: Promise<void> = Promise.resolve();
  private sources = new Set<AudioBufferSourceNode>();
  private moods: { at: number; mood: Mood }[] = [];
  private onAnalyserReady: ((a: AnalyserNode) => void) | null = null;

  constructor(
    private readonly onMood: (m: Mood) => void,
    private readonly onEnded: (utteranceId: string) => void,
    private readonly onResetMouth?: () => void,
  ) {}

  get analyser(): AnalyserNode | null {
    return this.analyserNode;
  }

  get isPlaying(): boolean {
    return this.sources.size > 0;
  }

  setAnalyserListener(cb: (a: AnalyserNode) => void): void {
    this.onAnalyserReady = cb;
    if (this.analyserNode) cb(this.analyserNode);
  }

  private ensureContext(): { ctx: AudioContext; analyser: AnalyserNode } {
    if (!this.ctx) {
      this.ctx = new AudioContext({ latencyHint: 'interactive' });
      this.analyserNode = this.ctx.createAnalyser();
      this.analyserNode.fftSize = 1024;
      this.analyserNode.smoothingTimeConstant = 0.35;
      this.analyserNode.connect(this.ctx.destination);
      this.onAnalyserReady?.(this.analyserNode);
    }
    return { ctx: this.ctx, analyser: this.analyserNode! };
  }

  /** Call from click/keydown/submit handlers to unlock/resume the shared AudioContext. */
  unlock(): void {
    const { ctx } = this.ensureContext();
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined);
    }
  }

  /** Decode strictly in arrival order (decodeAudioData is async and can otherwise reorder sentences). */
  enqueue(c: AudioChunk): void {
    if (this.currentUtteranceId && this.currentUtteranceId !== c.utteranceId) {
      this.stop(); // prevent overlapping voices when a new reply starts
    }
    this.currentUtteranceId = c.utteranceId;
    const gen = this.gen;
    const { ctx, analyser } = this.ensureContext();
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined);
    }

    this.chain = this.chain
      .then(async () => {
        if (gen !== this.gen) return;
        if (c.last) {
          await this.waitIdle(gen);
          if (gen === this.gen) {
            this.currentUtteranceId = null;
            this.nextAt = 0;
            this.onResetMouth?.();
            this.onEnded(c.utteranceId);
          }
          return;
        }
        if (c.data.byteLength === 0) return;

        const ab = c.data.buffer.slice(c.data.byteOffset, c.data.byteOffset + c.data.byteLength) as ArrayBuffer;
        const buf = await ctx.decodeAudioData(ab);
        if (gen !== this.gen) return;

        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(analyser);

        const at = Math.max(ctx.currentTime + 0.025, this.nextAt);
        src.start(at);
        this.nextAt = at + buf.duration;
        this.moods.push({ at, mood: c.mood });
        this.sources.add(src);

        src.onended = (): void => {
          this.sources.delete(src);
          if (this.sources.size === 0) {
            this.onResetMouth?.();
          }
        };
      })
      .catch((e: unknown) => {
        console.warn('[mira] audio decode failed:', e);
        this.onResetMouth?.();
      });
  }

  tick(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const m = this.moods[0];
    if (m && m.at <= ctx.currentTime) {
      this.moods.shift();
      this.onMood(m.mood);
    }
  }

  /** Stop all active playback immediately and reset lip-sync mouth state. */
  stop(): void {
    this.gen++;
    for (const s of this.sources) {
      try {
        s.stop();
        s.disconnect();
      } catch {
        /* already stopped */
      }
    }
    this.sources.clear();
    this.moods = [];
    this.nextAt = 0;
    this.currentUtteranceId = null;
    this.onResetMouth?.();
  }

  private waitIdle(gen: number): Promise<void> {
    return new Promise((resolve) => {
      const t = window.setInterval(() => {
        if (gen !== this.gen || this.sources.size === 0) {
          window.clearInterval(t);
          resolve();
        }
      }, 45);
    });
  }
}