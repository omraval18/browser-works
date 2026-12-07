// Anthropic adapter for the Model interface. Used only when ANTHROPIC_API_KEY is set.
// The key is read by the SDK from the environment and is never printed.
import Anthropic from '@anthropic-ai/sdk';
import { extractJson, type Model, type ModelMessage, type ModelTool, type TurnResult } from './types.ts';
import type { z } from 'zod';

export const DEFAULT_MODEL = 'claude-opus-5-5';

export class AnthropicModel implements Model {
  readonly name: string;
  private client: Anthropic;
  private effort: string;

  constructor(opts: { model?: string; effort?: string } = {}) {
    this.client = new Anthropic({ maxRetries: 3 });
    this.name = opts.model ?? process.env.BW_MODEL ?? DEFAULT_MODEL;
    this.effort = opts.effort ?? process.env.BW_MODEL_EFFORT ?? 'low';
  }

  private async create(params: Record<string, unknown>) {
    const body = {
      model: this.name,
      thinking: { type: 'adaptive' },
      output_config: { effort: this.effort },
      ...params,
    };
    // Server-side fallback on refusals (beta). Retry without it if the server rejects the field.
    try {
      return await (this.client.beta.messages.create as any)({ ...body, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
    } catch (e: any) {
      if (e?.status === 400 && /fallback/i.test(String(e?.message))) return (this.client.messages.create as any)(body);
      throw e;
    }
  }

  async json<T>(req: { system: string; prompt: string; schema: z.ZodType<T>; maxTokens?: number }): Promise<T> {
    const res: any = await this.create({
      max_tokens: req.maxTokens ?? 8000,
      system: req.system + '\nAnswer with one JSON value only.',
      messages: [{ role: 'user', content: req.prompt }],
    });
    if (res.stop_reason === 'refusal') throw new Error('model refused');
    const text = res.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n');
    return req.schema.parse(extractJson(text));
  }

  async turn(req: { system: string; messages: ModelMessage[]; tools: ModelTool[]; maxTokens?: number }): Promise<TurnResult> {
    const messages = req.messages.map((m) => {
      if (m.role === 'assistant') {
        if (m.raw) return { role: 'assistant', content: m.raw };
        const content: any[] = [];
        if (m.text) content.push({ type: 'text', text: m.text });
        for (const c of m.toolCalls ?? []) content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.input });
        return { role: 'assistant', content };
      }
      const content: any[] = [];
      for (const r of m.toolResults ?? []) content.push({ type: 'tool_result', tool_use_id: r.id, content: r.content, is_error: r.isError });
      if (m.text) content.push({ type: 'text', text: m.text });
      return { role: 'user', content };
    });
    const res: any = await this.create({
      max_tokens: req.maxTokens ?? 8000,
      system: req.system,
      tools: req.tools,
      tool_choice: { type: 'auto' },
      messages,
    });
    const text = res.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n');
    const toolCalls = res.content.filter((b: any) => b.type === 'tool_use').map((b: any) => ({ id: b.id, name: b.name, input: b.input ?? {} }));
    const stop = res.stop_reason === 'tool_use' ? 'tool_use' : res.stop_reason === 'refusal' ? 'refusal' : res.stop_reason === 'max_tokens' ? 'max_tokens' : 'end';
    return { text, toolCalls, stop, raw: res.content };
  }
}

/** The configured model, or null when there is no key. */
export function modelFromEnv(): AnthropicModel | null {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  return new AnthropicModel();
}
