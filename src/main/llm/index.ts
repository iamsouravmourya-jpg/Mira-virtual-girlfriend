import type { AppConfig } from '../config';
import type { LlmEvent, LlmProvider } from './types';
import { GeminiProvider } from './gemini';
import { OpenAiCompatProvider } from './openai';
import { LocalLlmProvider } from './local';

const FIRST_TOKEN_TIMEOUT_MS = 20_000; // no content at all -> try the next provider
const HARD_TIMEOUT_MS = 90_000; // absolute cap per provider attempt
const NOOP_LIFETIME_MS = 12_000; // stream produced nothing for this long mid-turn -> give up on it

const SECRET_PATTERNS: RegExp[] = [
  /gsk_[A-Za-z0-9]{16,}/g,
  /AIza[A-Za-z0-9_-]{10,}/g,
  /sk-[A-Za-z0-9_-]{16,}/g,
  /Bearer\s+[A-Za-z0-9._-]{12,}/gi,
];

/** Defense in depth: provider error bodies must never echo a credential into logs. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[redacted]');
  return out.slice(0, 400);
}

export function providerLabel(name: string): string {

  const n = name.toLowerCase();
  if (n.includes('gemini')) return 'Gemini';
  if (n.includes('groq')) return 'Groq';
  if (n.includes('local')) return 'Local';
  if (n.includes('openai-compat') || n.includes('compat')) return 'OpenAI-compat';
  return name;
}

/**
 * Ordered provider chain with per-attempt timeouts.
 * Falls through to the next provider on network error, HTTP 401/404/429/5xx, missing model,
 * timeout (no first token / stalled stream), or an empty stream. Once a provider has emitted
 * content we never re-run the turn on another provider, so speech is never duplicated.
 */
class ChainLlmProvider implements LlmProvider {
  readonly name: string;

  constructor(private readonly candidates: LlmProvider[], private readonly log: (m: string) => void) {
    this.name = candidates.map((c) => c.name).join('+');
  }

  private warn(provider: string, err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    this.log(`${provider} failed (${redactSecrets(msg)})`);
  }

  async *stream(req: Parameters<LlmProvider['stream']>[0]): AsyncGenerator<LlmEvent> {
    for (const p of this.candidates) {
      if (req.signal.aborted) return;
      let emitted = false;
      const ctrl = new AbortController();
      const onOuterAbort = (): void => ctrl.abort();
      req.signal.addEventListener('abort', onOuterAbort, { once: true });
      let firstToken: NodeJS.Timeout | null = setTimeout(() => ctrl.abort(), FIRST_TOKEN_TIMEOUT_MS);
      let hardStop: NodeJS.Timeout | null = setTimeout(() => ctrl.abort(), HARD_TIMEOUT_MS);
      let noopWatch: NodeJS.Timeout | null = null;
      const armNoop = (): void => {
        if (noopWatch) clearTimeout(noopWatch);
        noopWatch = setTimeout(() => ctrl.abort(), NOOP_LIFETIME_MS);
      };
      try {
        for await (const ev of p.stream({ ...req, signal: ctrl.signal })) {
          if (ev.type === 'text' || ev.type === 'tool_call') {
            emitted = true;
            if (firstToken) {
              clearTimeout(firstToken);
              firstToken = null;
            }
            armNoop();
          }
          if (req.signal.aborted) return;
          if (ctrl.signal.aborted && emitted) return; // partial reply: stop cleanly, never restart the turn
          yield ev;
        }
        if (firstToken) {
          clearTimeout(firstToken);
          firstToken = null;
        }
        if (noopWatch) clearTimeout(noopWatch);
        if (!emitted) throw new Error('empty stream');
        return;
      } catch (err) {
        if (firstToken) clearTimeout(firstToken);
        if (noopWatch) clearTimeout(noopWatch);
        if (req.signal.aborted || emitted) return;
        this.warn(p.name, err);
      } finally {
        if (hardStop) {
          clearTimeout(hardStop);
          hardStop = null;
        }
        req.signal.removeEventListener('abort', onOuterAbort);
        ctrl.abort(); // ensure any lingering fetch body is released
      }
    }
    // Terminal candidate is always the local provider: canned Hinglish reply.
    const local = this.candidates[this.candidates.length - 1]!;
    for await (const ev of local.stream(req)) yield ev;
  }

  async completeJson(req: Parameters<LlmProvider['completeJson']>[0]): Promise<string> {
    for (const p of this.candidates) {
      if (req.signal.aborted) break;
      try {
        const out = await p.completeJson(req);
        if (out.trim()) return out;
        this.warn(p.name, new Error('completeJson returned empty body'));
      } catch (err) {
        if (req.signal.aborted) return '{"facts":[],"episode":null}';
        this.warn(p.name, err);
      }
    }
    return '{"facts":[],"episode":null}';
  }

  async visionJson(req: Parameters<LlmProvider['visionJson']>[0]): Promise<string> {
    for (const p of this.candidates) {
      if (req.signal.aborted) break;
      try {
        const out = await p.visionJson(req);
        if (out.trim()) return out;
        this.warn(p.name, new Error('visionJson returned empty body'));
      } catch (err) {
        if (req.signal.aborted) return '{"summary":"Vision unavailable.","elements":[]}';
        this.warn(p.name, err);
      }
    }
    return '{"summary":"Vision unavailable.","elements":[]}';
  }
}

function buildGemini(c: AppConfig): LlmProvider {
  const model = c.GEMINI_MODEL ?? c.LLM_MODEL ?? 'gemini-3.5-flash';
  return new GeminiProvider({
    apiKey: c.GEMINI_API_KEY ?? '',
    baseUrl: c.GEMINI_BASE_URL ?? 'https://generativelanguage.googleapis.com',
    model,
    visionModel: c.VISION_MODEL ?? model,
    utilityModel: c.UTILITY_MODEL ?? 'gemini-3.5-flash-lite',
    thinkingBudget: 0,
  });
}

function buildGroq(c: AppConfig): LlmProvider {
  return new OpenAiCompatProvider({
    name: 'groq',
    baseUrl: c.GROQ_BASE_URL ?? 'https://api.groq.com/openai/v1',
    apiKey: c.GROQ_API_KEY ?? '',
    model: c.GROQ_MODEL ?? c.LLM_MODEL ?? 'openai/gpt-oss-120b',
    // Groq's current catalog has no vision-capable text model; vision calls fail here and
    // the chain transparently retries on Gemini (which accepts inline image parts).
    visionModel: c.VISION_MODEL ?? 'openai/gpt-oss-120b',
    utilityModel: c.UTILITY_MODEL ?? 'openai/gpt-oss-20b',
  });
}

function buildCompat(c: AppConfig): LlmProvider | null {
  if (!c.LLM_API_KEY || !c.LLM_BASE_URL) return null;
  return new OpenAiCompatProvider({
    name: c.LLM_PROVIDER,
    baseUrl: c.LLM_BASE_URL,
    apiKey: c.LLM_API_KEY,
    model: c.LLM_MODEL ?? 'openai/gpt-oss-120b',
    visionModel: c.VISION_MODEL ?? 'openai/gpt-oss-120b',
    utilityModel: c.UTILITY_MODEL ?? 'openai/gpt-oss-20b',
  });
}

export interface LlmStack {
  provider: LlmProvider;
  label: string; // primary provider shown in the UI badge (Groq / Gemini / Local / ...)
  chain: string[]; // ordered fallback chain, also used for startup logging
}

function buildStack(c: AppConfig, log: (m: string) => void): LlmStack {
  const local = new LocalLlmProvider();
  const order: LlmProvider[] = [];
  if (c.LLM_PROVIDER === 'gemini') {
    if (c.GEMINI_API_KEY) order.push(buildGemini(c));
    if (c.GROQ_API_KEY) order.push(buildGroq(c));
  } else if (c.LLM_PROVIDER === 'groq') {
    if (c.GROQ_API_KEY) order.push(buildGroq(c));
    if (c.GEMINI_API_KEY) order.push(buildGemini(c));
  } else {
    const compat = buildCompat(c);
    if (compat) order.push(compat);
    if (c.GROQ_API_KEY) order.push(buildGroq(c));
    if (c.GEMINI_API_KEY) order.push(buildGemini(c));
  }
  order.push(local);
  const remote = order.filter((p) => p.name !== 'local');
  if (remote.length === 0) log('no LLM API keys found; using local Hinglish replies');
  return { provider: new ChainLlmProvider(order, log), label: providerLabel(order[0]!.name), chain: order.map((p) => p.name) };
}

const defaultLog = (m: string): void => console.warn(`[mira] ${m}`);

export function createLlm(c: AppConfig, log: (m: string) => void = defaultLog): LlmStack {
  return buildStack(c, log);
}

/** Kept for server.ts compatibility: returns the chain provider itself. */
export function tryCreateLlm(c: AppConfig, log: (m: string) => void = defaultLog): LlmProvider {
  return buildStack(c, log).provider;
}
