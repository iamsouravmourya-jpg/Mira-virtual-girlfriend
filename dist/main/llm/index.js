"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.createLlm = createLlm;
const gemini_1 = require("./gemini");
const openai_1 = require("./openai");
class FallbackLlmProvider {
    primary;
    secondary;
    name;
    constructor(primary, secondary) {
        this.primary = primary;
        this.secondary = secondary;
        this.name = `${primary.name}+${secondary.name}`;
    }
    async *stream(req) {
        let emitted = false;
        try {
            for await (const ev of this.primary.stream(req)) {
                emitted = true;
                yield ev;
            }
            return;
        }
        catch (err) {
            if (emitted || req.signal.aborted)
                throw err;
            console.warn(`[mira] ${this.primary.name} failed, falling back to ${this.secondary.name}:`, err);
        }
        yield* this.secondary.stream(req);
    }
    async completeJson(req) {
        try {
            return await this.primary.completeJson(req);
        }
        catch (err) {
            if (req.signal.aborted)
                throw err;
            console.warn(`[mira] ${this.primary.name} completeJson failed, falling back to ${this.secondary.name}:`, err);
            return this.secondary.completeJson(req);
        }
    }
    async visionJson(req) {
        try {
            return await this.primary.visionJson(req);
        }
        catch (err) {
            if (req.signal.aborted)
                throw err;
            console.warn(`[mira] ${this.primary.name} visionJson failed, falling back to ${this.secondary.name}:`, err);
            return this.secondary.visionJson(req);
        }
    }
}
function buildGemini(c) {
    const model = c.LLM_MODEL ?? 'gemini-3.5-flash-lite';
    return new gemini_1.GeminiProvider({
        apiKey: c.GEMINI_API_KEY,
        model,
        visionModel: c.VISION_MODEL ?? model,
        utilityModel: c.UTILITY_MODEL ?? model,
        thinkingBudget: 0,
    });
}
function buildGroq(c) {
    return new openai_1.OpenAiCompatProvider({
        name: 'groq',
        baseUrl: 'https://api.groq.com/openai/v1',
        apiKey: c.GROQ_API_KEY,
        model: c.LLM_MODEL ?? 'openai/gpt-oss-120b',
        visionModel: c.VISION_MODEL ?? 'openai/gpt-oss-120b',
        utilityModel: c.UTILITY_MODEL ?? 'openai/gpt-oss-20b',
    });
}
function createLlm(c) {
    if (c.LLM_PROVIDER === 'gemini') {
        if (!c.GEMINI_API_KEY)
            throw new Error('GEMINI_API_KEY missing in .env');
        const primary = buildGemini(c);
        return c.GROQ_API_KEY ? new FallbackLlmProvider(primary, buildGroq(c)) : primary;
    }
    if (c.LLM_PROVIDER === 'groq') {
        if (!c.GROQ_API_KEY)
            throw new Error('GROQ_API_KEY missing in .env');
        const primary = buildGroq(c);
        return c.GEMINI_API_KEY ? new FallbackLlmProvider(primary, buildGemini(c)) : primary;
    }
    const apiKey = c.LLM_API_KEY;
    const baseUrl = c.LLM_BASE_URL;
    if (!apiKey || !baseUrl)
        throw new Error('LLM_API_KEY / LLM_BASE_URL missing in .env');
    return new openai_1.OpenAiCompatProvider({
        name: c.LLM_PROVIDER,
        baseUrl,
        apiKey,
        model: c.LLM_MODEL ?? 'llama-3.3-70b-versatile',
        visionModel: c.VISION_MODEL ?? 'meta-llama/llama-4-scout-17b-16e-instruct',
        utilityModel: c.UTILITY_MODEL ?? 'llama-3.1-8b-instant',
    });
}
