"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.OpenAiCompatProvider = void 0;
const node_crypto_1 = require("node:crypto");
const sse_1 = require("./sse");
const wire = (m) => m.role === 'tool'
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
const tryJson = (s) => {
    if (!s.trim())
        return {};
    try {
        return JSON.parse(s);
    }
    catch {
        return null;
    }
};
class OpenAiCompatProvider {
    c;
    constructor(c) {
        this.c = c;
    }
    get name() {
        return this.c.name;
    }
    headers() {
        return { 'Content-Type': 'application/json', Authorization: `Bearer ${this.c.apiKey}` };
    }
    async post(body, signal) {
        const res = await fetch(`${this.c.baseUrl}/chat/completions`, {
            method: 'POST',
            headers: this.headers(),
            body: JSON.stringify(body),
            signal,
        });
        if (!res.ok)
            throw new Error(`${this.c.name} ${res.status}: ${(await res.text()).slice(0, 300)}`);
        return res;
    }
    async *stream(req) {
        const res = await this.post({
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
        }, req.signal);
        const acc = new Map();
        for await (const data of (0, sse_1.sseData)(res)) {
            if (data === '[DONE]')
                break;
            const d = JSON.parse(data).choices?.[0]?.delta;
            if (!d)
                continue;
            if (d.content)
                yield { type: 'text', delta: d.content };
            for (const tc of d.tool_calls ?? []) {
                const cur = acc.get(tc.index) ?? { id: '', name: '', args: '' };
                if (tc.id)
                    cur.id = tc.id;
                if (tc.function?.name)
                    cur.name += tc.function.name;
                if (tc.function?.arguments)
                    cur.args += tc.function.arguments;
                acc.set(tc.index, cur);
            }
        }
        for (const [, c] of [...acc].sort((a, b) => a[0] - b[0])) {
            yield { type: 'tool_call', call: { id: c.id || (0, node_crypto_1.randomUUID)(), name: c.name, args: tryJson(c.args) } };
        }
        yield { type: 'done' };
    }
    async json(model, messages, signal) {
        const res = await this.post({ model, temperature: 0, response_format: { type: 'json_object' }, messages }, signal);
        return (await res.json()).choices[0]?.message.content ?? '{}';
    }
    completeJson(r) {
        return this.json(this.c.utilityModel, [
            { role: 'system', content: r.system },
            { role: 'user', content: r.user },
        ], r.signal);
    }
    visionJson(r) {
        return this.json(this.c.visionModel, [
            {
                role: 'user',
                content: [
                    { type: 'text', text: r.prompt },
                    { type: 'image_url', image_url: { url: `data:${r.mime};base64,${r.imageBase64}` } },
                ],
            },
        ], r.signal);
    }
}
exports.OpenAiCompatProvider = OpenAiCompatProvider;
