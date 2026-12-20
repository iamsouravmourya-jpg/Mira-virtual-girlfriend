"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.loadConfig = void 0;
require("dotenv/config");
const zod_1 = require("zod");
const Env = zod_1.z.object({
    LLM_PROVIDER: zod_1.z.enum(['gemini', 'groq', 'openai-compat']).default('gemini'),
    GEMINI_API_KEY: zod_1.z.string().optional(),
    GROQ_API_KEY: zod_1.z.string().optional(),
    LLM_API_KEY: zod_1.z.string().optional(),
    LLM_BASE_URL: zod_1.z.string().url().optional(),
    LLM_MODEL: zod_1.z.string().optional(),
    VISION_MODEL: zod_1.z.string().optional(),
    UTILITY_MODEL: zod_1.z.string().optional(),
    STT_PROVIDER: zod_1.z.enum(['groq', 'local']).default('groq'),
    STT_LOCAL_URL: zod_1.z.string().url().default('http://127.0.0.1:8000/v1'),
    STT_LOCAL_MODEL: zod_1.z.string().default('Systran/faster-whisper-small'),
    TTS_VOICE: zod_1.z.string().default('hi-IN-SwaraNeural'),
    TTS_VOICE_HI: zod_1.z.string().default('hi-IN-SwaraNeural'),
    TTS_RATE_PCT: zod_1.z.coerce.number().default(6),
    TTS_PITCH_HZ: zod_1.z.coerce.number().default(2),
    BROWSER_CHANNEL: zod_1.z.enum(['msedge', 'chrome']).default('msedge'),
    MEMORY_TOP_K: zod_1.z.coerce.number().int().min(1).max(12).default(6),
});
const loadConfig = () => Env.parse(process.env);
exports.loadConfig = loadConfig;
