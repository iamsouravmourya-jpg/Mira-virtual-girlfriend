import type { MicResult } from '../shared/ipc';

/** Negotiated in order; the first type MediaRecorder actually supports wins. */
const MIME_CANDIDATES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', ''];

export class MicRecorder {
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private td = new Float32Array(1024);
  private rec: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private peak = 0;
  private t0 = 0;
  private meter = 0;
  private handsFree = false;
  private paused = false;
  private manualActive = false;
  private vadTimer = 0;
  private vadRecording = false;
  private vadSpeechTicks = 0;
  private vadSilenceMs = 0;
  private onAuto: ((r: MicResult & { auto: true }) => void) | null = null;
  private lastError: string | null = null;

  async init(): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone API unavailable in this window (secure context missing).');
    }
    // Release any prior stream/context cleanly so repeated init calls never exhaust AudioContexts.
    if (this.stream) {
      for (const tr of this.stream.getTracks()) tr.stop();
      this.stream = null;
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => undefined);
      this.ctx = null;
    }
    // AEC/NS/AGC on: first line of defence against speaker -> mic feedback
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    const ctx = new AudioContext();
    this.ctx = ctx;
    if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    ctx.createMediaStreamSource(this.stream).connect(analyser);
    this.analyser = analyser;
    this.lastError = null;
  }

  get initError(): string | null {
    return this.lastError;
  }

  /** Creates a recorder with the first supported MIME type; returns an error string when impossible. */
  private createRecorder(): { rec: MediaRecorder | null; error: string | null } {
    if (!this.stream) return { rec: null, error: 'Microphone stream is not open (init failed).' };
    for (const mime of MIME_CANDIDATES) {
      try {
        const rec = mime
          ? new MediaRecorder(this.stream, { mimeType: mime, audioBitsPerSecond: 32_000 })
          : new MediaRecorder(this.stream);
        return { rec, error: null };
      } catch {
        /* try the next candidate */
      }
    }
    return { rec: null, error: 'MediaRecorder could not start with any supported audio format.' };
  }

  setHandsFree(enabled: boolean, onAuto?: (r: MicResult & { auto: true }) => void): void {
    this.handsFree = enabled;
    if (onAuto) this.onAuto = onAuto;
    if (!enabled) {
      clearInterval(this.vadTimer);
      this.vadTimer = 0;
      if (this.vadRecording && this.rec && this.rec.state !== 'inactive') {
        this.vadRecording = false;
        try {
          this.rec.stop();
        } catch {
          /* recorder already stopped */
        }
      }
      return;
    }
    if (this.vadTimer || !this.analyser) return;
    this.vadTimer = window.setInterval(() => this.tickVad(), 60);
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    if (paused && this.vadRecording && this.rec && this.rec.state !== 'inactive') {
      this.vadRecording = false;
      this.rec.onstop = null;
      try {
        this.rec.stop();
      } catch {
        /* recorder already stopped */
      }
    }
  }

  private tickVad(): void {
    if (!this.handsFree || this.paused || this.manualActive || !this.analyser || !this.stream) return;
    this.analyser.getFloatTimeDomainData(this.td);
    let s = 0;
    for (const v of this.td) s += v * v;
    const rms = Math.sqrt(s / this.td.length);

    if (!this.vadRecording) {
      if (rms > 0.032) {
        this.vadSpeechTicks++;
        if (this.vadSpeechTicks >= 3) {
          this.vadSpeechTicks = 0;
          this.startVadCapture();
        }
      } else {
        this.vadSpeechTicks = 0;
      }
      return;
    }

    this.peak = Math.max(this.peak, rms);
    const elapsed = performance.now() - this.t0;
    if (rms < 0.015) {
      this.vadSilenceMs += 60;
    } else {
      this.vadSilenceMs = 0;
    }
    if (this.vadSilenceMs >= 1100 || elapsed >= 14000) {
      this.stopVadCapture();
    }
  }

  private startVadCapture(): void {
    if (!this.stream) return;
    const { rec, error } = this.createRecorder();
    if (!rec) {
      this.lastError = error;
      return;
    }
    this.vadRecording = true;
    this.vadSilenceMs = 0;
    this.chunks = [];
    this.peak = 0.03;
    this.t0 = performance.now();
    this.rec = rec;
    this.rec.ondataavailable = (e): void => {
      if (e.data.size) this.chunks.push(e.data);
    };
    try {
      this.rec.start(100);
    } catch (e) {
      this.vadRecording = false;
      this.lastError = e instanceof Error ? e.message : String(e);
    }
  }

  private stopVadCapture(): void {
    const rec = this.rec;
    this.rec = null;
    this.vadRecording = false;
    if (!rec || rec.state === 'inactive') return;
    const mime = rec.mimeType || 'audio/webm';
    const captured = [...this.chunks];
    this.chunks = [];
    rec.onstop = async (): Promise<void> => {
      try {
        const data = new Uint8Array(await new Blob(captured, { type: mime }).arrayBuffer());
        if (data.byteLength === 0) return; // nothing captured: never send STT an empty payload
        const result: MicResult & { auto: true } = {
          turnId: crypto.randomUUID(),
          mime,
          data,
          durationMs: performance.now() - this.t0,
          peakRms: this.peak,
          auto: true,
        };
        this.onAuto?.(result);
      } catch (e) {
        this.lastError = e instanceof Error ? e.message : String(e);
      }
    };
    try {
      rec.stop();
    } catch {
      /* recorder already stopped */
    }
  }

  /** Click-to-toggle start. Returns a human-readable error string, or null on success. */
  start(): string | null {
    if (!this.stream || !this.analyser) {
      return this.lastError ?? 'Microphone is not ready (permission denied or no input device).';
    }
    const created = this.createRecorder();
    if (!created.rec) {
      this.lastError = created.error;
      return created.error;
    }
    this.lastError = null;
    this.manualActive = true;
    if (this.vadRecording && this.rec && this.rec.state !== 'inactive') {
      this.vadRecording = false;
      this.rec.onstop = null;
      try {
        this.rec.stop();
      } catch {
        /* recorder already stopped */
      }
    }
    const analyser = this.analyser;
    this.chunks = [];
    this.peak = 0;
    this.t0 = performance.now();
    this.rec = created.rec;
    this.rec.ondataavailable = (e): void => {
      if (e.data.size) this.chunks.push(e.data);
    };
    try {
      this.rec.start(100);
    } catch (e) {
      this.manualActive = false;
      const msg = e instanceof Error ? e.message : String(e);
      this.lastError = msg;
      return `Microphone could not start: ${msg}`;
    }
    this.meter = window.setInterval(() => {
      analyser.getFloatTimeDomainData(this.td);
      let s = 0;
      for (const v of this.td) s += v * v;
      this.peak = Math.max(this.peak, Math.sqrt(s / this.td.length));
    }, 30);
    return null;
  }

  /** Stops the click-to-toggle recording; resolves null when nothing usable was captured. */
  stop(turnId: string): Promise<MicResult | null> {
    this.manualActive = false;
    clearInterval(this.meter);
    return new Promise((resolve) => {
      const rec = this.rec;
      this.rec = null;
      if (!rec || rec.state === 'inactive') {
        this.lastError = 'Recording was never started.';
        resolve(null);
        return;
      }
      const mime = rec.mimeType || 'audio/webm';
      const captured = [...this.chunks];
      this.chunks = [];
      rec.onstop = async (): Promise<void> => {
        try {
          const data = new Uint8Array(await new Blob(captured, { type: mime }).arrayBuffer());
          if (data.byteLength === 0) {
            this.lastError = 'Recording captured no audio (blob empty) — check the mic input device.';
            resolve(null);
            return;
          }
          resolve({ turnId, mime, data, durationMs: performance.now() - this.t0, peakRms: this.peak });
        } catch (e) {
          this.lastError = e instanceof Error ? e.message : String(e);
          resolve(null);
        }
      };
      try {
        rec.stop();
      } catch {
        this.lastError = 'Recording stopped unexpectedly.';
        resolve(null);
      }
    });
  }
}
