import type { AudioChunk, Mood } from '../shared/ipc';

/** Normalizes any wire shape (Uint8Array / ArrayBuffer / base64 string / number[]) into bytes. */
export const toAudioBytes = (d: unknown): Uint8Array | null => {
  try {
    if (d instanceof Uint8Array) return d.byteLength > 0 ? d : null;
    if (d instanceof ArrayBuffer) return d.byteLength > 0 ? new Uint8Array(d) : null;
    if (typeof d === 'string' && d.length > 0) {
      const bin = atob(d);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out.byteLength > 0 ? out : null;
    }
    if (Array.isArray(d) && d.length > 0) return new Uint8Array(d as number[]);
  } catch {
    /* fall through to null */
  }
  return null;
};

/**
 * Single reused Web Audio API player + AnalyserNode.
 * Tracks utteranceId AND epoch so stale chunks/callbacks after a barge-in never trigger or unpause the mic.
 */
export class AudioPlayer {
  private ctx: AudioContext | null = null;
  private analyserNode: AnalyserNode | null = null;
  private nextAt = 0;
  private gen = 0;
  private currentUtteranceId: string | null = null;
  private currentEpoch = 0;
  private chain: Promise<void> = Promise.resolve();
  private sources = new Set<AudioBufferSourceNode>();
  private fallbacks = new Set<HTMLAudioElement>();
  private moods: { at: number; mood: Mood }[] = [];
  private onAnalyserReady: ((a: AnalyserNode) => void) | null = null;

  constructor(
    private readonly onMood: (m: Mood) => void,
    private readonly onEnded: (utteranceId: string, epoch: number) => void,
    private readonly onResetMouth?: () => void,
  ) {}

  get analyser(): AnalyserNode | null {
    return this.analyserNode;
  }

  get isPlaying(): boolean {
    return this.sources.size > 0 || this.fallbacks.size > 0;
  }

  setAnalyserListener(cb: (a: AnalyserNode) => void): void {
    this.onAnalyserReady = cb;
    if (this.analyserNode) cb(this.analyserNode);
  }

  private ensureContext(): { ctx: AudioContext; analyser: AnalyserNode } {
    if (!this.ctx) {
      const ctx = new AudioContext({ latencyHint: 'interactive' });
      ctx.onstatechange = (): void => {
        if (ctx.state === 'suspended' && this.isPlaying) {
          void ctx.resume().catch(() => undefined);
        }
      };
      this.ctx = ctx;
      this.analyserNode = ctx.createAnalyser();
      this.analyserNode.fftSize = 1024;
      this.analyserNode.smoothingTimeConstant = 0.35;
      this.analyserNode.connect(ctx.destination);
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
    const chunkEpoch = typeof c.epoch === 'number' ? c.epoch : 0;
    if (chunkEpoch > 0 && chunkEpoch < this.currentEpoch) {
      return; // drop stale chunk from pre-barge-in epoch
    }
    if (
      (this.currentUtteranceId && this.currentUtteranceId !== c.utteranceId) ||
      (chunkEpoch > this.currentEpoch && this.currentEpoch > 0)
    ) {
      this.stop(chunkEpoch);
    }
    this.currentUtteranceId = c.utteranceId;
    this.currentEpoch = Math.max(this.currentEpoch, chunkEpoch);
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
            const endedEpoch = this.currentEpoch;
            this.currentUtteranceId = null;
            this.nextAt = 0;
            this.onResetMouth?.();
            this.onEnded(c.utteranceId, endedEpoch);
          }
          return;
        }
        const bytes = toAudioBytes(c.data);
        if (!bytes) {
          console.warn('[ammu] audio chunk arrived empty/undecodable; skipping seq', c.seq);
          return;
        }
        const ab = bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        ) as ArrayBuffer;

        try {
          // Resume right before every playback attempt; a suspended context silently
          // parks scheduled sources and leaves the turn stuck in Speaking.
          if (ctx.state === 'suspended') await ctx.resume().catch(() => undefined);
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
            if (this.sources.size === 0 && this.fallbacks.size === 0) {
              this.onResetMouth?.();
            }
          };
        } catch (e) {
          console.warn('[ammu] audio decode failed, using <audio> fallback:', e);
          await this.playFallback(bytes, gen, c.mood, c.mime || 'audio/mpeg');
        }
      })
      .catch((e: unknown) => {
        console.warn('[ammu] audio playback failed:', e);
        this.onResetMouth?.();
      });
  }

  /** HTMLAudioElement fallback for chunks decodeAudioData rejects; still keeps queue order + ended signal. */
  private playFallback(bytes: Uint8Array, gen: number, mood: Mood, mime: string): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      let timer = 0;
      let url = '';
      let el: HTMLAudioElement | null = null;
      const done = (): void => {
        if (settled) return;
        settled = true;
        if (timer) window.clearTimeout(timer);
        if (el) {
          this.fallbacks.delete(el);
          el.onended = null;
          el.onerror = null;
          el.src = '';
        }
        if (url) URL.revokeObjectURL(url);
        if (gen === this.gen && this.sources.size === 0 && this.fallbacks.size === 0) {
          this.onResetMouth?.();
        }
        resolve();
      };
      try {
        url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
        el = new Audio(url);
        this.fallbacks.add(el);
        el.onended = done;
        el.onerror = done;
        timer = window.setTimeout(done, 30_000);
        void el
          .play()
          .then(() => {
            if (gen === this.gen) this.onMood(mood);
          })
          .catch(done);
      } catch {
        done();
      }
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
  stop(minEpoch?: number): void {
    if (typeof minEpoch === 'number' && minEpoch > this.currentEpoch) {
      this.currentEpoch = minEpoch;
    }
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
    for (const el of this.fallbacks) {
      try {
        el.pause();
        el.onended = null;
        el.onerror = null;
        el.src = '';
      } catch {
        /* already stopped */
      }
    }
    this.fallbacks.clear();
    this.moods = [];
    this.nextAt = 0;
    this.currentUtteranceId = null;
    this.onResetMouth?.();
  }

  private waitIdle(gen: number): Promise<void> {
    return new Promise((resolve) => {
      const t = window.setInterval(() => {
        if (gen !== this.gen || (this.sources.size === 0 && this.fallbacks.size === 0)) {
          window.clearInterval(t);
          resolve();
        }
      }, 45);
    });
  }
}
