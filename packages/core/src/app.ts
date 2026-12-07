// The app: wires the database, browser host, engine, human steps and runner.
import fs from 'node:fs';
import path from 'node:path';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Page } from 'playwright';
import { openDb, type DbHandle } from './db/index.ts';
import { captures, credentials, events, humanSteps, idempotencyKeys, recipeVersions, recipes, runItems, runLogs, runs, schedules } from './db/schema.ts';
import { BrowserHost } from './browser/host.ts';
import { SiteLimiter } from './replay/ratelimit.ts';
import { HumanService } from './human/service.ts';
import type { Engine, ItemTask, TaskContext, TaskOutcome } from './engine/types.ts';
import { InProcessEngine, nextCron } from './engine/inprocess.ts';
import { Redactor } from './redact/redact.ts';
import { RunLogger } from './util/log.ts';
import { decrypt, encrypt, loadKey, newId, newToken, sha256 } from './util/crypto.ts';
import { Recipe, checkRecipeRules, type Recipe as RecipeT } from './recipe/schema.ts';
import { runItem, checkPage, type IdempotencyStore, type RunContext, type ItemResult } from './replay/runner.ts';
import { Login, LoginFlow, type CredentialInfo } from './replay/login.ts';
import { RunError, failureClass } from './replay/errors.ts';
import type { Model } from './model/types.ts';
import type { Capture } from './capture/types.ts';

export interface AppOptions {
  dataDir?: string;
  databaseUrl?: string;
  resetDb?: boolean;
  engine?: Engine | 'in-process' | 'hatchet';
  model?: Model | null;
  workers?: number;
  retryBaseMs?: number;
}

const TERMINAL = new Set(['succeeded', 'failed', 'blocked', 'skipped']);

export class BrowserWorks {
  readonly dataDir: string;
  readonly outDir: string;
  dbh!: DbHandle;
  host!: BrowserHost;
  limiter = new SiteLimiter();
  human!: HumanService;
  engine!: Engine;
  model: Model | null;
  private redactors = new Map<string, Redactor>();
  private key = loadKey();

  constructor(private opts: AppOptions = {}) {
    this.dataDir = path.resolve(opts.dataDir ?? process.env.BW_DATA_DIR ?? '.data');
    this.outDir = path.join(this.dataDir, 'out');
    this.model = opts.model ?? null;
  }

  get db() {
    return this.dbh.db;
  }

  async init() {
    fs.mkdirSync(this.outDir, { recursive: true });
    this.dbh = await openDb({ url: this.opts.databaseUrl, reset: this.opts.resetDb, pgliteDir: process.env.DATABASE_URL || this.opts.databaseUrl ? undefined : process.env.BW_PGLITE_DIR });
    this.host = new BrowserHost(path.join(this.dataDir, 'profiles'));
    if (this.opts.engine && typeof this.opts.engine === 'object') this.engine = this.opts.engine;
    else if (this.opts.engine === 'hatchet' || (!this.opts.engine && process.env.BW_ENGINE === 'hatchet')) {
      const { HatchetEngine } = await import('./engine/hatchet.ts');
      this.engine = new HatchetEngine();
    } else this.engine = new InProcessEngine(this.db, { workers: this.opts.workers ?? 4, retryBaseMs: this.opts.retryBaseMs });
    // Human-step events go to the events table (the explorer waits there) and to the engine.
    this.human = new HumanService(this.db, (k, p) => this.signal(k, p));
    await this.engine.start({ item: (t, c) => this.handleItem(t, c), cron: (id) => this.fireSchedule(id) });
    return this;
  }

  async close() {
    await this.engine?.stop();
    await this.host?.closeAll();
    await this.dbh?.close();
  }

  /** Send an event: to the events table (explorer waits there) and to the engine. */
  async signal(key: string, payload: unknown) {
    await this.db.insert(events).values({ key, payload: (payload ?? {}) as object }).onConflictDoNothing();
    if (this.engine.name !== 'in-process') await this.engine.sendEvent(key, payload);
  }

  /** One redactor per login, kept in memory. It knows that login's secrets by value. */
  redactorFor(credentialId: string | null): Redactor {
    const k = credentialId ?? '__anon__';
    let r = this.redactors.get(k);
    if (!r) {
      r = new Redactor();
      this.redactors.set(k, r);
    }
    return r;
  }

  // Credentials -------------------------------------------------------------

  async addCredential(c: { id?: string; site: string; username: string; loginUrl: string; loginFlow?: unknown; secret?: string; saveSecret?: boolean }) {
    const id = c.id ?? newId('cred');
    let secretEnc: string | null = null;
    if (c.secret && c.saveSecret) {
      if (!this.key) throw new Error('BW_SECRET_KEY is required to save a credential');
      secretEnc = encrypt(c.secret, this.key);
    }
    if (c.secret) this.redactorFor(id).addSecret(c.secret);
    const loginFlow = LoginFlow.parse(c.loginFlow ?? {});
    await this.db
      .insert(credentials)
      .values({ id, site: new URL(c.site).origin, username: c.username, loginUrl: c.loginUrl, secretEnc, loginFlow })
      .onConflictDoUpdate({ target: credentials.id, set: { site: new URL(c.site).origin, username: c.username, loginUrl: c.loginUrl, secretEnc, loginFlow } });
    return id;
  }

  private async credential(id: string): Promise<(CredentialInfo & { secretEnc: string | null }) | null> {
    const [row] = await this.db.select().from(credentials).where(eq(credentials.id, id));
    if (!row) return null;
    const r = this.redactorFor(id);
    if (row.secretEnc && this.key && r.secretCount === 0) r.addSecret(decrypt(row.secretEnc, this.key));
    return { id: row.id, site: row.site, username: row.username, loginUrl: row.loginUrl, loginFlow: LoginFlow.parse(row.loginFlow ?? {}), secretEnc: row.secretEnc };
  }

  // Recipes -----------------------------------------------------------------

  async saveRecipe(input: unknown, opts: { id?: string; note?: string } = {}): Promise<{ id: string; version: number }> {
    const recipe = Recipe.parse(input);
    const problems = checkRecipeRules(recipe);
    if (problems.length) throw new Error(`recipe rejected: ${problems.join('; ')}`);
    // Defense in depth: a recipe must not contain any known secret.
    const r = this.redactorFor(recipe.login);
    const text = JSON.stringify(recipe);
    if (r.string(text) !== text && /\[REDACTED:secret\]/.test(r.string(text))) throw new Error('recipe rejected: contains a known secret');
    const id = opts.id ?? newId('rcp');
    const [existing] = await this.db.select().from(recipes).where(eq(recipes.id, id));
    const version = existing ? existing.latestVersion + 1 : 1;
    if (existing) await this.db.update(recipes).set({ latestVersion: version, status: 'active', statusReason: null }).where(eq(recipes.id, id));
    else await this.db.insert(recipes).values({ id, name: recipe.name, site: recipe.site, latestVersion: version });
    await this.db.insert(recipeVersions).values({ recipeId: id, version, body: recipe, note: opts.note ?? null });
    const dir = path.join(this.outDir, 'recipes');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.v${version}.json`), JSON.stringify(recipe, null, 2));
    return { id, version };
  }

  async getRecipe(id: string, version?: number): Promise<{ recipe: RecipeT; version: number; status: string; proof: string } | null> {
    const [meta] = await this.db.select().from(recipes).where(eq(recipes.id, id));
    if (!meta) return null;
    const v = version ?? meta.latestVersion;
    const [row] = await this.db.select().from(recipeVersions).where(and(eq(recipeVersions.recipeId, id), eq(recipeVersions.version, v)));
    if (!row) return null;
    return { recipe: Recipe.parse(row.body), version: v, status: meta.status, proof: row.proof };
  }

  async saveCapture(c: Capture) {
    await this.db.insert(captures).values({ id: c.id, task: c.task, site: c.site, driver: c.driver, body: c });
    const dir = path.join(this.outDir, 'captures');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${c.id}.json`), JSON.stringify(c, null, 2));
  }

  // Runs --------------------------------------------------------------------

  async startRun(recipeId: string, items: Record<string, unknown>[], opts: { credentialId?: string | null; trigger?: string; version?: number } = {}) {
    const rec = await this.getRecipe(recipeId, opts.version);
    if (!rec) throw new Error(`recipe ${recipeId} not found`);
    const credentialId = opts.credentialId === undefined ? rec.recipe.login : opts.credentialId;
    const runId = newId('run');
    const viewerToken = newToken();
    await this.db.insert(runs).values({ id: runId, recipeId, recipeVersion: rec.version, credentialId, trigger: opts.trigger ?? 'api', viewerTokenHash: sha256(viewerToken) });
    const rows = items.map((input, idx) => ({ id: newId('item'), runId, idx, input }));
    if (rows.length) await this.db.insert(runItems).values(rows);
    await this.engine.enqueue(rows.map((r) => ({ runId, itemId: r.id, credentialId })));
    return { runId, viewerToken, itemIds: rows.map((r) => r.id) };
  }

  async verifyViewerToken(runId: string, token: string | undefined | null): Promise<boolean> {
    if (!token) return false;
    const [row] = await this.db.select({ h: runs.viewerTokenHash }).from(runs).where(eq(runs.id, runId));
    return !!row && row.h === sha256(token);
  }

  async getRun(runId: string) {
    const [run] = await this.db.select().from(runs).where(eq(runs.id, runId));
    if (!run) return null;
    const items = await this.db.select().from(runItems).where(eq(runItems.runId, runId)).orderBy(asc(runItems.idx));
    const logs = await this.db.select().from(runLogs).where(eq(runLogs.runId, runId)).orderBy(asc(runLogs.id));
    const steps = await this.db.select().from(humanSteps).where(eq(humanSteps.runId, runId));
    const { viewerTokenHash: _h, ...safe } = run;
    return { ...safe, items, logs, humanSteps: steps };
  }

  async waitRun(runId: string, timeoutMs = 120_000, until: (r: NonNullable<Awaited<ReturnType<BrowserWorks['getRun']>>>) => boolean = (r) => r.items.every((i) => TERMINAL.has(i.status)) && ['succeeded', 'failed', 'partial', 'blocked'].includes(r.status)) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const r = await this.getRun(runId);
      if (r && until(r)) return r;
      if (Date.now() > deadline) throw new Error(`run ${runId} did not finish in ${timeoutMs} ms (status ${r?.status})`);
      await new Promise((res) => setTimeout(res, 150));
    }
  }

  /** The live page of a run's login, for the screencast and human steps. */
  async pageForRun(runId: string): Promise<Page | null> {
    const [run] = await this.db.select().from(runs).where(eq(runs.id, runId));
    if (!run) return null;
    return this.host.open(run.credentialId ?? `anon_${runId}`);
  }

  private async setRunStatus(runId: string) {
    const items = await this.db.select({ status: runItems.status }).from(runItems).where(eq(runItems.runId, runId));
    const s = items.map((i) => i.status);
    let status: string;
    if (s.some((x) => x === 'waiting_human')) status = 'waiting_human';
    else if (s.some((x) => x === 'running')) status = 'running';
    else if (s.some((x) => x === 'queued')) status = s.some((x) => TERMINAL.has(x)) ? 'running' : 'queued';
    else if (s.every((x) => x === 'succeeded' || x === 'skipped')) status = 'succeeded';
    else if (s.some((x) => x === 'blocked')) status = 'blocked';
    else if (s.some((x) => x === 'succeeded')) status = 'partial';
    else status = 'failed';
    await this.db
      .update(runs)
      .set({ status, finishedAt: TERMINAL.has(status) || status === 'partial' ? new Date() : null })
      .where(eq(runs.id, runId));
  }

  /** Engine handler: run one item. */
  async handleItem(task: ItemTask, tctx: TaskContext): Promise<TaskOutcome> {
    const [item] = await this.db.select().from(runItems).where(eq(runItems.id, task.itemId));
    const [run] = await this.db.select().from(runs).where(eq(runs.id, task.runId));
    if (!item || !run || TERMINAL.has(item.status)) return { retry: false };
    const rec = await this.getRecipe(run.recipeId, run.recipeVersion);
    if (!rec) return { retry: false };
    const redactor = this.redactorFor(run.credentialId);
    const logger = new RunLogger(this.db, run.id, item.id, redactor, path.join(this.outDir, 'logs'));
    await this.db.update(runItems).set({ status: 'running', attempts: sql`${runItems.attempts} + 1`, startedAt: new Date() }).where(eq(runItems.id, item.id));
    await this.setRunStatus(run.id);
    logger.log('info', `item ${item.idx} start (attempt ${tctx.attempt})`);
    const page = await this.host.open(run.credentialId ?? `anon_${run.id}`);
    const cred = run.credentialId ? await this.credential(run.credentialId) : null;
    const human = this.human.gate({
      runId: run.id,
      itemId: item.id,
      redactor,
      logger,
      waitForEvent: tctx.waitForEvent,
      onWaiting: async (w) => {
        await this.db.update(runItems).set({ status: w ? 'waiting_human' : 'running' }).where(eq(runItems.id, item.id));
        await this.setRunStatus(run.id);
      },
    });
    const ctx: RunContext = {
      page,
      recipe: rec.recipe,
      recipeId: run.recipeId,
      itemKey: item.id,
      input: item.input as Record<string, unknown>,
      logger,
      redactor,
      limiter: this.limiter,
      idem: this.idempotencyStore(run.recipeId, item.id),
      human,
      login: null,
      model: this.model,
      onSchemaChange: async (stepId, reason) => {
        await this.db.update(recipes).set({ status: 'needs_rerecord', statusReason: `${stepId}: ${reason}` }).where(eq(recipes.id, run.recipeId));
        logger.log('warn', `recipe marked needs_rerecord: ${reason}`);
      },
      onHealed: async (stepId, fallbackKey, locator) => {
        // Save the healed locator as a new recipe version (added, not replaced).
        const fresh = structuredClone(rec.recipe);
        const list = fallbackKey ? fresh.ui.fallbacks[fallbackKey] : fresh.steps;
        const s = list?.find((x) => x.id === stepId);
        if (s && s.kind === 'ui' && !s.locators.some((l) => JSON.stringify(l) === JSON.stringify(locator))) s.locators.push(locator as never);
        await this.saveRecipe(fresh, { id: run.recipeId, note: `healed ${stepId}` });
      },
    };
    if (cred) {
      ctx.login = new Login(cred, {
        human,
        logger,
        redactor,
        secret: async () => (cred.secretEnc && this.key ? decrypt(cred.secretEnc, this.key) : null),
        checkPage: (p) => checkPage({ ...ctx, page: p }, { allowLogin: false }),
      });
    }
    let result: ItemResult;
    try {
      result = await runItem(ctx);
    } catch (e) {
      const cls = failureClass(e);
      const msg = redactor.string((e as Error).message ?? String(e));
      const retryable = e instanceof RunError && e.retryable;
      const willRetry = retryable && tctx.attempt < 3;
      logger.log(willRetry ? 'warn' : 'error', `item ${item.idx} failed: ${cls}: ${msg}${willRetry ? ' (will retry)' : ''}`);
      await this.db
        .update(runItems)
        .set({ status: willRetry ? 'queued' : cls === 'blocked' ? 'blocked' : 'failed', error: msg, errorClass: cls, finishedAt: willRetry ? null : new Date() })
        .where(eq(runItems.id, item.id));
      await this.setRunStatus(run.id);
      await logger.flush();
      return { retry: willRetry, retryAfterMs: e instanceof RunError ? e.retryAfterMs : undefined };
    }
    await this.db
      .update(runItems)
      .set({ status: 'succeeded', output: redactor.value(result.output) as object, error: null, errorClass: null, finishedAt: new Date() })
      .where(eq(runItems.id, item.id));
    logger.log('info', `item ${item.idx} done`, { steps: result.steps });
    await this.setRunStatus(run.id);
    await logger.flush();
    return { retry: false };
  }

  private idempotencyStore(recipeId: string, itemId: string): IdempotencyStore {
    return {
      get: async (key) => {
        const [row] = await this.db.select().from(idempotencyKeys).where(eq(idempotencyKeys.key, key));
        return row ? { status: row.status as 'pending' | 'done', answer: row.answer } : null;
      },
      begin: async (key) => {
        await this.db
          .insert(idempotencyKeys)
          .values({ key, recipeId, itemId, status: 'pending' })
          .onConflictDoUpdate({ target: idempotencyKeys.key, set: { itemId, updatedAt: new Date() } });
      },
      complete: async (key, answer) => {
        await this.db.update(idempotencyKeys).set({ status: 'done', answer: (answer ?? null) as object, updatedAt: new Date() }).where(eq(idempotencyKeys.key, key));
      },
    };
  }

  // Schedules ---------------------------------------------------------------

  async addSchedule(recipeId: string, cron: string, items: Record<string, unknown>[], credentialId?: string | null) {
    const id = newId('sch');
    await this.db.insert(schedules).values({ id, recipeId, cron, items, credentialId: credentialId ?? null, nextRunAt: nextCron(cron) });
    await this.engine.addSchedule({ id, cron });
    return id;
  }

  private async fireSchedule(scheduleId: string) {
    const [s] = await this.db.select().from(schedules).where(eq(schedules.id, scheduleId));
    if (!s) return;
    await this.startRun(s.recipeId, s.items as Record<string, unknown>[], { credentialId: s.credentialId ?? undefined, trigger: `cron:${s.id}` });
  }

  /** Prover: replay on item 1 and item 2, check each answer's schema. */
  async prove(recipeId: string, items: Record<string, unknown>[], opts: { credentialId?: string | null; timeoutMs?: number } = {}) {
    const rec = await this.getRecipe(recipeId);
    if (!rec) throw new Error('recipe not found');
    const t0 = Date.now();
    const { runId } = await this.startRun(recipeId, items.slice(0, 2), { credentialId: opts.credentialId, trigger: 'prove' });
    const run = await this.waitRun(runId, opts.timeoutMs ?? 120_000);
    const report = {
      runId,
      version: rec.version,
      passed: run.items.every((i) => i.status === 'succeeded'),
      items: run.items.map((i) => ({ idx: i.idx, status: i.status, error: i.error, errorClass: i.errorClass, output: i.output })),
      ms: Date.now() - t0,
    };
    await this.db
      .update(recipeVersions)
      .set({ proof: report.passed ? 'proven' : 'failed', proofReport: report })
      .where(and(eq(recipeVersions.recipeId, recipeId), eq(recipeVersions.version, rec.version)));
    return report;
  }

  async listRecipes() {
    return this.db.select().from(recipes);
  }

  async runsOf(ids: string[]) {
    return ids.length ? this.db.select().from(runs).where(inArray(runs.id, ids)) : [];
  }
}
