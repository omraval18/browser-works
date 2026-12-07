// Human steps: a run pauses and waits for a person to solve a CAPTCHA,
// type a password or one-time code (secure input), or finish a login step.
// Secret values go straight into the page with Playwright fill and are dropped.
import type { Page } from 'playwright';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/index.ts';
import { humanSteps } from '../db/schema.ts';
import { newId } from '../util/crypto.ts';
import type { HumanGate, HumanRequest } from '../replay/runner.ts';
import { RunError } from '../replay/errors.ts';
import { resolve as resolveLocator } from '../browser/locators.ts';
import type { Redactor } from '../redact/redact.ts';
import type { Logger } from '../util/log.ts';
import { EventTimeout } from '../engine/types.ts';

export interface OpenStep {
  id: string;
  runId: string;
  itemId: string | null;
  kind: HumanRequest['kind'];
  label: string;
  page: Page;
  field?: HumanRequest['field'];
  submit?: HumanRequest['submit'];
  redactor: Redactor;
}

export type EventSink = (key: string, payload: unknown) => Promise<void>;
export type EventWaiter = (key: string, timeoutMs: number) => Promise<unknown>;

export class HumanService {
  private open = new Map<string, OpenStep>();
  /** Listeners for status changes (for the viewer). */
  onChange: ((runId: string) => void) | null = null;

  constructor(
    private db: Db,
    private send: EventSink,
  ) {}

  gate(opts: { runId: string; itemId: string | null; redactor: Redactor; logger: Logger; waitForEvent: EventWaiter; onWaiting?: (waiting: boolean) => Promise<void> }): HumanGate {
    return {
      request: async (page, req) => {
        const id = newId('hs');
        await this.db.insert(humanSteps).values({ id, runId: opts.runId, itemId: opts.itemId, kind: req.kind, label: req.label });
        this.open.set(id, { id, runId: opts.runId, itemId: opts.itemId, kind: req.kind, label: req.label, page, field: req.field, submit: req.submit, redactor: opts.redactor });
        opts.logger.log('info', `human step open: ${req.kind} (${req.label})`, { humanStepId: id });
        await opts.onWaiting?.(true);
        this.onChange?.(opts.runId);
        try {
          const payload = (await opts.waitForEvent(`human:${id}`, (req.timeoutSec ?? 900) * 1000)) as { action?: string } | null;
          if (payload?.action === 'cancel') throw new RunError('human_timeout', `human step ${req.kind} was cancelled`);
          opts.logger.log('info', `human step done: ${req.kind}`, { humanStepId: id });
        } catch (e) {
          await this.db.update(humanSteps).set({ status: e instanceof EventTimeout ? 'expired' : 'cancelled', closedAt: new Date() }).where(eq(humanSteps.id, id));
          if (e instanceof EventTimeout) throw new RunError('human_timeout', `nobody finished the ${req.kind} step in time`);
          throw e;
        } finally {
          this.open.delete(id);
          await opts.onWaiting?.(false);
          this.onChange?.(opts.runId);
        }
      },
    };
  }

  hasOpenStep(runId: string): boolean {
    return [...this.open.values()].some((s) => s.runId === runId);
  }

  openSteps(runId: string): { id: string; kind: string; label: string; secure: boolean }[] {
    return [...this.open.values()].filter((s) => s.runId === runId).map((s) => ({ id: s.id, kind: s.kind, label: s.label, secure: !!s.field }));
  }

  get(runId: string, stepId: string): OpenStep | undefined {
    const s = this.open.get(stepId);
    return s && s.runId === runId ? s : undefined;
  }

  /** Mark a step done (or cancelled). The waiting run resumes. */
  async complete(runId: string, stepId: string, action: 'done' | 'cancel' = 'done'): Promise<boolean> {
    const [row] = await this.db.select().from(humanSteps).where(eq(humanSteps.id, stepId));
    if (!row || row.runId !== runId || row.status !== 'open') return false;
    await this.db.update(humanSteps).set({ status: action === 'done' ? 'done' : 'cancelled', closedAt: new Date() }).where(eq(humanSteps.id, stepId));
    await this.send(`human:${stepId}`, { action });
    return true;
  }

  /**
   * Secure input: type the value into the target field, then drop it.
   * The value is added to the run's redactor (memory only) so it is redacted
   * by value from anything captured or logged later. It is never stored.
   */
  async submitSecret(runId: string, stepId: string, value: string): Promise<'ok' | 'not_found' | 'no_field' | 'field_missing'> {
    const s = this.get(runId, stepId);
    if (!s) return 'not_found';
    if (!s.field) return 'no_field';
    s.redactor.addSecret(value);
    const target = await resolveLocator(s.page, s.field.locators, 5000);
    if (!target) return 'field_missing';
    // Chrome saves form field state for session restore and back/forward,
    // except for password fields and fields with autocomplete=off.
    // Pin the element first: the locator may match on the autocomplete attribute.
    const el = await target.loc.elementHandle();
    if (!el) return 'field_missing';
    await el.evaluate((e) => e.setAttribute('autocomplete', 'off')).catch(() => {});
    await el.fill(value);
    await el.dispose();
    if (s.submit?.length) {
      const btn = await resolveLocator(s.page, s.submit, 3000);
      if (btn) await btn.loc.click();
    }
    await this.complete(runId, stepId, 'done');
    return 'ok';
  }
}
