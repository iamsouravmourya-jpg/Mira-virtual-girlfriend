import type { Mood } from '../shared/ipc';

/** Allowed free Microsoft Edge neural Indian voices. */
export const ALLOWED_EDGE_VOICES = [
  'hi-IN-SwaraNeural',
  'en-IN-NeerjaExpressiveNeural',
  'en-IN-NeerjaNeural',
  'hi-IN-MadhurNeural',
] as const;

export const DEFAULT_TTS_VOICE = 'hi-IN-SwaraNeural';
export const DEFAULT_TTS_RATE = '-2%';
export const DEFAULT_TTS_PITCH = '+1Hz';

/** Natural conversational prosody tuning per mood for hi-IN-SwaraNeural. */
const DELTA: Record<Mood, { rate: number; pitch: number }> = {
  calm: { rate: -2, pitch: 1 },
  happy: { rate: 2, pitch: 3 },
  thinking: { rate: -6, pitch: -1 },
  shy: { rate: -3, pitch: 2 },
};

export const moodRate = (mood: Mood): string => {
  const n = DELTA[mood].rate;
  return `${n >= 0 ? '+' : ''}${Math.round(n)}%`;
};

export const moodPitch = (mood: Mood): string => {
  const n = DELTA[mood].pitch;
  return `${n >= 0 ? '+' : ''}${Math.round(n)}Hz`;
};

/**
 * Single canonical speech text normalizer shared across Electron main, renderer WebBridge,
 * and server endpoints (eliminates Python/TS drift).
 */
export function cleanSpeechText(raw: string, maxLen = 700): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|www\.)[^)]+\)/gi, '$1')
    .replace(/https?:\/\/\S+|www\.\S+/gi, ' ')
    .replace(/\[(happy|shy|thinking|calm|neutral|teasing)\]/gi, ' ')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{200D}]/gu, ' ')
    .replace(/[*_~>#|]+/g, '')
    .replace(/\.{2,}|…/g, ', ')
    .replace(/!{2,}/g, '!')
    .replace(/\?{2,}/g, '?')
    .replace(/\bmsgs\b/gi, 'messages')
    .replace(/\bmsg\b/gi, 'message')
    .replace(/\b(?:pls|plz)\b/gi, 'please')
    .replace(/\bbtw\b/gi, 'by the way')
    .replace(/\bDr\./g, 'Doctor')
    .replace(/\bMr\./g, 'Mister')
    .replace(/\bMrs\./g, 'Misses')
    .replace(/\bvs\.?/gi, 'versus')
    .replace(/\be\.g\./gi, 'for example')
    .replace(/\bi\.e\./gi, 'that is')
    .replace(/\betc\./gi, 'et cetera')
    .replace(/\bWi-Fi\b/gi, 'WiFi')
    .replace(/\bPDF\b/g, 'P D F')
    .replace(/\bURL\b/g, 'U R L')
    .replace(/\bOTP\b/g, 'O T P')
    .replace(/\bASAP\b/g, 'A S A P')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/\s*,\s*,+/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, maxLen);
}
