// In-process engine on Postgres tables. Features: fan-out, concurrency
// key with max 1 running task per key, retries with backoff for retryable
// failures only, durable waits for events, cron schedules.
import { and, eq, lte, sql } from 'drizzle-orm';
import { CronExpressionParser } from 'cron-parser';
import type { Db } from '../db/index.ts';
import { events, jobs, schedules } from '../db/schema.ts';
import { newId } from '../util/crypto.ts';
import { backoffMs } from '../replay/ratelimit.ts';
import { EventTimeout, type CronHandler, type Engine, type ItemHandler, type ItemTask } from './types.ts';

export class InProcessEngine implements Engine {
  readonly name = 'in-process';
  private handlers!: { item: ItemHandler; cron: CronHandler };
  private timer: NodeJS.Timeout | null = null;
  private cronTimer: NodeJS.Timeout | null = null;
  private running = new Set<Promise<void>>();
  private stopping = false;
  private ticking = false;

  constructor(
    private db: Db,
    private opts: { workers?: number; pollMs?: number; retryBaseMs?: number } = {},
  ) {}

  async start(handlers: { item: ItemHandler; cron: CronHandler }) {
    this.handlers = handlers;
    this.stopping = false;
    // Tasks left "running" by a dead process go back to the queue.
    await this.db.update(jobs).set({ status: 'queued', lockedAt: null }).where(eq(jobs.status, 'running'));
    this.timer = setInterval(() => void this.tick(), this.opts.pollMs ?? 100);
    this.cronTimer = setInterval(() => void this.cronTick(), 1000);
  }

  async stop() {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    if (this.cronTimer) clearInterval(this.cronTimer);
    await Promise.allSettled([...this.running]);
  }

  async enqueue(tasks: ItemTask[], opts: { maxAttempts?: number } = {}) {
    if (!tasks.length) return;
    await this.db.insert(jobs).values(
      tasks.map((t) => ({ id: newId('job'), kind: 'item', payload: t, concurrencyKey: t.credentialId ?? `item:${t.itemId}`, maxAttempts: opts.maxAttempts ?? 3 })),
    );
  }

  async sendEvent(key: string, payload: unknown) {
    await this.db.insert(events).values({ key, payload: payload as object }).onConflictDoUpdate({ target: events.key, set: { payload: payload as object } });
  }

  async addSchedule() {
    /* the cron loop reads the schedules table */
  }

  /** Claim one job whose concurrency key has nothing running. Serialized by an advisory lock. */
  private async claim(): Promise<typeof jobs.$inferSelect | null> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(4242)`);
      const rows = (await tx.execute(sql`
        select id from jobs j
        where j.status = 'queued' and j.run_at <= now()
          and not exists (select 1 from jobs r where r.status = 'running' and r.concurrency_key = j.concurrency_key)
        order by j.created_at, j.id
        limit 1`)) as unknown as { id: string }[] | { rows: { id: string }[] };
      const list = Array.isArray(rows) ? rows : rows.rows;
      if (!list.length) return null;
      const [job] = await tx
        .update(jobs)
        .set({ status: 'running', lockedAt: new Date(), attempts: sql`${jobs.attempts} + 1` })
        .where(eq(jobs.id, list[0].id))
        .returning();
      return job;
    });
  }

  private async tick() {
    if (this.stopping || this.ticking) return;
    this.ticking = true;
    try {
      while (this.running.size < (this.opts.workers ?? 4)) {
        const job = await this.claim();
        if (!job) break;
        const p = this.execute(job).finally(() => this.running.delete(p));
        this.running.add(p);
      }
    } catch {
      /* next tick */
    } finally {
      this.ticking = false;
    }
  }

  private async execute(job: typeof jobs.$inferSelect) {
    const task = job.payload as ItemTask;
    let outcome;
    try {
      outcome = await this.handlers.item(task, { attempt: job.attempts, waitForEvent: (k, t) => this.waitForEvent(k, t) });
    } catch (e) {
      outcome = { retry: false };
      await this.db.update(jobs).set({ lastError: String((e as Error)?.message ?? e).slice(0, 500) }).where(eq(jobs.id, job.id));
    }
    if (outcome.retry && job.attempts < job.maxAttempts) {
      const wait = Math.max(outcome.retryAfterMs ?? 0, backoffMs(job.attempts - 1, this.opts.retryBaseMs ?? 500));
      await this.db.update(jobs).set({ status: 'queued', lockedAt: null, runAt: new Date(Date.now() + wait) }).where(eq(jobs.id, job.id));
    } else {
      await this.db.update(jobs).set({ status: outcome.retry ? 'failed' : 'done', lockedAt: null }).where(eq(jobs.id, job.id));
    }
  }

  async waitForEvent(key: string, timeoutMs: number): Promise<unknown> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.stopping) throw new EventTimeout('engine stopping');
      const [row] = await this.db.select().from(events).where(eq(events.key, key));
      if (row) return row.payload;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new EventTimeout(`no event ${key} within ${timeoutMs} ms`);
  }

  private async cronTick() {
    if (this.stopping) return;
    try {
      const due = await this.db.select().from(schedules).where(and(eq(schedules.enabled, true), lte(schedules.nextRunAt, new Date())));
      for (const s of due) {
        const next = CronExpressionParser.parse(s.cron, { currentDate: new Date() }).next().toDate();
        // Move next_run_at first, so a slow handler does not fire twice.
        const updated = await this.db
          .update(schedules)
          .set({ nextRunAt: next, lastRunAt: new Date() })
          .where(and(eq(schedules.id, s.id), eq(schedules.nextRunAt, s.nextRunAt)))
          .returning();
        if (updated.length) await this.handlers.cron(s.id);
      }
    } catch {
      /* next tick */
    }
  }
}

export function nextCron(expr: string, from = new Date()): Date {
  return CronExpressionParser.parse(expr, { currentDate: from }).next().toDate();
}
