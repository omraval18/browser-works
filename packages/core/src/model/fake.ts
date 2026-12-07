// A scripted model for tests. Each call pops the next answer, or calls a function.
import type { Model, ModelMessage, ModelTool, TurnResult } from './types.ts';
import type { z } from 'zod';

type TurnFn = (req: { system: string; messages: ModelMessage[]; tools: ModelTool[] }) => TurnResult | Promise<TurnResult>;

export class FakeModel implements Model {
  readonly name = 'fake';
  readonly prompts: string[] = [];
  constructor(
    private answers: { json?: unknown[]; turn?: TurnFn } = {},
  ) {}

  async json<T>(req: { system: string; prompt: string; schema: z.ZodType<T> }): Promise<T> {
    this.prompts.push(req.prompt);
    const next = this.answers.json?.shift();
    if (next === undefined) throw new Error('FakeModel: no json answer left');
    return req.schema.parse(next);
  }

  async turn(req: { system: string; messages: ModelMessage[]; tools: ModelTool[] }): Promise<TurnResult> {
    const last = req.messages[req.messages.length - 1];
    this.prompts.push(JSON.stringify(last));
    if (!this.answers.turn) throw new Error('FakeModel: no turn function');
    return this.answers.turn(req);
  }
}
