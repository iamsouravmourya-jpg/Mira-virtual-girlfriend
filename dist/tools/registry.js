"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ToolRegistry = exports.fail = exports.ok = void 0;
exports.defineTool = defineTool;
const zod_to_json_schema_1 = require("zod-to-json-schema");
const ok = (message, data) => ({ ok: true, message, data });
exports.ok = ok;
const fail = (message) => ({ ok: false, message });
exports.fail = fail;
/** Erases the schema generic once, here, so callers stay fully typed. */
function defineTool(d) {
    return {
        name: d.name,
        description: d.description,
        sideEffect: d.sideEffect,
        jsonSchema: zod_to_json_schema_1.zodToJsonSchema(d.schema, { target: 'openApi3', $refStrategy: 'none' }),
        parse: (raw) => {
            // tryJson() returns null on malformed tool JSON; reject explicitly before any undefined -> {} fallback.
            if (raw === null) {
                return { ok: false, error: 'Malformed JSON arguments (received null).' };
            }
            const r = d.schema.safeParse(raw === undefined ? {} : raw);
            return r.success
                ? { ok: true, args: r.data }
                : { ok: false, error: r.error.issues.map((i) => `${i.path.join('.') || 'args'}: ${i.message}`).join('; ') };
        },
        tier: (a) => (typeof d.tier === 'function' ? d.tier(a) : d.tier),
        describe: (a) => d.describe(a),
        run: (a, c) => d.run(a, c),
    };
}
const MAX_TOOL_CALLS = 6;
class ToolRegistry {
    byName = new Map();
    constructor(tools) {
        for (const t of tools)
            this.byName.set(t.name, t);
    }
    specs() {
        return [...this.byName.values()].map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.jsonSchema,
        }));
    }
    /** The ONLY path to tool execution. The gate is code; prompts cannot bypass it. */
    async execute(call, turn, deps) {
        const tool = this.byName.get(call.name);
        if (!tool)
            return (0, exports.fail)(`Unknown tool ${call.name}.`);
        if (++turn.toolCalls > MAX_TOOL_CALLS) {
            return (0, exports.fail)('Tool budget for this turn is exhausted. Tell the user what is done so far.');
        }
        if (call.args === null) {
            return (0, exports.fail)('Invalid arguments: malformed JSON tool call arguments (received null).');
        }
        const fp = `${call.name}:${JSON.stringify(call.args)}`;
        if (turn.seen.has(fp))
            return (0, exports.fail)('Identical call already made this turn; do not repeat it.');
        turn.seen.add(fp);
        const parsed = tool.parse(call.args);
        if (!parsed.ok)
            return (0, exports.fail)(`Invalid arguments: ${parsed.error}`);
        const base = tool.tier(parsed.args);
        const tier = turn.tainted && tool.sideEffect !== 'none' ? 'confirm_required' : base;
        const summary = tool.describe(parsed.args);
        if (tier === 'confirm_required') {
            const approved = await deps.confirm.request({
                toolName: tool.name,
                summary,
                reason: base === 'confirm_required' ? 'policy' : 'untrusted_context',
            }, turn.signal);
            deps.audit({ ts: Date.now(), tool: tool.name, summary, tier, tainted: turn.tainted, approved });
            if (!approved)
                return (0, exports.fail)('The user declined this action. Do not retry it or work around it.');
        }
        else {
            deps.audit({ ts: Date.now(), tool: tool.name, summary, tier, tainted: turn.tainted });
        }
        try {
            const out = await tool.run(parsed.args, { turn, deps });
            if (out.untrusted)
                turn.tainted = true;
            return out;
        }
        catch (e) {
            return (0, exports.fail)(`Tool failed: ${e instanceof Error ? e.message : String(e)}`);
        }
    }
}
exports.ToolRegistry = ToolRegistry;
