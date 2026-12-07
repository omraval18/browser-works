// Demo: the whole loop on the mock CRM, with no AI (scripted driver).
// 1. record two tasks once, 2. compile recipes, 3. prove on 2 items,
// 4. run a 10-item batch, 5. re-run it (no duplicates), 6. print numbers.
// Uses DATABASE_URL if set, else PGlite in memory. Set BW_DEMO_KEEP=1 to keep
// the API and viewer running at the end.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { startMockCrm } from '@bw/mock-crm';
import { BrowserWorks, startServer, explore, compile, modelFromEnv } from '@bw/core';
import type { BrowserTools } from '../packages/core/src/explore/tools.ts';

process.env.BW_SECRET_KEY ??= randomBytes(32).toString('hex');
const dataDir = path.resolve(process.env.BW_DATA_DIR ?? '.data/demo');
fs.rmSync(dataDir, { recursive: true, force: true });

const log = (s: string) => console.log(`[demo] ${s}`);
const crm = await startMockCrm({}, Number(process.env.MOCK_CRM_PORT ?? 0));
const app = await new BrowserWorks({ dataDir, resetDb: !!process.env.DATABASE_URL, model: modelFromEnv() }).init();
const api = await startServer(app, Number(process.env.PORT ?? 0));
log(`mock CRM ${crm.url}, API ${api.url}, engine ${app.engine.name}, db ${app.dbh.kind}`);

await app.addCredential({ id: 'cred_demo', site: crm.url, username: 'demo', loginUrl: `${crm.url}/login`, secret: 'demo-pass', saveSecret: true });

const listScript = async (t: BrowserTools) => {
  await t.goto('/contacts');
  await t.fill(await t.ref('textbox', 'Updated since'), '2026-04-01');
  await t.click(await t.ref('button', 'Apply'));
  await t.click(await t.ref('button', 'Next'));
};
const createScript = async (t: BrowserTools) => {
  await t.goto('/contacts');
  const s = await t.ref('searchbox', 'Search');
  await t.fill(s, 'demo.person@example.org');
  await t.press(s, 'Enter');
  await t.page.waitForTimeout(300);
  await t.click(await t.ref('link', 'New contact'));
  await t.fill(await t.ref('textbox', 'Name'), 'Demo Person');
  await t.fill(await t.ref('textbox', 'Email'), 'demo.person@example.org');
  await t.fill(await t.ref('textbox', 'Company'), 'Demo Co');
  await t.click(await t.ref('button', 'Save'));
  await t.page.getByText(/Saved contact/).waitFor();
};

const report: Record<string, unknown> = {};
for (const [name, task, script, items] of [
  ['list-contacts', 'List contacts updated since a date', listScript, [{ updatedSince: '2026-04-01' }, { updatedSince: '2026-08-01' }]],
  ['create-contact', 'Create a contact if the email is not present', createScript, [{ name: 'Demo Person', email: 'demo.person@example.org', company: 'Demo Co' }, { name: 'Second Person', email: 'second@example.org', company: 'Two' }]],
] as const) {
  const t0 = Date.now();
  const { capture } = await explore(app, { task, site: crm.url, startUrl: `${crm.url}/contacts`, credentialId: 'cred_demo', driver: 'scripted', script });
  const recordMs = Date.now() - t0;
  const res = await compile(capture, { name, login: 'cred_demo', model: app.model });
  const { id } = await app.saveRecipe(res.recipe);
  const proof = await app.prove(id, items as unknown as Record<string, unknown>[]);
  log(`${name}: ${capture.calls.length} calls captured, ${res.timeline.dropped.length} dropped as noise, steps [${res.recipe.steps.map((s) => s.id).join(', ')}], fields linked by code ${res.stats.linkedPct}%, prove ${proof.passed ? 'PASSED' : 'FAILED'} (item 2: ${proof.items[1]?.status})`);
  report[name] = { recipeId: id, recordMs, captured: capture.calls.length, dropped: res.timeline.dropped.length, compiledBy: res.compiledBy, fields: res.stats, prove: proof };
}

const createId = (report['create-contact'] as { recipeId: string }).recipeId;
const batch = Array.from({ length: 10 }, (_, i) => ({ name: `Batch ${i}`, email: `batch${i}@example.net`, company: 'Batch Co' }));
const before = crm.state.contacts.length;
let t0 = Date.now();
const { runId, viewerToken } = await app.startRun(createId, batch);
log(`batch run ${runId}; live view: ${api.url}/viewer/${runId}#token=${viewerToken}`);
const run = await app.waitRun(runId, 300_000);
const batchMs = Date.now() - t0;
const perItem = run.items.map((i) => new Date(i.finishedAt!).getTime() - new Date(i.startedAt!).getTime());
log(`batch: ${run.status}, ${crm.state.contacts.length - before} contacts created, ${batchMs} ms total, ${Math.round(perItem.reduce((a, b) => a + b, 0) / perItem.length)} ms per item`);
t0 = Date.now();
const rerun = await app.waitRun((await app.startRun(createId, batch)).runId, 300_000);
log(`re-run: ${rerun.status}, new contacts: ${crm.state.contacts.length - before - 10} (expected 0), ${Date.now() - t0} ms`);

report.batch = { status: run.status, created: crm.state.contacts.length - before, batchMs, msPerItem: Math.round(perItem.reduce((a, b) => a + b, 0) / perItem.length) };
report.rerun = { status: rerun.status, duplicates: crm.state.contacts.length - before - 10 };
fs.writeFileSync(path.join(app.outDir, 'demo-report.json'), JSON.stringify(report, null, 2));
log(`report: ${path.join(app.outDir, 'demo-report.json')}`);

if (process.env.BW_DEMO_KEEP === '1') {
  log('BW_DEMO_KEEP=1: API, viewer and mock CRM keep running. Ctrl+C to stop.');
} else {
  await api.close();
  await app.close();
  await crm.close();
}
