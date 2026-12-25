import type { AppConfig } from '../config';
import type { LlmHealthProvider } from '../self/awareness';
import type { LlmEvent, LlmProvider } from './types';
import { GeminiProvider } from './gemini';
import { OpenAiCompatProvider } from './openai';
import { LocalLlmProvider } from './local';

const FIRST_TOKEN_TIMEOUT_MS = 8_500;
const HARD_TIMEOUT_MS = 60_000;
const NOOP_LIFETIME_MS = 10_000;
const RATE_LIMIT_COOLDOWN_MS = 60_000;
const ERROR_COOLDOWN_MS = 15_000;

const SECRET_PATTERNS: RegExp[] = [
  /gsk_[A-Za-z0-9]{16,}/g,
  /AIza[A-Za-z0-9_-]{10,}/g,
  /AQ\.[A-Za-z0-9._-]{16,}/g,
  /sk-[A-Za-z0-9_-]{16,}/g,
  /Bearer\s+[A-Za-z0-9._-]{12,}/gi,
];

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

class ChainLlmProvider implements LlmProvider, LlmHealthProvider {
  readonly name: string;
  private readonly cooldownUntil = new Map<string, number>();
  private rrCursor = 0;

  constructor(private readonly candidates: LlmProvider[], private readonly log: (m: string) => void) {
    this.name = candidates.map((c) => c.name).join('+');
  }

  getHealthSnapshot(): {
    activePrimary: string;
    providers: Record<string, { healthy: boolean; cooldownRemainingSec: number }>;
  } {
    const now = Date.now();
    const providers: Record<string, { healthy: boolean; cooldownRemainingSec: number }> = {};
    let activePrimary = 'local';
    for (const c of this.candidates) {
      const until = this.cooldownUntil.get(c.name) ?? 0;
      const rem = until > now ? Math.ceil((until - now) / 1000) : 0;
      providers[c.name] = { healthy: rem === 0, cooldownRemainingSec: rem };
      if (activePrimary === 'local' && c.name !== 'local' && rem === 0) {
        activePrimary = c.name;
      }
    }
    return { activePrimary, providers };
  }

  private remoteCandidates(): LlmProvider[] {
    return this.candidates.filter((c) => c.name !== 'local');
  }

  private isRateLimitError(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err);
    return /\b429\b|rate[_\s-]?limit|resource[_\s-]?exhausted|quota/i.test(msg);
  }

  private markCooldown(provider: string, err: unknown): void {
    const ms = this.isRateLimitError(err) ? RATE_LIMIT_COOLDOWN_MS : ERROR_COOLDOWN_MS;
    this.cooldownUntil.set(provider, Date.now() + ms);
  }

  private clearCooldown(provider: string): void {
    if (this.cooldownUntil.has(provider)) this.cooldownUntil.delete(provider);
  }

  private orderForTurn(preferVision: boolean): LlmProvider[] {
    const remotes = this.remoteCandidates();
    if (remotes.length === 0) return [];
    const now = Date.now();
    let ordered: LlmProvider[];
    if (preferVision) {
      const gemini = remotes.filter((c) => c.name === 'gemini');
      ordered = gemini.length > 0 ? gemini : [...remotes];
    } else {
      const start = this.rrCursor % remotes.length;
      this.rrCursor = (this.rrCursor + 1) % remotes.length;
      ordered = [...remotes.slice(start), ...remotes.slice(0, start)];
    }
    const healthy = ordered.filter((p) => (this.cooldownUntil.get(p.name) ?? 0) <= now);
    const cooling = ordered.filter((p) => (this.cooldownUntil.get(p.name) ?? 0) > now);
    return [...healthy, ...cooling];
  }

  private warn(provider: string, err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    this.log(`${provider} failed (${redactSecrets(msg)})`);
  }

  async *stream(req: Parameters<LlmProvider['stream']>[0]): AsyncGenerator<LlmEvent> {
    const ordered = this.orderForTurn(false);
    for (const p of ordered) {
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
            this.clearCooldown(p.name);
            if (firstToken) {
              clearTimeout(firstToken);
              firstToken = null;
            }
            armNoop();
          }
          if (req.signal.aborted) return;
          if (ctrl.signal.aborted && emitted) return;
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
        this.markCooldown(p.name, err);
        this.warn(p.name, err);
      } finally {
        if (hardStop) {
          clearTimeout(hardStop);
          hardStop = null;
        }
        req.signal.removeEventListener('abort', onOuterAbort);
        ctrl.abort();
      }
    }
    const local = this.candidates[this.candidates.length - 1]!;
    for await (const ev of local.stream(req)) yield ev;
  }

  async completeJson(req: Parameters<LlmProvider['completeJson']>[0]): Promise<string> {
    for (const p of this.orderForTurn(false)) {
      if (req.signal.aborted) break;
      try {
        const out = await p.completeJson(req);
        if (out.trim()) {
          this.clearCooldown(p.name);
          return out;
        }
        this.warn(p.name, new Error('completeJson returned empty body'));
      } catch (err) {
        if (req.signal.aborted) return '{"facts":[],"episode":null}';
        this.markCooldown(p.name, err);
        this.warn(p.name, err);
      }
    }
    return '{"facts":[],"episode":null}';
  }

  async visionJson(req: Parameters<LlmProvider['visionJson']>[0]): Promise<string> {
    for (const p of this.orderForTurn(true)) {
      if (req.signal.aborted) break;
      try {
        const out = await p.visionJson(req);
        if (out.trim()) {
          this.clearCooldown(p.name);
          return out;
        }
        this.warn(p.name, new Error('visionJson returned empty body'));
      } catch (err) {
        if (req.signal.aborted) return '{"summary":"Vision request cancelled.","elements":[]}';
        this.markCooldown(p.name, err);
        this.warn(p.name, err);
      }
    }
    return '{"summary":"Screen vision requires GEMINI_API_KEY in .env (Groq text models cannot inspect images).","elements":[]}';
  }
}

function buildGemini(c: AppConfig): LlmProvider {
  const model = c.GEMINI_MODEL ?? c.LLM_MODEL ?? 'gemini-3.1-flash-lite';
  return new GeminiProvider({
    apiKey: c.GEMINI_API_KEY ?? '',
    baseUrl: c.GEMINI_BASE_URL ?? 'https://generativelanguage.googleapis.com',
    model,
    visionModel: c.VISION_MODEL ?? 'gemini-3.5-flash-lite',
    utilityModel: c.UTILITY_MODEL ?? 'gemini-3.1-flash-lite',
  });
}

function buildGroq(c: AppConfig): LlmProvider {
  return new OpenAiCompatProvider({
    name: 'groq',
    baseUrl: c.GROQ_BASE_URL ?? 'https://api.groq.com/openai/v1',
    apiKey: c.GROQ_API_KEY ?? '',
    model: c.GROQ_MODEL ?? c.LLM_MODEL ?? 'openai/gpt-oss-120b',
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
  provider: LlmProvider & LlmHealthProvider;
  label: string;
  chain: string[];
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
  const hasGemini = remote.some((p) => p.name === 'gemini');
  const hasGroq = remote.some((p) => p.name === 'groq');
  const label = hasGemini && hasGroq ? 'Groq + Gemini' : providerLabel(order[0]!.name);
  return { provider: new ChainLlmProvider(order, log), label, chain: order.map((p) => p.name) };
}

const defaultLog = (m: string): void => console.warn(`[ammu] ${m}`);

export function createLlm(c: AppConfig, log: (m: string) => void = defaultLog): LlmStack {
  return buildStack(c, log);
}

export function tryCreateLlm(c: AppConfig, log: (m: string) => void = defaultLog): LlmProvider {
  return buildStack(c, log).provider;
}
