import { normalizeMood, type Mood } from '../shared/ipc';

export interface Utterance {
  text: string;
  mood: Mood | null;
}

const TAG_RE = /\[(happy|shy|thinking|calm|neutral|teasing)\]/gi;
const LEAD_RE = /^\s*\[(happy|shy|thinking|calm|neutral|teasing)\]\s*/i;
const CODE_BLOCK_RE = /```[\s\S]*?```/g;
const URL_RE = /https?:\/\/\S+|www\.\S+/gi;

/** Strips mood tags, markdown, code blocks, URLs, and emoji so they never reach TTS. */
export function speechSafe(s: string): string {
  return s
    .replace(CODE_BLOCK_RE, ' ')
    .replace(TAG_RE, ' ')
    .replace(URL_RE, ' ')
    .replace(/[`*_~>#|]+/g, '')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Strips mood tags for visible chat transcripts while keeping text natural. */
export function stripMoodTags(s: string): string {
  return s.replace(TAG_RE, '').replace(/\s+/g, ' ').trim();
}

/** Extracts the leading mood tag if present, returning both mood and cleaned text. */
export function extractLeadingMood(s: string): { mood: Mood | null; text: string } {
  const lead = LEAD_RE.exec(s);
  if (!lead) return { mood: null, text: s };
  return { mood: normalizeMood(lead[1]), text: s.slice(lead[0].length) };
}

/** Splits a complete reply string on sentence boundaries (।, ., ?, !) with mood tracking. */
export function splitIntoUtterances(fullText: string, defaultMood: Mood = 'calm'): Utterance[] {
  const splitter = new SentenceSplitter();
  const out = [...splitter.push(fullText), ...splitter.flush()];
  let activeMood: Mood = defaultMood;
  return out.map((u) => {
    if (u.mood) activeMood = u.mood;
    return { text: u.text, mood: activeMood };
  });
}

export class SentenceSplitter {
  private buf = '';
  private first = true;
  private pending: Mood | null = null;

  push(delta: string): Utterance[] {
    this.buf += delta;
    return this.drain(false);
  }

  flush(): Utterance[] {
    return this.drain(true);
  }

  private drain(final: boolean): Utterance[] {
    const out: Utterance[] = [];
    for (let cut = this.cut(final); cut > 0; cut = this.cut(final)) {
      const raw = this.buf.slice(0, cut);
      this.buf = this.buf.slice(cut);
      const { mood, text: withoutLead } = extractLeadingMood(raw);
      const text = speechSafe(withoutLead);
      if (!text) {
        if (mood) this.pending = mood; // tag-only chunk applies to the next sentence
        continue;
      }
      out.push({ text, mood: mood ?? this.pending });
      this.pending = null;
      this.first = false;
    }
    return out;
  }

  private cut(final: boolean): number {
    const s = this.buf;
    if (!s.trim()) return -1;
    if (!final && /^\s*\[[a-z]{0,10}$/i.test(s)) return -1; // half-arrived "[thi"
    const re = /[।.?!]+["')\]]*\s+|\n+/g;
    for (let m = re.exec(s); m; m = re.exec(s)) {
      const end = m.index + m[0].length;
      if (speechSafe(s.slice(0, end)).length >= 8) return end;
    }
    if (final) return s.length;
    if (this.first) {
      const early = /^[\s\S]{16,}?[,;:—–]\s/.exec(s); // early clause flush -> lower first-audio latency
      if (early) return early[0].length;
    }
    return -1;
  }
}