"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.GeminiProvider = void 0;
exports.stripForGemini = stripForGemini;
const node_crypto_1 = require("node:crypto");
const sse_1 = require("./sse");
const DROP = new Set(['$schema', 'additionalProperties', 'default', 'examples', '$ref', 'definitions']);
/** Gemini accepts only an OpenAPI subset: strip keys it rejects. */
function stripForGemini(n) {
    if (Array.isArray(n))
        return n.map(stripForGemini);
    if (n && typeof n === 'object') {
        return Object.fromEntries(Object.entries(n)
            .filter(([k]) => !DROP.has(k))
            .map(([k, v]) => [k, stripForGemini(v)]));
    }
    return n;
}
function toGemini(messages) {
    let system = '';
    const contents = [];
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
            const raw = Array.isArray(m.providerRaw) && m.providerRaw.length
                ? m.providerRaw // preserves thought signatures
                : [
                    ...(m.content ? [{ text: m.content }] : []),
                    ...(m.toolCalls ?? []).map((c) => ({ functionCall: { name: c.name, args: c.args ?? {} } })),
                ];
            if (raw.length)
                contents.push({ role: 'model', parts: raw });
            continue;
        }
        if (m.role !== 'tool')
            continue;
        const part = { functionResponse: { name: m.name, response: { content: m.content } } };
        const last = contents[contents.length - 1];
        if (last && last.role === 'user' && last.parts.every((p) => p.functionResponse))
            last.parts.push(part);
        else
            contents.push({ role: 'user', parts: [part] });
    }
    return { system, contents };
}
class GeminiProvider {
    c;
    name = 'gemini';
    constructor(c) {
        this.c = c;
    }
    async post(model, method, body, signal) {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:${method}${method === 'streamGenerateContent' ? '?alt=sse' : ''}`;
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.c.apiKey },
            body: JSON.stringify(body),
            signal,
        });
        if (!res.ok)
            throw new Error(`gemini ${res.status}: ${(await res.text()).slice(0, 300)}`);
        return res;
    }
    async *stream(req) {
        const { system, contents } = toGemini(req.messages);
        const res = await this.post(this.c.model, 'streamGenerateContent', {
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
                ...(this.c.thinkingBudget !== undefined ? { thinkingConfig: { thinkingBudget: this.c.thinkingBudget } } : {}),
            },
        }, req.signal);
        const raw = [];
        for await (const data of (0, sse_1.sseData)(res)) {
            for (const p of JSON.parse(data).candidates?.[0]?.content?.parts ?? []) {
                raw.push(p);
                if (p.functionCall) {
                    yield { type: 'tool_call', call: { id: (0, node_crypto_1.randomUUID)(), name: p.functionCall.name, args: p.functionCall.args ?? {} } };
                }
                else if (p.text && !p.thought) {
                    yield { type: 'text', delta: p.text };
                }
            }
        }
        yield { type: 'done', providerRaw: raw };
    }
    async json(model, system, parts, signal) {
        const res = await this.post(model, 'generateContent', {
            ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
            contents: [{ role: 'user', parts }],
            generationConfig: { temperature: 0, responseMimeType: 'application/json' },
        }, signal);
        return (await res.json()).candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '{}';
    }
    completeJson(r) {
        return this.json(this.c.utilityModel, r.system, [{ text: r.user }], r.signal);
    }
    visionJson(r) {
        return this.json(this.c.visionModel, null, [{ text: r.prompt }, { inlineData: { mimeType: r.mime, data: r.imageBase64 } }], r.signal);
    }
}
exports.GeminiProvider = GeminiProvider;
