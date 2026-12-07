// e2e: capture scripted runs on the mock CRM -> compile -> prove on 2 items ->
// 10-item batch through the in-process engine (concurrency 1 per login) ->
// correct outputs, and no duplicate contacts on a re-run.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { setup, addDemoLogin, listContactsScript, createContactScript, json, type Env } from './helpers.ts';
import { explore } from '../../src/explore/explorer.ts';
import { compile } from '../../src/compile/compiler.ts';
import type { Recipe } from '../../src/recipe/schema.ts';

let env: Env;
const metrics: Record<string, unknown> = {};

beforeAll(async () => {
  env = await setup();
  await addDemoLogin(env);
});
afterAll(async () => {
  fs.mkdirSync('test-output', { recursive: true });
  fs.writeFileSync(path.join('test-output', 'pipeline-metrics.json'), JSON.stringify(metrics, null, 2));
  await env?.close();
});

describe('list contacts updated since a date', () => {
  let recipeId: string;
  let recipe: Recipe;

  it('captures, compiles and proves', async () => {
    const { capture } = await explore(env.app, {
      task: 'List contacts updated since a date',
      site: env.crm.url,
      startUrl: `${env.crm.url}/contacts`,
      credentialId: 'cred_demo',
      driver: 'scripted',
      script: listContactsScript('2026-04-01'),
    });
    expect(capture.calls.length).toBeGreaterThan(3);
    // The capture is redacted: no raw CSRF token, cookie or JWT.
    const text = JSON.stringify(capture);
    expect(text).toContain('[REDACTED:csrf]');
    expect(text).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}\./);
    expect(capture.sessionSources['x-csrf-token']).toEqual({ from: 'meta', name: 'csrf-token' });

    const res = await compile(capture, { name: 'list-contacts', login: 'cred_demo' });
    recipe = res.recipe;
    metrics.listLinkedPct = res.match.stats.linkedPct;
    metrics.listMatch = res.match.stats;
    expect(recipe.inputs.map((i) => i.name)).toEqual(['updatedSince']);
    expect(recipe.steps).toHaveLength(1);
    const step = recipe.steps[0];
    expect(step.kind).toBe('request');
    if (step.kind !== 'request') return;
    expect(step.method).toBe('GET');
    expect(step.url).toContain('updatedSince={{input.updatedSince}}');
    expect(step.paginate?.param).toBe('page');
    expect(recipe.session.headers['x-csrf-token']).toBe('{{session.csrf}}');
    expect(JSON.stringify(recipe)).not.toMatch(/demo-pass/);

    ({ id: recipeId } = await env.app.saveRecipe(recipe));
    const t0 = Date.now();
    const proof = await env.app.prove(recipeId, [{ updatedSince: '2026-04-01' }, { updatedSince: '2026-08-01' }]);
    metrics.listProveMs = Date.now() - t0;
    expect(proof.passed, JSON.stringify(proof.items)).toBe(true);
    const expected = (d: string) => env.crm.state.contacts.filter((c) => Date.parse(c.updatedAt) >= Date.parse(d)).length;
    expect((proof.items[0].output as any).count).toBe(expected('2026-04-01'));
    expect((proof.items[1].output as any).count).toBe(expected('2026-08-01'));
    metrics.listReplayItem2 = proof.items[1].status;
  });

  it('runs a 10-item batch through the API', async () => {
    const dates = Array.from({ length: 10 }, (_, i) => `2026-${String((i % 9) + 1).padStart(2, '0')}-15`);
    const r = await json(`${env.api.url}/recipes/${recipeId}/runs`, { method: 'POST', body: JSON.stringify({ items: dates.map((d) => ({ updatedSince: d })) }) });
    expect(r.status).toBe(202);
    const run = await env.app.waitRun(r.body.runId, 120_000);
    expect(run.status).toBe('succeeded');
    for (const item of run.items) {
      const d = (item.input as any).updatedSince;
      const want = env.crm.state.contacts.filter((c) => Date.parse(c.updatedAt) >= Date.parse(d)).map((c) => c.id);
      expect((item.output as any).items.map((c: any) => c.id)).toEqual(want);
    }
  });
});

describe('create contact if the email is not present', () => {
  let recipeId: string;

  it('captures, compiles with a duplicate guard, and proves', async () => {
    const { capture } = await explore(env.app, {
      task: 'Create a contact if the email is not present',
      site: env.crm.url,
      startUrl: `${env.crm.url}/contacts`,
      credentialId: 'cred_demo',
      driver: 'scripted',
      script: createContactScript({ name: 'Rosalind Franklin', email: 'rosalind@example.org', company: 'Kings' }),
    });
    const res = await compile(capture, { name: 'create-contact', login: 'cred_demo' });
    metrics.createLinkedPct = res.match.stats.linkedPct;
    metrics.createMatch = res.match.stats;
    const r = res.recipe;
    expect(r.inputs.map((i) => i.name).sort()).toEqual(['company', 'email', 'name']);
    expect(r.steps.map((s) => s.id)).toEqual(['find', 'create']);
    const create = r.steps[1];
    if (create.kind !== 'request') throw new Error('expected request');
    expect(create.sensitive).toBe(true);
    expect(create.skipIf).toEqual({ left: '{{steps.find.answer.items}}', op: 'some', where: { path: 'email', equals: '{{input.email}}' } });
    expect(create.idempotencyKey).toBeTruthy();
    expect(create.body).toEqual({ type: 'json', value: { name: '{{input.name}}', email: '{{input.email}}', company: '{{input.company}}' } });
    expect(r.outputs).toEqual({ id: '{{steps.create.answer.id}}' });
    expect(r.ui.fallbacks.create?.length).toBeGreaterThan(2);

    ({ id: recipeId } = await env.app.saveRecipe(r));
    const before = env.crm.state.contacts.length;
    const proof = await env.app.prove(recipeId, [
      { name: 'Rosalind Franklin', email: 'rosalind@example.org', company: 'Kings' }, // exists now: guard skips
      { name: 'Katherine Johnson', email: 'katherine@example.org', company: 'NASA' },
    ]);
    expect(proof.passed, JSON.stringify(proof.items)).toBe(true);
    expect(env.crm.state.contacts.length).toBe(before + 1);
    const rosalind = env.crm.state.contacts.find((c) => c.email === 'rosalind@example.org')!;
    expect((proof.items[0].output as any).id).toBe(rosalind.id);
  });

  it('runs 10 items with concurrency 1 per login, and a re-run makes no duplicates', async () => {
    const items = Array.from({ length: 10 }, (_, i) => ({ name: `Batch Person ${i}`, email: `batch${i}@example.net`, company: 'Batch Co' }));
    const before = env.crm.state.contacts.length;
    const t0 = Date.now();
    const { runId } = await env.app.startRun(recipeId, items);
    const run = await env.app.waitRun(runId, 180_000);
    const ms = Date.now() - t0;
    expect(run.status, JSON.stringify(run.items.map((i) => i.error))).toBe('succeeded');
    expect(env.crm.state.contacts.length).toBe(before + 10);
    for (const item of run.items) {
      const c = env.crm.state.contacts.find((x) => x.email === (item.input as any).email)!;
      expect((item.output as any).id).toBe(c.id);
    }
    // Concurrency 1 per login: item time windows never overlap.
    const spans = run.items.map((i) => [new Date(i.startedAt!).getTime(), new Date(i.finishedAt!).getTime()]).sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < spans.length; i++) expect(spans[i][0]).toBeGreaterThanOrEqual(spans[i - 1][1]);
    metrics.batchMs = ms;
    metrics.msPerItem = Math.round(spans.reduce((s, [a, b]) => s + (b - a), 0) / spans.length);

    // Re-run the same 10 items: no new contacts, same ids.
    const { runId: rerun } = await env.app.startRun(recipeId, items);
    const run2 = await env.app.waitRun(rerun, 180_000);
    expect(run2.status).toBe('succeeded');
    expect(env.crm.state.contacts.length).toBe(before + 10);
    expect(run2.items.map((i) => (i.output as any).id)).toEqual(run.items.map((i) => (i.output as any).id));
    const emails = env.crm.state.contacts.map((c) => c.email);
    expect(new Set(emails).size).toBe(emails.length);
  });
});
