import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { ToolCall, ToolSpec } from '../main/llm/types';
import type { MemoryStore } from '../memory/store';
import type { YouTubeController } from './youtube';
import type { AppLauncher, InputDriver } from './system';
import type { VisionService } from './vision';
import type { DesktopController } from './desktop';
import type { BrowserAssistant } from './browser';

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
  /** The CURRENT user message for this turn; used by the side-effect intent guard. */
  userText: string;
  /** How many open/launch actions already ran this turn (hard cap: 1). */
  openActions: number;
  /** How many message-send actions already ran this turn (hard cap: 1). */
  sendActions?: number;
}

/** Intent kinds gated to the CURRENT user message (never history, memory, or assistant text). */
export type IntentKind = 'youtube' | 'open' | 'send';

const INTENT_PATTERNS: Record<IntentKind, RegExp[]> = {
  // Explicit asks to open/play media: a media noun OR a play-verb, in Roman Hinglish or Devanagari.
  youtube: [
    /\b(youtube|yt|video|videos|song|songs|gaana|gana|music|movie|trailer|clip)\b/i,
    /\b(play|playing|laga|lagao|lagado|baja|bajao|chalao|chala|pause|resume|rok|roko)\b/i,
    /(यूट्यूब|वीडियो|गाना|गाने|गीत|मूवी|लगाओ|बजाओ|चलाओ|रोको|रोक)/,
  ],
  // Explicit asks to open an app/site/window.
  open: [
    /\b(open|launch|start|run|show|visit|navigate|go to|khol|kholo|kholna|chalao|chala|dikhao|jao)\b/i,
    /(खोलो|खोलना|दिखाओ|शुरू|जाओ)/,
  ],
  // Explicit asks to send/reply a message in the CURRENT turn (never bare read-only "msg/message").
  send: [
    /\b(send|reply|respond|bhej|bhejo|bhejna|likh\s*do|likh\s*de|likho|type|bol\s*do|daal\s*do|forward|share)\b/i,
    /(भेजो|भेजना|भेज\s*दो|रिप्लाई|लिख\s*दो|लिख\s*दे|लिखो)/,
  ],
};

function canonicalJson(val: unknown): string {
  if (typeof val === 'string') return JSON.stringify(val.trim().replace(/\s+/g, ' '));
  if (Array.isArray(val)) return `[${val.map(canonicalJson).join(',')}]`;
  if (val && typeof val === 'object') {
    const entries = Object.entries(val as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(val);
}

/** True only when the CURRENT user message explicitly requests this kind of action. */
export function currentTurnIntentMatches(userText: string, kind: IntentKind): boolean {
  const text = userText.trim();
  if (!text) return false;
  return INTENT_PATTERNS[kind].some((re) => re.test(text));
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
  desktop: DesktopController;
  browser: BrowserAssistant;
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
  /** When set, the tool only runs if the CURRENT user message explicitly asks for this intent. */
  intentKind?: IntentKind;
  /** When true, at most ONE such action may run per turn (open/launch dedupe). */
  opensUi?: boolean;
}

export interface RegisteredTool {
  readonly name: string;
  readonly description: string;
  readonly jsonSchema: Record<string, unknown>;
  readonly sideEffect: SideEffect;
  readonly intentKind?: IntentKind;
  readonly opensUi?: boolean;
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
    intentKind: d.intentKind,
    opensUi: d.opensUi,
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
    if (turn.signal.aborted) {
      return fail('Turn was cancelled; pending actions were dropped.');
    }
    if (++turn.toolCalls > MAX_TOOL_CALLS) {
      return fail('Tool budget for this turn is exhausted. Tell the user what is done so far.');
    }
    if (call.args === null) {
      return fail('Invalid arguments: malformed JSON tool call arguments (received null).');
    }
    const fp = `${call.name}:${canonicalJson(call.args)}`;
    if (turn.seen.has(fp)) return fail('Identical call already made this turn; do not repeat it.');
    turn.seen.add(fp);

    // Current-turn intent guard: side-effecting open/play/send actions never replay from
    // prior turns, assistant history, or memory — only from the live user message.
    if (tool.intentKind && !currentTurnIntentMatches(turn.userText, tool.intentKind)) {
      return fail(
        'Blocked: this action only runs when the user\'s CURRENT message explicitly asks to open/play/send it. Do not retry; just tell the user to ask again.',
      );
    }
    // At most one open/launch action per turn, even with differing arguments.
    if (tool.opensUi) {
      if (turn.openActions >= 1) {
        return fail('Only one open/play action runs per turn. Continue the conversation instead.');
      }
      turn.openActions++;
    }
    // At most one outbound message send per turn (prevents accidental double-sending).
    if (tool.intentKind === 'send') {
      const sent = turn.sendActions ?? 0;
      if (sent >= 1) {
        return fail('Only one send/reply action runs per turn. Ask Sourav Sir before sending another message.');
      }
      turn.sendActions = sent + 1;
    }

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