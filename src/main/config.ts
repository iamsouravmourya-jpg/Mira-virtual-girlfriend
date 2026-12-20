import 'dotenv/config';
import { z } from 'zod';

const optStr = z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.string().optional());
const optUrl = z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.string().url().optional());
const optEnum = <T extends readonly [string, ...string[]]>(vals: T, def: T[number]) =>
  z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? undefined : v), z.enum(vals).default(def));

const Env = z.object({
  LLM_PROVIDER: optEnum(['gemini', 'groq', 'openai-compat'] as const, 'gemini'),
  GEMINI_API_KEY: optStr,
  GROQ_API_KEY: optStr,
  LLM_API_KEY: optStr,
  LLM_BASE_URL: optUrl,
  LLM_MODEL: optStr,
  VISION_MODEL: optStr,
  UTILITY_MODEL: optStr,
  STT_PROVIDER: optEnum(['groq', 'local'] as const, 'groq'),
  STT_LOCAL_URL: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().url().default('http://127.0.0.1:8000/v1'),
  ),
  STT_LOCAL_MODEL: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().default('Systran/faster-whisper-small'),
  ),
  TTS_VOICE: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().default('hi-IN-SwaraNeural'),
  ),
  TTS_VOICE_HI: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().default('hi-IN-SwaraNeural'),
  ),
  TTS_RATE_PCT: z.preprocess((v) => (v === '' || v === undefined ? undefined : v), z.coerce.number().default(-4)),
  TTS_PITCH_HZ: z.preprocess((v) => (v === '' || v === undefined ? undefined : v), z.coerce.number().default(3)),
  BROWSER_CHANNEL: optEnum(['msedge', 'chrome'] as const, 'msedge'),
  MEMORY_TOP_K: z.preprocess(
    (v) => (v === '' || v === undefined ? undefined : v),
    z.coerce.number().int().min(1).max(12).default(6),
  ),
});

export type AppConfig = z.infer<typeof Env>;
export const loadConfig = (): AppConfig => Env.parse(process.env);