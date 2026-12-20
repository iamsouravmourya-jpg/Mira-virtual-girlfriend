"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SentenceSplitter = void 0;
exports.speechSafe = speechSafe;
const TAG = /\[(neutral|happy|thinking|teasing)\]/gi;
const LEAD = /^\s*\[(neutral|happy|thinking|teasing)\]\s*/i;
/** Strips mood tags, markdown, URLs, emoji: whatever must never reach the TTS engine. */
function speechSafe(s) {
    return s
        .replace(TAG, '')
        .replace(/https?:\/\/\S+/g, ' link ')
        .replace(/[*_`#>~|]/g, '')
        .replace(/\p{Extended_Pictographic}/gu, '')
        .replace(/\s+/g, ' ')
        .trim();
}
class SentenceSplitter {
    buf = '';
    first = true;
    pending = null;
    push(delta) {
        this.buf += delta;
        return this.drain(false);
    }
    flush() {
        return this.drain(true);
    }
    drain(final) {
        const out = [];
        for (let cut = this.cut(final); cut > 0; cut = this.cut(final)) {
            const raw = this.buf.slice(0, cut);
            this.buf = this.buf.slice(cut);
            const lead = LEAD.exec(raw);
            const mood = lead?.[1]?.toLowerCase() ?? null;
            const text = speechSafe(lead ? raw.slice(lead[0].length) : raw);
            if (!text) {
                if (mood)
                    this.pending = mood; // tag-only chunk applies to the next sentence
                continue;
            }
            out.push({ text, mood: mood ?? this.pending });
            this.pending = null;
            this.first = false;
        }
        return out;
    }
    cut(final) {
        const s = this.buf;
        if (!s.trim())
            return -1;
        if (!final && /^\s*\[[a-z]{0,8}$/i.test(s))
            return -1; // half-arrived "[hap"
        const re = /[.!?\u0964\u2026]+["')\]]*\s+|\n+/g;
        for (let m = re.exec(s); m; m = re.exec(s)) {
            const end = m.index + m[0].length;
            if (speechSafe(s.slice(0, end)).length >= 14)
                return end;
        }
        if (this.first) {
            const m = /^[^]{28,}?[,;\u2014]\s/.exec(s); // early clause flush -> faster first audio
            if (m)
                return m[0].length;
        }
        return final ? s.length : -1;
    }
}
exports.SentenceSplitter = SentenceSplitter;
