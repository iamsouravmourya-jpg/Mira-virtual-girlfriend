"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.EdgeTts = void 0;
exports.cleanSpeechText = cleanSpeechText;
const DELTA = {
    neutral: { rate: -4, pitch: 3 },
    happy: { rate: 0, pitch: 5 },
    thinking: { rate: -8, pitch: 1 },
    teasing: { rate: -2, pitch: 6 },
};
const pct = (n) => `${n >= 0 ? '+' : ''}${Math.round(n)}%`;
const hz = (n) => `${n >= 0 ? '+' : ''}${Math.round(n)}Hz`;
function cleanSpeechText(raw) {
    return raw
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/https?:\/\/\S+|www\.\S+/gi, ' ')
        .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u200D]/gu, ' ')
        .replace(/[`*_~>#]+/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}
/** Proxies speech synthesis to the local FastAPI edge-tts sidecar (POST /api/speak). */
class EdgeTts {
    c;
    endpoint;
    constructor(c) {
        this.c = c;
        this.endpoint = c.endpoint ?? 'http://127.0.0.1:8765/api/speak';
    }
    async synthesize(text, o) {
        if (o.signal.aborted)
            throw new Error('aborted');
        const cleaned = cleanSpeechText(text);
        if (!cleaned)
            return new Uint8Array(0);
        const d = DELTA[o.mood];
        const rate = pct(d.rate);
        const pitch = hz(d.pitch);
        const res = await fetch(this.endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: cleaned, rate, pitch }),
            signal: o.signal,
        });
        if (!res.ok) {
            const msg = await res.text().catch(() => res.statusText);
            throw new Error(`TTS ${res.status}: ${msg}`);
        }
        return new Uint8Array(await res.arrayBuffer());
    }
}
exports.EdgeTts = EdgeTts;
