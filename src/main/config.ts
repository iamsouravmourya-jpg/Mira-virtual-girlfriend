import 'dotenv/config';
import { z } from 'zod';

const Env = z.object({
  LLM_PROVIDER: z.enum(['gemini', 'groq', 'openai-compat']).default('gemini'),
  GEMINI_API_KEY: z.string().optional(),
  GROQ_API_KEY: z.string().optional(),
  LLM_API_KEY: z.string().optional(),
  LLM_BASE_URL: z.string().url().optional(),
  LLM_MODEL: z.string().optional(),
  VISION_MODEL: z.string().optional(),
  UTILITY_MODEL: z.string().optional(),
  STT_PROVIDER: z.enum(['groq', 'local']).default('groq'),
  STT_LOCAL_URL: z.string().url().default('http://127.0.0.1:8000/v1'),
  STT_LOCAL_MODEL: z.string().default('Systran/faster-whisper-small'),
  TTS_VOICE: z.string().default('hi-IN-SwaraNeural'),
  TTS_VOICE_HI: z.string().default('hi-IN-SwaraNeural'),
  TTS_RATE_PCT: z.coerce.number().default(6),
  TTS_PITCH_HZ: z.coerce.number().default(2),
  BROWSER_CHANNEL: z.enum(['msedge', 'chrome']).default('msedge'),
  MEMORY_TOP_K: z.coerce.number().int().min(1).max(12).default(6),
});

export type AppConfig = z.infer<typeof Env>;
export const loadConfig = (): AppConfig => Env.parse(process.env);