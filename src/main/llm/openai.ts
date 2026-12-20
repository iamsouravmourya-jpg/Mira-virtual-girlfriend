import { randomUUID } from 'node:crypto';
import type { ChatMessage, LlmEvent, LlmProvider, ToolSpec } from './types';
import { safeJsonParse, sseData } from './sse';

interface Cfg {
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  visionModel: string;
  utilityModel: string;
}

interface Chunk {
  choices?: {
    delta?: {
      content?: string | null;
      tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[];
    };
  }[];
}

const wire = (m: ChatMessage): Record<string, unknown> =>
  m.role === 'tool'
    ? { role: 'tool', tool_call_id: m.toolCallId, content: m.content }
    : m.role === 'assistant' && m.toolCalls?.length
      ? {
          role: 'assistant',
          content: m.content || null,
          tool_calls: m.toolCalls.map((c) => ({
            id: c.id,
            type: 'function',
            function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
          })),
        }
      : { role: m.role, content: m.content };

// Returns {} only for empty/whitespace args; returns null on malformed JSON so ToolRegistry rejects it.
const tryJson = (s: string): unknown => {
  if (!s.trim()) return {};
  try {
    return JSON.parse(s) as unknown;
  } catch {
    return null;
  }
};

export class OpenAiCompatProvider implements LlmProvider {
  constructor(private readonly c: Cfg) {}

  get name(): string {
    return this.c.name;
  }

  private headers(): Record<string, string> {
    return { 'Content-Type': 'application/json', Authorization: `Bearer ${this.c.apiKey}` };
  }

  private async post(body: unknown, signal: AbortSignal): Promise<Response> {
    const res = await fetch(`${this.c.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) throw new Error(`${this.c.name} ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res;
  }

  async *stream(req: {
    messages: ChatMessage[];
    tools: ToolSpec[];
    signal: AbortSignal;
    temperature?: number;
  }): AsyncGenerator<LlmEvent> {
    const res = await this.post(
      {
        model: this.c.model,
        stream: true,
        temperature: req.temperature ?? 0.7,
        messages: req.messages.map(wire),
        ...(req.tools.length
          ? {
              tool_choice: 'auto',
              parallel_tool_calls: false,
              tools: req.tools.map((t) => ({
                type: 'function',
                function: { name: t.name, description: t.description, parameters: t.parameters },
              })),
            }
          : {}),
      },
      req.signal,
    );
    const acc = new Map<number, { id: string; name: string; args: string }>();
    for await (const data of sseData(res)) {
      if (data === '[DONE]') break;
      const parsed = safeJsonParse<Chunk>(data);
      if (!parsed) continue; // malformed/partial chunk: skip, never drop the turn
      const d = parsed.choices?.[0]?.delta;
      if (!d) continue;
      if (d.content) yield { type: 'text', delta: d.content };
      for (const tc of d.tool_calls ?? []) {
        const cur = acc.get(tc.index) ?? { id: '', name: '', args: '' };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.args += tc.function.arguments;
        acc.set(tc.index, cur);
      }
    }
    for (const [, c] of [...acc].sort((a, b) => a[0] - b[0])) {
      if (c.name) yield { type: 'tool_call', call: { id: c.id || randomUUID(), name: c.name, args: tryJson(c.args) } };
    }
    yield { type: 'done' };
  }

  private async json(model: string, messages: unknown[], signal: AbortSignal): Promise<string> {
    const res = await this.post({ model, temperature: 0, response_format: { type: 'json_object' }, messages }, signal);
    const body = (await res.json().catch(() => null)) as
      | { choices?: { message?: { content?: unknown } }[] }
      | null;
    const content = body?.choices?.[0]?.message?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? p : '')).join('');
    return '{}';
  }

  completeJson(r: { system: string; user: string; signal: AbortSignal }): Promise<string> {
    return this.json(
      this.c.utilityModel,
      [
        { role: 'system', content: r.system },
        { role: 'user', content: r.user },
      ],
      r.signal,
    );
  }

  visionJson(r: {
    prompt: string;
    imageBase64: string;
    mime: 'image/jpeg' | 'image/png';
    signal: AbortSignal;
  }): Promise<string> {
    return this.json(
      this.c.visionModel,
      [
        {
          role: 'user',
          content: [
            { type: 'text', text: r.prompt },
            { type: 'image_url', image_url: { url: `data:${r.mime};base64,${r.imageBase64}` } },
          ],
        },
      ],
      r.signal,
    );
  }
}