// Provider-agnostic model interface. The rest of the code only uses this.
import type { z } from 'zod';

export interface ModelTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/** A conversation message. Content is provider-neutral: text, tool calls, tool results. */
export type ModelMessage =
  | { role: 'user'; text?: string; toolResults?: { id: string; content: string; isError?: boolean }[] }
  | { role: 'assistant'; text?: string; toolCalls?: ToolCall[]; raw?: unknown };

export interface TurnResult {
  text: string;
  toolCalls: ToolCall[];
  stop: 'tool_use' | 'end' | 'refusal' | 'max_tokens';
  raw?: unknown;
}

export interface Model {
  readonly name: string;
  /** Ask for one JSON answer and validate it with zod. */
  json<T>(req: { system: string; prompt: string; schema: z.ZodType<T>; maxTokens?: number }): Promise<T>;
  /** One agent turn with tools. */
  turn(req: { system: string; messages: ModelMessage[]; tools: ModelTool[]; maxTokens?: number }): Promise<TurnResult>;
}

/** Pull the first JSON object or array out of model text. */
export function extractJson(text: string): unknown {
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const src = fence ? fence[1] : text;
  const start = src.search(/[[{]/);
  if (start < 0) throw new Error('no JSON in model answer');
  const open = src[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (inStr) {
      if (ch === '\\') i++;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === open) depth++;
    else if (ch === close && --depth === 0) return JSON.parse(src.slice(start, i + 1));
  }
  throw new Error('unterminated JSON in model answer');
}
