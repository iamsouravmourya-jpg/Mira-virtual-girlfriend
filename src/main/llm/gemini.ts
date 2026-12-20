import { randomUUID } from 'node:crypto';
import type { ChatMessage, LlmEvent, LlmProvider, ToolSpec } from './types';
import { safeJsonParse, sseData } from './sse';

interface Cfg {
  apiKey: string;
  baseUrl: string;
  model: string;
  visionModel: string;
  utilityModel: string;
  thinkingBudget?: number;
}

interface GPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { name: string; args?: unknown };
  functionResponse?: { name: string; response: unknown };
  inlineData?: { mimeType: string; data: string };
}

interface GContent {
  role: 'user' | 'model';
  parts: GPart[];
}

interface GResponse {
  candidates?: { content?: { parts?: GPart[] } }[];
  error?: { code?: number; status?: string; message?: string };
}

const DROP = new Set(['$schema', 'additionalProperties', 'default', 'examples', '$ref', 'definitions']);

/** Gemini accepts only an OpenAPI subset: strip keys it rejects. */
export function stripForGemini(n: unknown): unknown {
  if (Array.isArray(n)) return n.map(stripForGemini);
  if (n && typeof n === 'object') {
    return Object.fromEntries(
      Object.entries(n)
        .filter(([k]) => !DROP.has(k))
        .map(([k, v]) => [k, stripForGemini(v)]),
    );
  }
  return n;
}

function toGemini(messages: ChatMessage[]): { system: string; contents: GContent[] } {
  let system = '';
  const contents: GContent[] = [];
  for (const m of messages) {
    if (m.role === 'system') {
      system += (system ? '\n\n' : '') + m.content;
      continue;
    }
    if (m.role === 'user') {
      contents.push({ role: 'user', parts: [{ text: m.content }] });
      continue;
    }
    if (m.role === 'assistant') {
      const raw =
        Array.isArray(m.providerRaw) && m.providerRaw.length
          ? (m.providerRaw as GPart[]) // preserves thought signatures
          : [
              ...(m.content ? [{ text: m.content }] : []),
              ...(m.toolCalls ?? []).map((c) => ({ functionCall: { name: c.name, args: c.args ?? {} } })),
            ];
      if (raw.length) contents.push({ role: 'model', parts: raw });
      continue;
    }
    if (m.role !== 'tool') continue;
    const part: GPart = { functionResponse: { name: m.name, response: { content: m.content } } };
    const last = contents[contents.length - 1];
    if (last && last.role === 'user' && last.parts.every((p) => p.functionResponse)) last.parts.push(part);
    else contents.push({ role: 'user', parts: [part] });
  }
  return { system, contents };
}

export class GeminiProvider implements LlmProvider {
  readonly name = 'gemini';

  constructor(private readonly c: Cfg) {}

  private async post(model: string, method: string, body: unknown, signal: AbortSignal): Promise<Response> {
    const url = `${this.c.baseUrl.replace(/\/$/, '')}/v1beta/models/${model}:${method}${
      method === 'streamGenerateContent' ? '?alt=sse' : ''
    }`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.c.apiKey },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) throw new Error(`gemini ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res;
  }

  async *stream(req: {
    messages: ChatMessage[];
    tools: ToolSpec[];
    signal: AbortSignal;
    temperature?: number;
  }): AsyncGenerator<LlmEvent> {
    const { system, contents } = toGemini(req.messages);
    const res = await this.post(
      this.c.model,
      'streamGenerateContent',
      {
        systemInstruction: { parts: [{ text: system }] },
        contents,
        ...(req.tools.length
          ? {
              tools: [
                {
                  functionDeclarations: req.tools.map((t) => ({
                    name: t.name,
                    description: t.description,
                    parameters: stripForGemini(t.parameters),
                  })),
                },
              ],
            }
          : {}),
        generationConfig: {
          temperature: req.temperature ?? 0.8,
          ...(this.c.thinkingBudget !== undefined && !/^gemini-3/i.test(this.c.model)
            ? { thinkingConfig: { thinkingBudget: this.c.thinkingBudget } }
            : {}),
        },
      },
      req.signal,
    );
    const raw: GPart[] = [];
    for await (const data of sseData(res)) {
      const parsed = safeJsonParse<GResponse>(data);
      if (!parsed) continue; // malformed/partial SSE chunk: skip, never stall the turn
      if (parsed.error) {
        throw new Error(`gemini stream error ${parsed.error.status ?? ''}: ${parsed.error.message ?? 'unknown'}`);
      }
      for (const p of parsed.candidates?.[0]?.content?.parts ?? []) {
        raw.push(p);
        if (p.functionCall) {
          yield { type: 'tool_call', call: { id: randomUUID(), name: p.functionCall.name, args: p.functionCall.args ?? {} } };
        } else if (p.text && !p.thought) {
          yield { type: 'text', delta: p.text };
        }
      }
    }
    yield { type: 'done', providerRaw: raw };
  }

  private async json(model: string, system: string | null, parts: GPart[], signal: AbortSignal): Promise<string> {
    const res = await this.post(
      model,
      'generateContent',
      {
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        contents: [{ role: 'user', parts }],
        generationConfig: { temperature: 0, responseMimeType: 'application/json' },
      },
      signal,
    );
    const body = (await res.json().catch(() => null)) as GResponse | null;
    if (body?.error) throw new Error(`gemini error ${body.error.status ?? ''}: ${body.error.message ?? 'unknown'}`);
    return (
      body?.candidates?.[0]?.content?.parts
        ?.filter((p) => !p.thought)
        .map((p) => p.text ?? '')
        .join('') || '{}'
    );
  }

  completeJson(r: { system: string; user: string; signal: AbortSignal }): Promise<string> {
    return this.json(this.c.utilityModel, r.system, [{ text: r.user }], r.signal);
  }

  visionJson(r: {
    prompt: string;
    imageBase64: string;
    mime: 'image/jpeg' | 'image/png';
    signal: AbortSignal;
  }): Promise<string> {
    return this.json(
      this.c.visionModel,
      null,
      [{ text: r.prompt }, { inlineData: { mimeType: r.mime, data: r.imageBase64 } }],
      r.signal,
    );
  }
}