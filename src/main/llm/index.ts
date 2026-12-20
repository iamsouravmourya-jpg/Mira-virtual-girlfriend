import type { AppConfig } from '../config';
import type { LlmEvent, LlmProvider } from './types';
import { GeminiProvider } from './gemini';
import { OpenAiCompatProvider } from './openai';

class FallbackLlmProvider implements LlmProvider {
  readonly name: string;
  constructor(
    private readonly primary: LlmProvider,
    private readonly secondary: LlmProvider,
  ) {
    this.name = `${primary.name}+${secondary.name}`;
  }

  async *stream(req: Parameters<LlmProvider['stream']>[0]): AsyncGenerator<LlmEvent> {
    let emitted = false;
    try {
      for await (const ev of this.primary.stream(req)) {
        emitted = true;
        yield ev;
      }
      return;
    } catch (err) {
      if (emitted || req.signal.aborted) throw err;
      console.warn(`[mira] ${this.primary.name} failed, falling back to ${this.secondary.name}:`, err);
    }
    yield* this.secondary.stream(req);
  }

  async completeJson(req: Parameters<LlmProvider['completeJson']>[0]): Promise<string> {
    try {
      return await this.primary.completeJson(req);
    } catch (err) {
      if (req.signal.aborted) throw err;
      console.warn(`[mira] ${this.primary.name} completeJson failed, falling back to ${this.secondary.name}:`, err);
      return this.secondary.completeJson(req);
    }
  }

  async visionJson(req: Parameters<LlmProvider['visionJson']>[0]): Promise<string> {
    try {
      return await this.primary.visionJson(req);
    } catch (err) {
      if (req.signal.aborted) throw err;
      console.warn(`[mira] ${this.primary.name} visionJson failed, falling back to ${this.secondary.name}:`, err);
      return this.secondary.visionJson(req);
    }
  }
}

function buildGemini(c: AppConfig): LlmProvider {
  const model = c.LLM_MODEL ?? 'gemini-2.5-flash';
  return new GeminiProvider({
    apiKey: c.GEMINI_API_KEY!,
    model,
    visionModel: c.VISION_MODEL ?? model,
    utilityModel: c.UTILITY_MODEL ?? model,
    thinkingBudget: 0,
  });
}

function buildGroq(c: AppConfig): LlmProvider {
  return new OpenAiCompatProvider({
    name: 'groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKey: c.GROQ_API_KEY!,
    model: c.LLM_MODEL ?? 'llama-3.3-70b-versatile',
    visionModel: c.VISION_MODEL ?? 'meta-llama/llama-4-scout-17b-16e-instruct',
    utilityModel: c.UTILITY_MODEL ?? 'llama-3.1-8b-instant',
  });
}

export function createLlm(c: AppConfig): LlmProvider {
  if (c.LLM_PROVIDER === 'gemini') {
    if (!c.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY missing in environment');
    const primary = buildGemini(c);
    return c.GROQ_API_KEY ? new FallbackLlmProvider(primary, buildGroq(c)) : primary;
  }
  if (c.LLM_PROVIDER === 'groq') {
    if (!c.GROQ_API_KEY) throw new Error('GROQ_API_KEY missing in environment');
    const primary = buildGroq(c);
    return c.GEMINI_API_KEY ? new FallbackLlmProvider(primary, buildGemini(c)) : primary;
  }
  const apiKey = c.LLM_API_KEY;
  const baseUrl = c.LLM_BASE_URL;
  if (!apiKey || !baseUrl) throw new Error('LLM_API_KEY / LLM_BASE_URL missing in environment');
  return new OpenAiCompatProvider({
    name: c.LLM_PROVIDER,
    baseUrl,
    apiKey,
    model: c.LLM_MODEL ?? 'llama-3.3-70b-versatile',
    visionModel: c.VISION_MODEL ?? 'meta-llama/llama-4-scout-17b-16e-instruct',
    utilityModel: c.UTILITY_MODEL ?? 'llama-3.1-8b-instant',
  });
}

export function tryCreateLlm(c: AppConfig): LlmProvider | null {
  try {
    return createLlm(c);
  } catch {
    if (c.GEMINI_API_KEY) return buildGemini(c);
    if (c.GROQ_API_KEY) return buildGroq(c);
    return null;
  }
}