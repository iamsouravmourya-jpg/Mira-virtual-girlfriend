import type { MicResult } from '../shared/ipc';

export class MicRecorder {
  private stream: MediaStream | null = null;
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

  async init(): Promise<void> {
    // AEC/NS/AGC on: first line of defence against speaker -> mic feedback
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    const ctx = new AudioContext();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    ctx.createMediaStreamSource(this.stream).connect(analyser);
    this.analyser = analyser;
  }

  setHandsFree(enabled: boolean, onAuto?: (r: MicResult & { auto: true }) => void): void {
    this.handsFree = enabled;
    if (onAuto) this.onAuto = onAuto;
    if (!enabled) {
      clearInterval(this.vadTimer);
      this.vadTimer = 0;
      if (this.vadRecording && this.rec && this.rec.state !== 'inactive') {
        this.vadRecording = false;
        this.rec.stop();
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
      this.rec.stop();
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
    this.vadRecording = true;
    this.vadSilenceMs = 0;
    this.chunks = [];
    this.peak = 0.03;
    this.t0 = performance.now();
    this.rec = new MediaRecorder(this.stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 32_000 });
    this.rec.ondataavailable = (e): void => {
      if (e.data.size) this.chunks.push(e.data);
    };
    this.rec.start(100);
  }

  private stopVadCapture(): void {
    const rec = this.rec;
    this.vadRecording = false;
    if (!rec || rec.state === 'inactive') return;
    rec.onstop = async (): Promise<void> => {
      const data = new Uint8Array(await new Blob(this.chunks, { type: 'audio/webm' }).arrayBuffer());
      const result: MicResult & { auto: true } = {
        turnId: crypto.randomUUID(),
        mime: 'audio/webm',
        data,
        durationMs: performance.now() - this.t0,
        peakRms: this.peak,
        auto: true,
      };
      this.onAuto?.(result);
    };
    rec.stop();
  }

  start(): void {
    if (!this.stream || !this.analyser) return;
    this.manualActive = true;
    if (this.vadRecording && this.rec && this.rec.state !== 'inactive') {
      this.vadRecording = false;
      this.rec.onstop = null;
      this.rec.stop();
    }
    const analyser = this.analyser;
    this.chunks = [];
    this.peak = 0;
    this.t0 = performance.now();
    this.rec = new MediaRecorder(this.stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 32_000 });
    this.rec.ondataavailable = (e): void => {
      if (e.data.size) this.chunks.push(e.data);
    };
    this.rec.start(100);
    this.meter = window.setInterval(() => {
      analyser.getFloatTimeDomainData(this.td);
      let s = 0;
      for (const v of this.td) s += v * v;
      this.peak = Math.max(this.peak, Math.sqrt(s / this.td.length));
    }, 30);
  }

  stop(turnId: string): Promise<MicResult | null> {
    this.manualActive = false;
    return new Promise((resolve) => {
      const rec = this.rec;
      if (!rec || rec.state === 'inactive') {
        resolve(null);
        return;
      }
      rec.onstop = async (): Promise<void> => {
        clearInterval(this.meter);
        const data = new Uint8Array(await new Blob(this.chunks, { type: 'audio/webm' }).arrayBuffer());
        resolve({ turnId, mime: 'audio/webm', data, durationMs: performance.now() - this.t0, peakRms: this.peak });
      };
      rec.stop();
    });
  }
}