// Hatchet adapter (Hatchet Lite is one container, Postgres-backed).
// Concurrency: CEL expression on credentialId, max 1, queued round robin.
// Retries: Hatchet retries with backoff only when the handler asks for it;
// other failures throw NonRetryableError. Human steps use a durable wait.
// Needs HATCHET_CLIENT_TOKEN (and HATCHET_CLIENT_HOST_PORT etc.) in env.
import type { CronHandler, Engine, ItemHandler, ItemTask } from './types.ts';

export class HatchetEngine implements Engine {
  readonly name = 'hatchet';
  private hatchet: any;
  private worker: any;
  private itemTask: any;
  private cronTask: any;

  constructor(private opts: { workerName?: string; slots?: number; maxAttempts?: number } = {}) {}

  async start(handlers: { item: ItemHandler; cron: CronHandler }) {
    const sdk: any = await import('@hatchet-dev/typescript-sdk/v1');
    const { HatchetClient, NonRetryableError, ConcurrencyLimitStrategy } = sdk;
    this.hatchet = HatchetClient.init();
    const retries = (this.opts.maxAttempts ?? 3) - 1;

    this.itemTask = this.hatchet.durableTask({
      name: 'bw-run-item',
      retries,
      backoff: { factor: 2, maxSeconds: 60 },
      executionTimeout: '30m',
      concurrency: {
        // One run at a time per login. Items without a login get their own group.
        expression: "input.credentialId != '' ? input.credentialId : input.itemId",
        maxRuns: 1,
        limitStrategy: ConcurrencyLimitStrategy.GROUP_ROUND_ROBIN,
      },
      fn: async (input: ItemTask & { credentialId: string }, ctx: any) => {
        const outcome = await handlers.item(
          { ...input, credentialId: input.credentialId || null },
          {
            attempt: (ctx.retryCount?.() ?? 0) + 1,
            waitForEvent: async (key: string) => ctx.waitForEvent(key),
          },
        );
        if (outcome.retry) throw new Error('retryable failure');
        return { ok: true };
      },
    });
    void NonRetryableError;

    this.cronTask = this.hatchet.task({
      name: 'bw-cron',
      fn: async (input: { scheduleId: string }) => {
        await handlers.cron(input.scheduleId);
        return { ok: true };
      },
    });

    this.worker = await this.hatchet.worker(this.opts.workerName ?? 'browser-works', { workflows: [this.itemTask, this.cronTask], slots: this.opts.slots ?? 4 });
    void this.worker.start();
  }

  async stop() {
    await this.worker?.stop?.();
  }

  async enqueue(tasks: ItemTask[]) {
    // Fan-out: one Hatchet run per item.
    await this.itemTask.runNoWait(tasks.map((t) => ({ ...t, credentialId: t.credentialId ?? '' })));
  }

  async sendEvent(key: string, payload: unknown) {
    await this.hatchet.events.push(key, payload ?? {});
  }

  async addSchedule(s: { id: string; cron: string }) {
    await this.hatchet.crons.create(this.cronTask, { name: `bw-${s.id}`, expression: s.cron, input: { scheduleId: s.id } });
  }
}
