// e2e: failure classes and sites that push back. Rate limits (429 with
// Retry-After), transient 5xx, bot block pages, schema changes, expired sessions.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { setup, addDemoLogin, listContactsScript, createContactScript, type Env } from './helpers.ts';
import { explore } from '../../src/explore/explorer.ts';
import { compile } from '../../src/compile/compiler.ts';
import { recipes } from '../../src/db/schema.ts';

let env: Env;
let listId: string;
let createId: string;

beforeAll(async () => {
  env = await setup();
  await addDemoLogin(env);
  const a = await explore(env.app, { task: 'List contacts updated since a date', site: env.crm.url, startUrl: `${env.crm.url}/contacts`, credentialId: 'cred_demo', driver: 'scripted', script: listContactsScript('2026-03-01') });
  ({ id: listId } = await env.app.saveRecipe((await compile(a.capture, { name: 'list', login: 'cred_demo' })).recipe));
  const b = await explore(env.app, { task: 'Create a contact if missing', site: env.crm.url, startUrl: `${env.crm.url}/contacts`, credentialId: 'cred_demo', driver: 'scripted', script: createContactScript({ name: 'Emmy Noether', email: 'emmy@example.org', company: 'Erlangen' }) });
  ({ id: createId } = await env.app.saveRecipe((await compile(b.capture, { name: 'create', login: 'cred_demo' })).recipe));
});
afterAll(async () => env?.close());
afterEach(() => {
  env.crm.configure({ rateLimitMax: 0, fail5xx: 0, botBlock: false, schemaV2: false, failNextCreate: 0, createAnswerV2: false, apiV2Only: false });
  env.app.limiter.unblock(new URL(env.crm.url).origin);
});

const count = (d: string) => env.crm.state.contacts.filter((c) => Date.parse(c.updatedAt) >= Date.parse(d)).length;

describe('rate limits', () => {
  it('honors 429 Retry-After, pauses the site, and still returns correct data', async () => {
    env.crm.configure({ rateLimitMax: 2, rateLimitWindowMs: 1000, retryAfterSec: 1 });
    const before = env.crm.state.rateHits;
    const { runId } = await env.app.startRun(listId, [{ updatedSince: '2026-01-01' }, { updatedSince: '2026-02-01' }, { updatedSince: '2026-03-01' }]);
    const run = await env.app.waitRun(runId, 120_000);
    expect(run.status, JSON.stringify(run.items.map((i) => i.error))).toBe('succeeded');
    expect(env.crm.state.rateHits).toBeGreaterThan(before);
    expect(run.logs.some((l) => l.msg.includes('rate limited'))).toBe(true);
    expect((run.items[0].output as any).count).toBe(count('2026-01-01'));
  });

  it('a recipe rate limit spaces calls so the site never says 429', async () => {
    const rec = (await env.app.getRecipe(listId))!.recipe;
    const { id } = await env.app.saveRecipe({ ...rec, rateLimit: { rps: 1.5, burst: 1 } });
    env.crm.configure({ rateLimitMax: 2, rateLimitWindowMs: 1000 });
    await new Promise((r) => setTimeout(r, 1100)); // let the last window pass
    const before = env.crm.state.rateHits;
    const { runId } = await env.app.startRun(id, [{ updatedSince: '2026-06-01' }]);
    const run = await env.app.waitRun(runId, 120_000);
    expect(run.status).toBe('succeeded');
    expect(env.crm.state.rateHits).toBe(before);
    env.app.limiter.configure(new URL(env.crm.url).origin, 50, 50);
  });
});

describe('transient errors', () => {
  it('retries a read after 503 with backoff', async () => {
    env.crm.configure({ fail5xx: 2 });
    const { runId } = await env.app.startRun(listId, [{ updatedSince: '2026-09-01' }]);
    const run = await env.app.waitRun(runId);
    expect(run.status).toBe('succeeded');
    expect(run.logs.some((l) => l.msg.includes('transient 503'))).toBe(true);
  });

  it('never re-runs a write blindly: the item retries and the duplicate guard prevents a second contact', async () => {
    // The search succeeds, then the POST gets 503 (not applied). The engine retries the item.
    const before = env.crm.state.contacts.length;
    env.crm.configure({ failNextCreate: 1 });
    const { runId } = await env.app.startRun(createId, [{ name: 'Retry Person', email: 'retry@example.org', company: 'R' }]);
    const run = await env.app.waitRun(runId, 60_000);
    expect(run.status, JSON.stringify(run.items)).toBe('succeeded');
    expect(run.items[0].attempts).toBe(2);
    expect(env.crm.state.contacts.length).toBe(before + 1);
  });
});

describe('bot blocks', () => {
  it('stops on a block page, marks items blocked, and stops sending traffic to the site', async () => {
    env.crm.configure({ botBlock: true });
    const calls0 = env.crm.state.apiCalls;
    const { runId } = await env.app.startRun(listId, [{ updatedSince: '2026-01-01' }, { updatedSince: '2026-02-01' }, { updatedSince: '2026-03-01' }]);
    const run = await env.app.waitRun(runId);
    expect(run.status).toBe('blocked');
    expect(run.items.every((i) => i.status === 'blocked')).toBe(true);
    expect(run.items.every((i) => i.attempts === 1)).toBe(true); // no retries against a block
    expect(env.crm.state.apiCalls).toBe(calls0); // blocked API calls are not counted as served
    expect(env.app.limiter.blocked(new URL(env.crm.url).origin)).toBeTruthy();
  });
});

describe('schema change', () => {
  it('stops the item, marks the recipe needs_rerecord, and never returns guessed data', async () => {
    env.crm.configure({ schemaV2: true });
    const { runId } = await env.app.startRun(listId, [{ updatedSince: '2026-01-01' }]);
    const run = await env.app.waitRun(runId);
    expect(run.items[0].status).toBe('failed');
    expect(run.items[0].errorClass).toBe('schema_change');
    expect(run.items[0].output).toBeNull();
    const [r] = await env.app.db.select().from(recipes).where(eq(recipes.id, listId));
    expect(r.status).toBe('needs_rerecord');
  });

  it('a write with a UI fallback finishes through the UI and reads back the record', async () => {
    env.crm.configure({ schemaV2: false });
    // Break only the create answer shape.
    env.crm.configure({ createAnswerV2: true });
    const before = env.crm.state.contacts.length;
    const { runId } = await env.app.startRun(createId, [{ name: 'Fallback Person', email: 'fallback@example.org', company: 'F' }]);
    const run = await env.app.waitRun(runId, 60_000);
    // The POST created the contact but its answer changed shape. The runner must not create a second
    // contact through the UI: it re-checks the duplicate guard before the fallback.
    expect(env.crm.state.contacts.length - before).toBe(1);
    expect(run.items[0].status, JSON.stringify(run.items[0])).toBe('succeeded');
    const c = env.crm.state.contacts.find((x) => x.email === 'fallback@example.org')!;
    expect((run.items[0].output as any).id).toBe(c.id);
  });
});

describe('API moved', () => {
  it('a write whose endpoint is gone (410) runs the UI fallback, then reads the record back', async () => {
    env.crm.configure({ apiV2Only: true });
    const before = env.crm.state.contacts.length;
    const { runId } = await env.app.startRun(createId, [{ name: 'Ui Fallback', email: 'ui-fallback@example.org', company: 'UI' }]);
    const run = await env.app.waitRun(runId, 60_000);
    expect(run.items[0].status, JSON.stringify(run.items[0])).toBe('succeeded');
    expect(run.logs.some((l) => l.msg.includes('UI fallback'))).toBe(true);
    expect(env.crm.state.contacts.length - before).toBe(1);
    const c = env.crm.state.contacts.find((x) => x.email === 'ui-fallback@example.org')!;
    expect((run.items[0].output as any).id).toBe(c.id);
  });
});

describe('session expired', () => {
  it('signs in again once and finishes', async () => {
    await env.app.waitRun((await env.app.startRun(listId, [{ updatedSince: '2026-01-01' }])).runId);
    await fetch(`${env.crm.url}/__admin/expire-sessions`, { method: 'POST' });
    const { runId } = await env.app.startRun(listId, [{ updatedSince: '2026-04-01' }]);
    const run = await env.app.waitRun(runId);
    expect(run.status, JSON.stringify(run.items.map((i) => i.error))).toBe('succeeded');
    expect(run.logs.some((l) => /sign/i.test(l.msg))).toBe(true);
  });
});
