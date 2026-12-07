// Run logs. Every message and data object passes through the redactor before
// it is written to the database or to a log file.
import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../db/index.ts';
import { runLogs } from '../db/schema.ts';
import { Redactor, truncate } from '../redact/redact.ts';

export type Level = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  log(level: Level, msg: string, data?: Record<string, unknown>): void;
  child(itemId: string | null): Logger;
  flush(): Promise<void>;
}

export class RunLogger implements Logger {
  private pending: Promise<unknown>[] = [];
  constructor(
    private db: Db | null,
    private runId: string,
    private itemId: string | null,
    readonly redactor: Redactor,
    private logDir: string | null,
  ) {}

  log(level: Level, msg: string, data?: Record<string, unknown>) {
    const safeMsg = this.redactor.string(msg);
    const safeData = data ? (truncate(this.redactor.value(data), 500, 20) as Record<string, unknown>) : undefined;
    if (this.db) {
      this.pending.push(this.db.insert(runLogs).values({ runId: this.runId, itemId: this.itemId, level, msg: safeMsg, data: safeData ?? null }).catch(() => {}));
    }
    if (this.logDir) {
      fs.mkdirSync(this.logDir, { recursive: true });
      fs.appendFileSync(path.join(this.logDir, `${this.runId}.jsonl`), JSON.stringify({ ts: new Date().toISOString(), item: this.itemId, level, msg: safeMsg, data: safeData }) + '\n');
    }
    if (process.env.BW_LOG_STDOUT === '1') console.log(`[${level}] ${this.runId}${this.itemId ? '/' + this.itemId : ''} ${safeMsg}`);
  }

  child(itemId: string | null): RunLogger {
    return new RunLogger(this.db, this.runId, itemId, this.redactor, this.logDir);
  }

  async flush() {
    await Promise.allSettled(this.pending);
    this.pending = [];
  }
}
