import { existsSync } from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';

/**
 * Loads .env reliably no matter the working directory (repo root, dist/, Electron launcher).
 * Bundled outputs live under dist/main and dist/, so the repo root is two levels up from __dirname.
 */
function loadDotEnv(): string {
  const fromBundle = path.resolve(__dirname, '..', '..');
  const candidates = [
    process.env.MIRA_ENV_FILE,
    path.join(fromBundle, '.env'),
    path.join(process.cwd(), '.env'),
  ].filter((p): p is string => typeof p === 'string' && p.length > 0);
  for (const file of candidates) {
    if (existsSync(file)) {
      dotenv.config({ path: file, override: false });
      return path.dirname(path.resolve(file));
    }
  }
  dotenv.config(); // last resort: standard cwd lookup
  return process.cwd();
}

export const REPO_ROOT = loadDotEnv();

const stripEnv = (v: unknown): string | undefined => {
  if (typeof v !== 'string') return undefined;
  // Strip inline comments like "groq   # groq | gemini" while keeping # inside URLs (no leading space).
  const noComment = v.replace(/\s+#.*$/, '').replace(/^#.*$/, '').trim();
  return noComment === '' ? undefined : noComment;
};

const optStr = z.preprocess(stripEnv, z.string().optional().catch(undefined));
const optUrl = z.preprocess(stripEnv, z.string().url().optional().catch(undefined));
const optEnum = <T extends readonly [string, ...string[]]>(vals: T, def: T[number]) =>
  z.preprocess(
    (v) => stripEnv(v)?.toLowerCase(),
    z.enum(vals).catch(def).default(def),
  );
const optNum = (def: number) =>
  z.preprocess(stripEnv, z.coerce.number().finite().catch(def).default(def));

const Env = z.object({
  // Primary chat provider. Both keys can coexist in .env; the secondary is an automatic fallback.
  LLM_PROVIDER: optEnum(['groq', 'gemini', 'openai-compat'] as const, 'groq'),
  GEMINI_API_KEY: optStr,
  GROQ_API_KEY: optStr,
  // Optional OpenAI-compatible custom endpoint (LLM_PROVIDER=openai-compat).
  LLM_API_KEY: optStr,
  LLM_BASE_URL: optUrl,
  LLM_MODEL: optStr,
  // Provider-specific overrides (safe active-model defaults are baked in if unset).
  GROQ_BASE_URL: optUrl,
  GROQ_MODEL: optStr,
  GEMINI_BASE_URL: optUrl,
  GEMINI_MODEL: optStr,
  VISION_MODEL: optStr,
  UTILITY_MODEL: optStr,
  // Optional direct sidecar URL for the Electron main process (defaults to 127.0.0.1:8765).
  TTS_ENDPOINT: optUrl,
  STT_PROVIDER: optEnum(['groq', 'local'] as const, 'groq'),
  STT_LOCAL_URL: z.preprocess(
    stripEnv,
    z.string().url().catch('http://127.0.0.1:8000/v1').default('http://127.0.0.1:8000/v1'),
  ),
  STT_LOCAL_MODEL: z.preprocess(
    stripEnv,
    z.string().catch('Systran/faster-whisper-small').default('Systran/faster-whisper-small'),
  ),
  TTS_VOICE: z.preprocess(
    stripEnv,
    z.string().catch('hi-IN-SwaraNeural').default('hi-IN-SwaraNeural'),
  ),
  TTS_VOICE_HI: z.preprocess(
    stripEnv,
    z.string().catch('hi-IN-SwaraNeural').default('hi-IN-SwaraNeural'),
  ),
  TTS_RATE_PCT: optNum(-4),
  TTS_PITCH_HZ: optNum(3),
  // Optional headless WWW search engine adapters (DuckDuckGo zero-key fallback always active)
  TAVILY_API_KEY: optStr,
  BRAVE_SEARCH_API_KEY: optStr,
  GOOGLE_CSE_API_KEY: optStr,
  GOOGLE_CSE_CX: optStr,
  SEARXNG_URL: optUrl,
  BROWSER_CHANNEL: optEnum(['msedge', 'chrome'] as const, 'msedge'),
  MEMORY_TOP_K: z.preprocess(
    stripEnv,
    z.coerce.number().int().min(1).max(12).catch(6).default(6),
  ),
});

export type AppConfig = z.infer<typeof Env>;
export const loadConfig = (): AppConfig => Env.parse(process.env);
