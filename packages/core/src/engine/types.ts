// Engine interface: the workflow engine that repeats recipes with no AI.
// Two adapters: in-process (Postgres tables, used by tests and when Hatchet
// is not available) and Hatchet.

export interface ItemTask {
  runId: string;
  itemId: string;
  /** Concurrency key: one run at a time per login. */
  credentialId: string | null;
}

export interface TaskContext {
  attempt: number;
  /** Durable wait for an event (for example a finished human step). */
  waitForEvent(key: string, timeoutMs: number): Promise<unknown>;
}

export interface TaskOutcome {
  /** Retry later? Only for retryable failures. */
  retry: boolean;
  retryAfterMs?: number;
}

export type ItemHandler = (task: ItemTask, ctx: TaskContext) => Promise<TaskOutcome>;
export type CronHandler = (scheduleId: string) => Promise<void>;

export interface Engine {
  readonly name: string;
  start(handlers: { item: ItemHandler; cron: CronHandler }): Promise<void>;
  stop(): Promise<void>;
  /** Fan-out: one task per item. */
  enqueue(tasks: ItemTask[], opts?: { maxAttempts?: number }): Promise<void>;
  sendEvent(key: string, payload: unknown): Promise<void>;
  /** Register a cron schedule (already stored in the schedules table). */
  addSchedule(s: { id: string; cron: string }): Promise<void>;
}

export class EventTimeout extends Error {}
