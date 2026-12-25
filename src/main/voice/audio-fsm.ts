import type { AssistantState, AudioPhase } from '../../shared/ipc';

export interface AudioFsmSink {
  onPhaseChange(phase: AudioPhase, epoch: number, legacyState: AssistantState): void;
  onStopAudio(reason: 'barge_in' | 'cancel', epoch: number): void;
  onResumeMic(epoch: number): void;
}

const PHASE_TO_STATE: Record<AudioPhase, AssistantState> = {
  IDLE: 'idle',
  LISTENING: 'listening',
  TRANSCRIBING: 'transcribing',
  THINKING: 'thinking',
  SPEAKING: 'speaking',
  BARGE_IN_STOPPING: 'idle',
};

/**
 * Single authoritative Main-owned Audio State Machine.
 * Uses a monotonically increasing `epoch` so stale renderer playback-ended events or
 * uncancelled timers can never unpause the mic during a newer utterance.
 */
export class AudioFsm {
  private _phase: AudioPhase = 'IDLE';
  private _epoch = 1;
  private _micPaused = false;
  private resumeTimer: NodeJS.Timeout | null = null;
  private activeUtteranceId: string | null = null;

  constructor(private readonly sink: AudioFsmSink) {}

  get phase(): AudioPhase {
    return this._phase;
  }

  get epoch(): number {
    return this._epoch;
  }

  get micPaused(): boolean {
    return this._micPaused;
  }

  private clearResumeTimer(): void {
    if (this.resumeTimer) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }
  }

  private setPhase(next: AudioPhase): void {
    this._phase = next;
    this.sink.onPhaseChange(next, this._epoch, PHASE_TO_STATE[next]);
  }

  beginListening(): number {
    this.clearResumeTimer();
    if (this._phase !== 'IDLE') {
      this.bargeIn('barge_in');
    }
    this._epoch++;
    this._micPaused = false;
    this.setPhase('LISTENING');
    return this._epoch;
  }

  beginTranscribing(): number {
    this.clearResumeTimer();
    if (this._phase === 'IDLE') this._epoch++;
    this.setPhase('TRANSCRIBING');
    return this._epoch;
  }

  beginThinking(): number {
    this.clearResumeTimer();
    if (this._phase === 'IDLE') this._epoch++;
    this.setPhase('THINKING');
    return this._epoch;
  }

  beginSpeaking(utteranceId: string): number {
    this.clearResumeTimer();
    this._micPaused = true;
    this.activeUtteranceId = utteranceId;
    if (this._phase !== 'SPEAKING') {
      this.setPhase('SPEAKING');
    }
    return this._epoch;
  }

  /**
   * Called by renderer when playback finishes. Ignores stale epochs or mismatched utterance IDs.
   */
  onPlaybackEnded(utteranceId: string, epoch: number): boolean {
    if (epoch !== this._epoch) return false;
    if (this.activeUtteranceId && utteranceId !== this.activeUtteranceId) return false;
    this.activeUtteranceId = null;
    if (this._phase === 'SPEAKING') {
      this.setPhase('IDLE');
    }
    this.scheduleMicResume(epoch);
    return true;
  }

  bargeIn(reason: 'barge_in' | 'cancel'): number {
    this.clearResumeTimer();
    this.activeUtteranceId = null;
    this._epoch++;
    const newEpoch = this._epoch;
    this._micPaused = false;
    this.setPhase('BARGE_IN_STOPPING');
    this.sink.onStopAudio(reason, newEpoch);
    this.setPhase('IDLE');
    this.sink.onResumeMic(newEpoch);
    return newEpoch;
  }

  finishToIdle(): void {
    this.clearResumeTimer();
    const epochAtDone = this._epoch;
    this.activeUtteranceId = null;
    if (this._phase !== 'IDLE') {
      this.setPhase('IDLE');
    }
    this.scheduleMicResume(epochAtDone);
  }

  dispose(): void {
    this.clearResumeTimer();
    this.activeUtteranceId = null;
  }

  private scheduleMicResume(expectedEpoch: number): void {
    this.clearResumeTimer();
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = null;
      if (this._epoch !== expectedEpoch || this._phase === 'SPEAKING') return;
      this._micPaused = false;
      this.sink.onResumeMic(expectedEpoch);
    }, 220);
  }
}
