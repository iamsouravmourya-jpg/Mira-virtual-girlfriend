"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SpeechPipeline = void 0;
/** Synthesis starts the moment a sentence is complete (parallel), delivery is strictly ordered. */
class SpeechPipeline {
    o;
    seq = 0;
    tail = Promise.resolve();
    mood = 'neutral';
    started = false;
    constructor(o) {
        this.o = o;
    }
    say(u) {
        if (!u.text || this.o.signal.aborted)
            return;
        const mood = u.mood ?? this.mood;
        this.mood = mood;
        const seq = this.seq++;
        const audio = this.o.tts.synthesize(u.text, { mood, signal: this.o.signal }).catch((e) => {
            if (!this.o.signal.aborted)
                this.o.log(`tts: ${String(e)}`);
            return null;
        });
        this.tail = this.tail.then(async () => {
            const data = await audio;
            if (!data || this.o.signal.aborted)
                return;
            this.o.send({ utteranceId: this.o.utteranceId, seq, mood, data, last: false });
            if (!this.started) {
                this.started = true;
                this.o.onStart();
            }
        });
    }
    async finish() {
        await this.tail;
        if (!this.started || this.o.signal.aborted)
            return;
        this.o.send({ utteranceId: this.o.utteranceId, seq: this.seq, mood: this.mood, data: new Uint8Array(0), last: true });
        await this.o.waitPlayback();
    }
}
exports.SpeechPipeline = SpeechPipeline;
