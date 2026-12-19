export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[]; providerRaw?: unknown }
  | { role: 'tool'; toolCallId: string; name: string; content: string };

export interface ToolCall {
  id: string;
  name: string;
  args: unknown;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type LlmEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool_call'; call: ToolCall }
  | { type: 'done'; providerRaw?: unknown };

export interface LlmProvider {
  readonly name: string;
  stream(req: {
    messages: ChatMessage[];
    tools: ToolSpec[];
    signal: AbortSignal;
    temperature?: number;
  }): AsyncGenerator<LlmEvent>;
  completeJson(req: { system: string; user: string; signal: AbortSignal }): Promise<string>;
  visionJson(req: {
    prompt: string;
    imageBase64: string;
    mime: 'image/jpeg' | 'image/png';
    signal: AbortSignal;
  }): Promise<string>;
}