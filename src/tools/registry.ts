import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { ToolCall, ToolSpec } from '../main/llm/types';
import type { MemoryStore } from '../memory/store';
import type { YouTubeController } from './youtube';
import type { AppLauncher, InputDriver } from './system';
import type { VisionService } from './vision';

export type Tier = 'safe' | 'confirm_required';
export type SideEffect = 'none' | 'local' | 'external';
export interface ToolOutput {
  ok: boolean;
  message: string;
  data?: unknown;
  untrusted?: boolean;
}
export const ok = (message: string, data?: unknown): ToolOutput => ({ ok: true, message, data });
export const fail = (message: string): ToolOutput => ({ ok: false, message });

export interface TurnState {
  id: string;
  signal: AbortSignal;
  tainted: boolean; // set once untrusted data (screen/web/command output) entered this turn
  toolCalls: number;
  visionCalls: number;
  seen: Set<string>;
}

export interface ConfirmGateLike {
  request(
    r: { toolName: string; summary: string; reason: 'policy' | 'untrusted_context' },
    signal: AbortSignal,
  ): Promise<boolean>;
}

export interface ToolDeps {
  memory: MemoryStore;
  youtube: YouTubeController;
  apps: AppLauncher;
  input: InputDriver;
  vision: VisionService;
  confirm: ConfirmGateLike;
  audit(entry: Record<string, unknown>): void;
}

export interface ToolContext {
  turn: TurnState;
  deps: ToolDeps;
}

export interface ToolSpecInput<S extends z.ZodTypeAny> {
  name: string;
  description: string;
  schema: S;
  sideEffect: SideEffect;
  tier: Tier | ((args: z.infer<S>) => Tier);
  describe(args: z.infer<S>): string; // text shown in the confirmation card (trusted, code-generated)
  run(args: z.infer<S>, ctx: ToolContext): Promise<ToolOutput>;
}

export interface RegisteredTool {
  readonly name: string;
  readonly description: string;
  readonly jsonSchema: Record<string, unknown>;
  readonly sideEffect: SideEffect;
  parse(raw: unknown): { ok: true; args: unknown } | { ok: false; error: string };
  tier(args: unknown): Tier;
  describe(args: unknown): string;
  run(args: unknown, ctx: ToolContext): Promise<ToolOutput>;
}

/** Erases the schema generic once, here, so callers stay fully typed. */
export function defineTool<S extends z.ZodTypeAny>(d: ToolSpecInput<S>): RegisteredTool {
  return {
    name: d.name,
    description: d.description,
    sideEffect: d.sideEffect,
    jsonSchema: ((zodToJsonSchema as unknown) as (schema: unknown, opts: Record<string, unknown>) => Record<string, unknown>)(d.schema, { target: 'openApi3', $refStrategy: 'none' }),
    parse: (raw) => {
      // tryJson() returns null on malformed tool JSON; reject explicitly before any undefined -> {} fallback.
      if (raw === null) {
        return { ok: false, error: 'Malformed JSON arguments (received null).' };
      }
      const r = d.schema.safeParse(raw === undefined ? {} : raw);
      return r.success
        ? { ok: true, args: r.data as unknown }
        : { ok: false, error: r.error.issues.map((i) => `${i.path.join('.') || 'args'}: ${i.message}`).join('; ') };
    },
    tier: (a) => (typeof d.tier === 'function' ? d.tier(a as z.infer<S>) : d.tier),
    describe: (a) => d.describe(a as z.infer<S>),
    run: (a, c) => d.run(a as z.infer<S>, c),
  };
}

const MAX_TOOL_CALLS = 6;

export class ToolRegistry {
  private readonly byName = new Map<string, RegisteredTool>();

  constructor(tools: RegisteredTool[]) {
    for (const t of tools) this.byName.set(t.name, t);
  }

  specs(): ToolSpec[] {
    return [...this.byName.values()].map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.jsonSchema,
    }));
  }

  /** The ONLY path to tool execution. The gate is code; prompts cannot bypass it. */
  async execute(call: ToolCall, turn: TurnState, deps: ToolDeps): Promise<ToolOutput> {
    const tool = this.byName.get(call.name);
    if (!tool) return fail(`Unknown tool ${call.name}.`);
    if (++turn.toolCalls > MAX_TOOL_CALLS) {
      return fail('Tool budget for this turn is exhausted. Tell the user what is done so far.');
    }
    if (call.args === null) {
      return fail('Invalid arguments: malformed JSON tool call arguments (received null).');
    }
    const fp = `${call.name}:${JSON.stringify(call.args)}`;
    if (turn.seen.has(fp)) return fail('Identical call already made this turn; do not repeat it.');
    turn.seen.add(fp);

    const parsed = tool.parse(call.args);
    if (!parsed.ok) return fail(`Invalid arguments: ${parsed.error}`);
    const base = tool.tier(parsed.args);
    const tier: Tier = turn.tainted && tool.sideEffect !== 'none' ? 'confirm_required' : base;
    const summary = tool.describe(parsed.args);

    if (tier === 'confirm_required') {
      const approved = await deps.confirm.request(
        {
          toolName: tool.name,
          summary,
          reason: base === 'confirm_required' ? 'policy' : 'untrusted_context',
        },
        turn.signal,
      );
      deps.audit({ ts: Date.now(), tool: tool.name, summary, tier, tainted: turn.tainted, approved });
      if (!approved) return fail('The user declined this action. Do not retry it or work around it.');
    } else {
      deps.audit({ ts: Date.now(), tool: tool.name, summary, tier, tainted: turn.tainted });
    }

    try {
      const out = await tool.run(parsed.args, { turn, deps });
      if (out.untrusted) turn.tainted = true;
      return out;
    } catch (e) {
      return fail(`Tool failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}