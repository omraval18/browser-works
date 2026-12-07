// Replay runner. Runs one recipe on one item, with no AI:
// request steps via fetch inside the signed-in page, UI steps via ordered
// locators, human steps via the human gate.
import type { Page } from 'playwright';
import type { Checkpoint, HumanStep, Recipe, RequestStep, UiStep } from '../recipe/schema.ts';
import { evalCondition, render, renderDeep, renderUrl, SESSION_MARK, type TemplateScope, TemplateError } from '../recipe/template.ts';
import { validate } from '../recipe/jsonschema.ts';
import { RunError } from './errors.ts';
import { SiteLimiter, backoffMs, parseRetryAfter, sleep } from './ratelimit.ts';
import type { Logger } from '../util/log.ts';
import type { Redactor } from '../redact/redact.ts';
import { resolve as resolveLocator, describeLocator } from '../browser/locators.ts';
import { sha256 } from '../util/crypto.ts';
import type { Model } from '../model/types.ts';
import { heal } from './healer.ts';

export interface HumanRequest {
  kind: HumanStep['human'];
  label: string;
  intent: string;
  field?: HumanStep['field'];
  submit?: HumanStep['submit'];
  timeoutSec?: number;
}

export interface HumanGate {
  /** Open a human step and wait until a person completes it. Throws on cancel or timeout. */
  request(page: Page, req: HumanRequest): Promise<void>;
}

export interface IdempotencyStore {
  get(key: string): Promise<{ status: 'pending' | 'done'; answer: unknown } | null>;
  begin(key: string): Promise<void>;
  complete(key: string, answer: unknown): Promise<void>;
}

export interface LoginHandler {
  /** Sign in on this page. Uses the human gate for secrets and checkpoints. */
  signIn(page: Page): Promise<void>;
  /** True if this URL is the login page. */
  isLoginPage(url: string): boolean;
}

export interface RunContext {
  page: Page;
  recipe: Recipe;
  recipeId: string;
  itemKey: string;
  input: Record<string, unknown>;
  logger: Logger;
  redactor: Redactor;
  limiter: SiteLimiter;
  idem: IdempotencyStore;
  human: HumanGate;
  login: LoginHandler | null;
  model?: Model | null;
  onSchemaChange?(stepId: string, reason: string): Promise<void>;
  onHealed?(stepId: string, fallbackKey: string | null, locator: unknown): Promise<void>;
  /** Max in-step retries for safe calls (GET, or a 429 which was not processed). */
  maxInlineRetries?: number;
}

export interface StepReport {
  id: string;
  kind: string;
  status: 'ok' | 'skipped' | 'fallback' | 'failed';
  ms: number;
  note?: string;
}

export interface ItemResult {
  output: Record<string, unknown>;
  steps: StepReport[];
  answers: TemplateScope['steps'];
}

export const DEFAULT_CHECKPOINTS: Checkpoint[] = [
  { match: { urlIncludes: '/challenge' }, human: 'captcha', label: 'Solve the security check' },
  { match: { urlIncludes: 'captcha' }, human: 'captcha', label: 'Solve the CAPTCHA' },
  { match: { textIncludes: 'prove you are a person' }, human: 'captcha', label: 'Solve the security check' },
  {
    match: { textIncludes: 'one-time code' },
    human: 'otp',
    label: 'One-time code',
    field: { locators: [{ kind: 'css', selector: 'input[autocomplete="one-time-code"]' }, { kind: 'label', text: 'One-time code' }], label: 'One-time code' },
    submit: [{ kind: 'css', selector: 'button[type="submit"]' }],
  },
];

export const BLOCK_TEXT = /automated traffic|unusual traffic|request (was )?blocked|bot detected|are you a robot/i;
export const BLOCK_COOLDOWN_MS = Number(process.env.BW_BLOCK_COOLDOWN_MS ?? 10 * 60_000);

/** Look at the page: block page, checkpoint (CAPTCHA, OTP), or login page. */
export async function checkPage(ctx: RunContext, opts: { allowLogin?: boolean } = {}): Promise<void> {
  const { page, recipe } = ctx;
  const checkpoints = [...recipe.checkpoints, ...DEFAULT_CHECKPOINTS];
  for (let round = 0; round < 6; round++) {
    await page.waitForLoadState('domcontentloaded').catch(() => {});
    const url = page.url();
    const text = (await page.locator('body').innerText({ timeout: 3000 }).catch(() => '')).slice(0, 5000);
    if (BLOCK_TEXT.test(text)) {
      const origin = safeOrigin(url) ?? recipe.site;
      ctx.limiter.block(origin, BLOCK_COOLDOWN_MS, 'block page');
      throw new RunError('blocked', `the site showed a block page at ${ctx.redactor.url(url)}`);
    }
    const cp = checkpoints.find(
      (c) => (c.match.urlIncludes ? url.includes(c.match.urlIncludes) : true) && (c.match.textIncludes ? text.toLowerCase().includes(c.match.textIncludes.toLowerCase()) : true),
    );
    if (cp) {
      ctx.logger.log('info', `checkpoint: ${cp.human}; waiting for a person`, { url: ctx.redactor.url(url) });
      await ctx.human.request(page, { kind: cp.human, label: cp.label ?? cp.human, intent: `Checkpoint on ${new URL(url).pathname}`, field: cp.field, submit: cp.submit });
      await page.waitForLoadState('domcontentloaded').catch(() => {});
      continue;
    }
    if (ctx.login?.isLoginPage(url)) {
      if (opts.allowLogin === false) throw new RunError('session_expired', 'on the login page');
      ctx.logger.log('info', 'session expired or missing; signing in');
      await ctx.login.signIn(page);
      opts = { ...opts, allowLogin: false }; // sign in again only once
      continue;
    }
    return;
  }
  throw new RunError('step_failed', 'page did not settle after checkpoints');
}

function safeOrigin(u: string): string | null {
  try {
    return new URL(u).origin;
  } catch {
    return null;
  }
}

async function ensureOnSite(ctx: RunContext) {
  const origin = safeOrigin(ctx.page.url());
  if (origin !== ctx.recipe.site) {
    await ctx.limiter.take(ctx.recipe.site).catch((e) => {
      throw new RunError('blocked', e.message);
    });
    await ctx.page.goto(ctx.recipe.startUrl, { waitUntil: 'domcontentloaded' });
    await checkPage(ctx);
  }
}

interface FetchResult {
  status: number;
  url: string;
  redirected: boolean;
  contentType: string | null;
  retryAfter: string | null;
  text: string;
}

/** fetch() inside the page. Session values are filled in the page and never leave it. */
async function pageFetch(page: Page, step: RequestStep, recipe: Recipe, url: string, body: string | undefined): Promise<FetchResult> {
  const headers: Record<string, string> = {};
  if (step.headersFrom === 'session') {
    for (const [k, v] of Object.entries(recipe.session.headers)) headers[k] = String(render(v, { input: {}, steps: {} }, { keepSession: true }));
  }
  return page.evaluate(
    async ({ url, method, body, bodyType, headers, origin, sources, mark }) => {
      const read = (key: string): string => {
        const src = (sources as Record<string, any>)[key];
        if (!src) return '';
        if (src.from === 'meta') return document.querySelector(`meta[name="${src.name}"]`)?.getAttribute('content') ?? '';
        if (src.from === 'cookie') {
          for (const part of document.cookie.split(';')) {
            const i = part.indexOf('=');
            if (i > 0 && part.slice(0, i).trim() === src.name) return decodeURIComponent(part.slice(i + 1).trim());
          }
          return '';
        }
        if (src.from === 'localStorage') return localStorage.getItem(src.key) ?? '';
        if (src.from === 'sessionStorage') return sessionStorage.getItem(src.key) ?? '';
        return '';
      };
      const target = new URL(url, location.href);
      // Exact origin only: not merely the same registrable domain.
      const exact = target.origin === origin && location.origin === origin;
      const esc = (v: string, mode: string) => (mode === 'json' ? JSON.stringify(v).slice(1, -1) : mode === 'form' ? encodeURIComponent(v) : v);
      const fill = (s: string, mode = 'raw') =>
        s
          .split(mark)
          .map((part, i) => {
            if (i === 0) return part;
            const end = part.indexOf('\u0000');
            return (exact ? esc(read(part.slice(0, end)), mode) : '') + part.slice(end + 1);
          })
          .join('');
      const h: Record<string, string> = {};
      if (exact) for (const [k, v] of Object.entries(headers)) h[k] = fill(v);
      if (bodyType === 'json') h['content-type'] = 'application/json';
      if (bodyType === 'form') h['content-type'] = 'application/x-www-form-urlencoded';
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 30000);
      try {
        const r = await fetch(target.toString(), { method, headers: h, body: body === undefined ? undefined : fill(body, bodyType), credentials: exact ? 'same-origin' : 'omit', signal: ctl.signal });
        const text = await r.text();
        return { status: r.status, url: r.url, redirected: r.redirected, contentType: r.headers.get('content-type'), retryAfter: r.headers.get('retry-after'), text };
      } catch (e) {
        return { status: 0, url: target.toString(), redirected: false, contentType: null, retryAfter: null, text: String(e) };
      } finally {
        clearTimeout(timer);
      }
    },
    { url, method: step.method, body, bodyType: step.body.type, headers, origin: step.origin, sources: recipe.session.sources, mark: SESSION_MARK },
  );
}

const MARK_RE = /\u0000bw-session:\w+\u0000/g;
/** Encode the parts of a string that are not session markers. */
function encodeAroundMarkers(s: string, enc: (x: string) => string): string {
  let out = '';
  let last = 0;
  for (const m of s.matchAll(MARK_RE)) {
    out += enc(s.slice(last, m.index)) + m[0];
    last = m.index! + m[0].length;
  }
  return out + enc(s.slice(last));
}

function bodyString(step: RequestStep, scope: TemplateScope): string | undefined {
  const b = step.body;
  if (b.type === 'none') return undefined;
  // JSON.stringify escapes NUL as \u0000: turn markers back into raw NULs.
  if (b.type === 'json') return JSON.stringify(renderDeep(b.value, scope, { keepSession: true })).replace(/\\u0000/g, '\u0000');
  if (b.type === 'form')
    return b.value.map(([k, v]) => `${encodeURIComponent(k)}=${encodeAroundMarkers(String(render(v, scope, { keepSession: true })), encodeURIComponent)}`).join('&');
  return String(render(b.value, scope, { keepSession: true }));
}

/** Run one HTTP call with rate limiting, 429 handling and classification. */
async function callOnce(ctx: RunContext, step: RequestStep, url: string, body: string | undefined): Promise<{ status: number; answer: unknown; text: string }> {
  const maxInline = ctx.maxInlineRetries ?? 3;
  for (let attempt = 0; ; attempt++) {
    try {
      await ctx.limiter.take(step.origin);
    } catch (e) {
      throw new RunError('blocked', (e as Error).message);
    }
    const t0 = Date.now();
    const r = await pageFetch(ctx.page, step, ctx.recipe, url, body);
    ctx.logger.log('debug', `${step.method} ${ctx.redactor.url(r.url || url)} -> ${r.status}`, { step: step.id, ms: Date.now() - t0 });
    if (r.status === 429) {
      // 429 means the server did not process the call, so a retry is safe even for a write.
      const wait = parseRetryAfter(r.retryAfter) ?? backoffMs(attempt);
      ctx.limiter.pause(step.origin, wait);
      if (attempt < maxInline && wait <= 30_000) {
        ctx.logger.log('warn', `rate limited; waiting ${wait} ms`, { step: step.id });
        await sleep(wait);
        continue;
      }
      throw new RunError('rate_limited', `rate limited on ${step.id}`, true, wait);
    }
    if (r.status === 0 || r.status >= 500) {
      if (!step.sensitive && attempt < maxInline) {
        const wait = backoffMs(attempt);
        ctx.logger.log('warn', `transient ${r.status || 'network error'}; retry in ${wait} ms`, { step: step.id });
        await sleep(wait);
        continue;
      }
      // Never re-run a write blindly: the item retry re-checks the duplicate guard first.
      throw new RunError('transient', `${step.id}: ${r.status || 'network error'}`, true);
    }
    const isHtml = (r.contentType ?? '').includes('html');
    if (r.status === 403 && (BLOCK_TEXT.test(r.text) || /"error"\s*:\s*"blocked"/.test(r.text))) {
      ctx.limiter.block(step.origin, BLOCK_COOLDOWN_MS, 'blocked response');
      throw new RunError('blocked', `${step.id}: the site blocked the request`);
    }
    if (r.status === 401 || r.status === 403 || (isHtml && ctx.login?.isLoginPage(r.url))) {
      throw new RunError('session_expired', `${step.id}: ${r.status}`);
    }
    let answer: unknown = r.text;
    if ((r.contentType ?? '').includes('json') || /^\s*[[{]/.test(r.text)) {
      try {
        answer = JSON.parse(r.text);
      } catch {
        /* keep text */
      }
    }
    return { status: r.status, answer, text: r.text };
  }
}

async function runRequest(ctx: RunContext, step: RequestStep, scope: TemplateScope): Promise<unknown> {
  const baseUrl = renderUrl(step.url, scope);
  const body = bodyString(step, scope);
  const check = (status: number, answer: unknown) => {
    if (!step.expect.status.includes(status)) {
      // A write endpoint that is gone or now rejects the recorded shape: the API changed, nothing was written.
      if (step.sensitive && [400, 404, 405, 410, 422].includes(status)) throw new RunError('schema_change', `${step.id}: status ${status}, expected ${step.expect.status.join('/')}`, false, undefined, false);
      throw new RunError('step_failed', `${step.id}: status ${status}, expected ${step.expect.status.join('/')}`);
    }
    if (step.expect.schema) {
      const v = validate(step.expect.schema, answer);
      if (!v.ok) throw new RunError('schema_change', `${step.id}: answer does not match the recorded schema (${v.error})`, false, undefined, step.sensitive ? status < 300 : undefined);
    }
  };
  if (!step.paginate) {
    const r = await callOnce(ctx, step, baseUrl, body);
    check(r.status, r.answer);
    return r.answer;
  }
  const p = step.paginate;
  const all: unknown[] = [];
  let last: Record<string, unknown> = {};
  for (let page = 1; page <= p.maxPages; page++) {
    const u = new URL(baseUrl);
    u.searchParams.set(p.param, String(page));
    const r = await callOnce(ctx, step, u.toString(), body);
    check(r.status, r.answer);
    last = (r.answer ?? {}) as Record<string, unknown>;
    const items = (p.itemsPath ? last[p.itemsPath] : last) as unknown[];
    if (!Array.isArray(items)) throw new RunError('schema_change', `${step.id}: no list at ${p.itemsPath}`);
    all.push(...items);
    const totalPages = p.totalPagesPath ? Number(last[p.totalPagesPath]) : undefined;
    if (items.length === 0 || (totalPages !== undefined && page >= totalPages)) break;
  }
  return p.itemsPath ? { ...last, [p.itemsPath]: all } : all;
}

async function runUi(ctx: RunContext, step: UiStep, scope: TemplateScope, fallbackKey: string | null): Promise<void> {
  const { page } = ctx;
  if (step.action === 'goto') {
    const url = String(render(step.url ?? ctx.recipe.startUrl, scope));
    await ctx.limiter.take(new URL(url, ctx.recipe.site).origin).catch((e) => {
      throw new RunError('blocked', e.message);
    });
    await page.goto(new URL(url, ctx.recipe.site).toString(), { waitUntil: 'domcontentloaded' });
    await checkPage(ctx);
    return;
  }
  let found = await resolveLocator(page, step.locators);
  if (!found) {
    if (step.sensitive || !ctx.model) throw new RunError('no_locator', `${step.id}: no locator matched (${step.locators.map(describeLocator).join(', ')})`);
    // Healer: one model call. Adds a locator, never replaces.
    const healed = await heal(ctx.model, page, step, ctx.redactor);
    if (!healed) throw new RunError('no_locator', `${step.id}: no locator matched and the healer found none`);
    step.locators.push(healed);
    ctx.logger.log('warn', `healed locator for ${step.id}: ${describeLocator(healed)}`);
    await ctx.onHealed?.(step.id, fallbackKey, healed);
    found = await resolveLocator(page, [healed]);
    if (!found) throw new RunError('no_locator', `${step.id}: healed locator did not match`);
  }
  const value = step.value === undefined ? undefined : String(render(step.value, scope));
  switch (step.action) {
    case 'click':
      await found.loc.click();
      break;
    case 'fill':
      await found.loc.fill(value ?? '');
      break;
    case 'press':
      await found.loc.press(step.key ?? 'Enter');
      break;
    case 'select':
      await found.loc.selectOption(value ?? '');
      break;
    case 'check':
      await found.loc.check();
      break;
    case 'waitFor':
      break;
  }
  await page.waitForLoadState('domcontentloaded').catch(() => {});
}

async function runHuman(ctx: RunContext, step: HumanStep) {
  await ctx.human.request(ctx.page, { kind: step.human, label: step.field?.label ?? step.intent, intent: step.intent, field: step.field, submit: step.submit, timeoutSec: step.timeoutSec });
  await checkPage(ctx);
}

/** Run a recipe on one item. */
export async function runItem(ctx: RunContext): Promise<ItemResult> {
  const { recipe } = ctx;
  if (recipe.rateLimit) ctx.limiter.configure(recipe.site, recipe.rateLimit.rps, recipe.rateLimit.burst);
  const scope: TemplateScope = { input: ctx.input, steps: {}, run: { itemKey: ctx.itemKey } };
  const reports: StepReport[] = [];
  await ensureOnSite(ctx);
  let relogged = false;

  for (const step of recipe.steps) {
    const t0 = Date.now();
    const report: StepReport = { id: step.id, kind: step.kind, status: 'ok', ms: 0 };
    reports.push(report);
    try {
      if (step.kind === 'request' && step.skipIf) {
        const c = evalCondition(step.skipIf, scope);
        if (c.ok) {
          // A skipped write's answer is the record that already exists.
          scope.steps[step.id] = { answer: c.match ?? null, skipped: true };
          report.status = 'skipped';
          report.note = 'duplicate guard: record exists';
          ctx.logger.log('info', `skip ${step.id}: duplicate guard matched`);
          continue;
        }
      }
      if (step.kind === 'request') {
        let idemKey: string | null = null;
        if (step.sensitive && step.idempotencyKey) {
          idemKey = sha256(`${ctx.recipeId}|${render(step.idempotencyKey, scope, { strict: false })}`);
          const prev = await ctx.idem.get(idemKey);
          if (prev?.status === 'done') {
            scope.steps[step.id] = { answer: prev.answer, skipped: true };
            report.status = 'skipped';
            report.note = 'idempotency key: already done';
            continue;
          }
          if (prev?.status === 'pending' && !step.skipIf) {
            throw new RunError('unknown_write_state', `${step.id}: an earlier attempt may have written; no read-check to confirm`);
          }
          await ctx.idem.begin(idemKey);
        }
        let answer: unknown;
        for (;;) {
          try {
            answer = await runRequest(ctx, step, scope);
            break;
          } catch (e) {
            if (e instanceof RunError && e.cls === 'session_expired' && !relogged && ctx.login) {
              relogged = true;
              ctx.logger.log('warn', `session expired at ${step.id}; signing in again (once)`);
              await ctx.page.goto(recipe.startUrl, { waitUntil: 'domcontentloaded' });
              await checkPage(ctx);
              if (!ctx.login.isLoginPage(ctx.page.url())) {
                // checkPage did not land on the login page: force a sign-in.
                await ctx.login.signIn(ctx.page);
                await ctx.page.goto(recipe.startUrl, { waitUntil: 'domcontentloaded' });
                await checkPage(ctx, { allowLogin: false });
              }
              continue;
            }
            if (e instanceof RunError && e.cls === 'schema_change') {
              await ctx.onSchemaChange?.(step.id, e.message);
              // Read back through the duplicate guard: did the record get written?
              const readBack = async (): Promise<unknown> => {
                if (!step.verifyWith || !step.skipIf) return undefined;
                const read = recipe.steps.find((s) => s.id === step.verifyWith);
                if (read?.kind !== 'request') return undefined;
                scope.steps[read.id] = { answer: await runRequest(ctx, read, scope).catch(() => undefined) };
                const c = evalCondition(step.skipIf, scope);
                return c.ok ? c.match : undefined;
              };
              if (step.sensitive) {
                const existing = await readBack();
                if (existing !== undefined) {
                  // The write happened (only its answer changed). Never write twice.
                  ctx.logger.log('warn', `schema change at ${step.id}, but the record exists; using the read-back`);
                  report.status = 'fallback';
                  answer = existing;
                  break;
                }
                if (e.applied) throw new RunError('unknown_write_state', `${step.id}: the write answered 2xx with a new shape and no read-back found the record`);
              }
              const fb = step.fallback ? recipe.ui.fallbacks[step.fallback] : undefined;
              if (!fb) throw e;
              ctx.logger.log('warn', `schema change at ${step.id}; trying the UI fallback`);
              for (const u of fb) {
                if (u.kind === 'ui') await runUi(ctx, u, scope, step.fallback!);
                else await runHuman(ctx, u);
              }
              report.status = 'fallback';
              answer = await readBack();
              break;
            }
            throw e;
          }
        }
        scope.steps[step.id] = { answer };
        if (idemKey) await ctx.idem.complete(idemKey, ctx.redactor.value(answer));
      } else if (step.kind === 'ui') {
        await runUi(ctx, step, scope, null);
      } else {
        await runHuman(ctx, step);
      }
    } catch (e) {
      report.status = 'failed';
      report.note = e instanceof Error ? ctx.redactor.string(e.message) : String(e);
      report.ms = Date.now() - t0;
      if (e instanceof TemplateError) throw new RunError('bad_output', e.message);
      throw e;
    }
    report.ms = Date.now() - t0;
  }

  // Outputs. Never return guessed data: a missing value stops the item.
  const output: Record<string, unknown> = {};
  for (const [k, tpl] of Object.entries(recipe.outputs)) {
    let v: unknown;
    try {
      v = render(tpl, scope);
    } catch (e) {
      throw new RunError('bad_output', `output ${k}: ${(e as Error).message}`);
    }
    if (v === undefined || v === null) throw new RunError('bad_output', `output ${k} is empty`);
    output[k] = v;
  }
  return { output, steps: reports, answers: scope.steps };
}
