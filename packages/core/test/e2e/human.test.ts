// e2e: human steps (CAPTCHA through the live view, secure input for a
// password and a one-time code), leak checks, and the screencast.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import WebSocket from 'ws';
import { setup, addDemoLogin, createContactScript, listContactsScript, json, grepDir, type Env } from './helpers.ts';
import { explore } from '../../src/explore/explorer.ts';
import { compile } from '../../src/compile/compiler.ts';

let env: Env;
let createRecipeId: string;

beforeAll(async () => {
  env = await setup();
  await addDemoLogin(env);
  const { capture } = await explore(env.app, {
    task: 'Create a contact if the email is not present',
    site: env.crm.url,
    startUrl: `${env.crm.url}/contacts`,
    credentialId: 'cred_demo',
    driver: 'scripted',
    script: createContactScript({ name: 'Mary Somerville', email: 'mary@example.org', company: 'RAS' }),
  });
  ({ id: createRecipeId } = await env.app.saveRecipe((await compile(capture, { name: 'create-contact', login: 'cred_demo' })).recipe));
});
afterAll(async () => env?.close());

function connect(url: string): Promise<{ ws: WebSocket; messages: any[]; next(pred: (m: any) => boolean, ms?: number): Promise<any> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages: any[] = [];
    const waiters: { pred: (m: any) => boolean; resolve: (m: any) => void }[] = [];
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw));
      messages.push(m);
      for (const w of [...waiters]) if (w.pred(m)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(m);
      }
    });
    ws.on('open', () =>
      resolve({
        ws,
        messages,
        next: (pred, ms = 10_000) =>
          new Promise((res, rej) => {
            const hit = messages.find(pred);
            if (hit) return res(hit);
            const t = setTimeout(() => rej(new Error('timeout waiting for ws message')), ms);
            waiters.push({ pred, resolve: (m) => (clearTimeout(t), res(m)) });
          }),
      }),
    );
    ws.on('unexpected-response', (_req, res) => reject(new Error(`ws rejected: ${res.statusCode}`)));
    ws.on('error', reject);
  });
}

async function waitOpenStep(runId: string, kind: string, ms = 60_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const r = await json(`${env.api.url}/runs/${runId}`);
    const s = r.body.openHumanSteps?.find((x: any) => x.kind === kind);
    if (s) return { step: s, run: r.body };
    await new Promise((res) => setTimeout(res, 200));
  }
  throw new Error(`no open ${kind} step`);
}

describe('screencast', () => {
  it('streams frames to an authorized viewer, rejects a bad token, and refuses input when no human step is open', async () => {
    const r = await json(`${env.api.url}/recipes/${createRecipeId}/runs`, { method: 'POST', body: JSON.stringify({ items: [{ name: 'Viewer Test', email: 'viewer@example.org', company: 'V' }] }) });
    const { runId, viewerToken } = r.body;
    const wsUrl = `${env.api.url.replace('http', 'ws')}/ws/runs/${runId}`;
    await expect(connect(`${wsUrl}?token=wrong`)).rejects.toThrow(/401/);
    const c = await connect(`${wsUrl}?token=${viewerToken}`);
    const frame = await c.next((m) => m.type === 'frame', 15_000);
    expect(frame.data.length).toBeGreaterThan(100);
    expect(frame.meta.deviceWidth).toBeGreaterThan(0);
    await env.app.waitRun(runId);
    c.ws.send(JSON.stringify({ type: 'mouse', event: 'mousePressed', x: 10, y: 10 }));
    expect((await c.next((m) => m.type === 'error')).error).toBe('no_open_human_step');
    c.ws.close();
    // The viewer page itself is served.
    const page = await fetch(`${env.api.url}/viewer/${runId}`);
    expect(await page.text()).toContain('<canvas id="live"');
  });
});

describe('CAPTCHA', () => {
  it('pauses with a human step; a person solves it through the viewer; the run resumes', async () => {
    env.crm.configure({ captcha: true });
    await addDemoLogin(env, 'cred_captcha');
    const r = await json(`${env.api.url}/recipes/${createRecipeId}/runs`, {
      method: 'POST',
      body: JSON.stringify({ credentialId: 'cred_captcha', items: [{ name: 'Captcha Person', email: 'captcha@example.org', company: 'C' }] }),
    });
    const { runId, viewerToken } = r.body;
    const { step, run } = await waitOpenStep(runId, 'captcha');
    expect(run.status).toBe('waiting_human');
    // The automation did not solve it: the challenge is still unsolved on the server.
    expect([...env.crm.state.sessions.values()].some((s) => s.stage === 'captcha')).toBe(true);

    // A person uses the live view: click the answer box and type, through CDP input forwarding.
    const c = await connect(`${env.api.url.replace('http', 'ws')}/ws/runs/${runId}?token=${viewerToken}`);
    await c.next((m) => m.type === 'frame', 15_000);
    const answer = (await json(`${env.crm.url}/__admin/challenge`)).body.answer as string;
    const page = (await env.app.pageForRun(runId))!;
    const box = (await page.getByLabel('Answer').boundingBox())!;
    const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    c.ws.send(JSON.stringify({ type: 'mouse', event: 'mousePressed', ...at, button: 'left', clickCount: 1 }));
    c.ws.send(JSON.stringify({ type: 'mouse', event: 'mouseReleased', ...at, button: 'left', clickCount: 1 }));
    for (const ch of answer) {
      c.ws.send(JSON.stringify({ type: 'key', event: 'keyDown', key: ch, text: ch }));
      c.ws.send(JSON.stringify({ type: 'key', event: 'keyUp', key: ch }));
    }
    c.ws.send(JSON.stringify({ type: 'key', event: 'keyDown', key: 'Enter' }));
    c.ws.send(JSON.stringify({ type: 'key', event: 'keyUp', key: 'Enter' }));
    await page.waitForURL(/\/contacts/, { timeout: 10_000 });
    c.ws.close();

    // Unauthorized completion is refused; the viewer token works.
    expect((await json(`${env.api.url}/runs/${runId}/human-steps/${step.id}`, { method: 'POST', body: '{}', token: 'nope' })).status).toBe(401);
    expect((await json(`${env.api.url}/runs/${runId}/human-steps/${step.id}`, { method: 'POST', body: JSON.stringify({ action: 'done' }), token: viewerToken })).status).toBe(200);
    const done = await env.app.waitRun(runId, 60_000);
    expect(done.status, JSON.stringify(done.items.map((i) => i.error))).toBe('succeeded');
    expect(env.crm.state.contacts.some((x) => x.email === 'captcha@example.org')).toBe(true);
    env.crm.configure({ captcha: false });
  });
});

describe('secure input', () => {
  it('a sentinel password and OTP go into the page and never appear in logs, captures, DB rows, recipes or traces', async () => {
    const SENTINEL = `S3ntinel"\\Pw.${Date.now()}!`;
    env.crm.configure({ otp: true, otpCode: '774411', users: { 'secure-user': SENTINEL } });
    // No saved secret: the password must come from a person through the secure input.
    await addDemoLogin(env, 'cred_secure', { username: 'secure-user', save: false });

    let live: { explorationId: string; viewerToken: string } | null = null;
    const exploring = explore(env.app, {
      task: 'List contacts updated since a date',
      site: env.crm.url,
      startUrl: `${env.crm.url}/contacts`,
      credentialId: 'cred_secure',
      driver: 'scripted',
      script: listContactsScript('2026-05-01'),
      onLive: (l) => (live = l),
    });
    const pw = await waitOpenStep((await until(() => live))!.explorationId, 'secret_input');
    const { explorationId, viewerToken } = live!;
    // Wrong token is refused and nothing is typed.
    expect((await json(`${env.api.url}/runs/${explorationId}/human-steps/${pw.step.id}/secret`, { method: 'POST', token: 'bad', body: JSON.stringify({ value: SENTINEL }) })).status).toBe(401);
    const ok = await fetch(`${env.api.url}/runs/${explorationId}/human-steps/${pw.step.id}/secret`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${viewerToken}` },
      body: JSON.stringify({ value: SENTINEL }),
    });
    expect(ok.status).toBe(204);
    expect(await ok.text()).toBe(''); // never echoed back
    const otp = await waitOpenStep(explorationId, 'otp');
    const otpRes = await fetch(`${env.api.url}/runs/${explorationId}/human-steps/${otp.step.id}/secret`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${viewerToken}` }, body: JSON.stringify({ value: '774411' }) });
    expect(otpRes.status, await otpRes.clone().text()).toBe(204);
    const { capture } = await exploring;

    // The login call was captured, redacted, and the compiler dropped it.
    const login = capture.calls.find((c) => c.url.includes('/api/login'))!;
    expect(login.requestBody).toEqual({ type: 'json', value: { username: 'secure-user', password: '[REDACTED:password]' } });
    const res = await compile(capture, { name: 'list-secure', login: 'cred_secure' });
    const { id } = await env.app.saveRecipe(res.recipe);
    const { runId } = await env.app.startRun(id, [{ updatedSince: '2026-05-01' }]);
    expect((await env.app.waitRun(runId)).status).toBe('succeeded');

    // Grep everything: output dir (logs, captures, recipes), browser profiles, and a DB dump.
    const dump = await env.app.dbh.dump();
    for (const needle of [SENTINEL, JSON.stringify(SENTINEL).slice(1, -1), encodeURIComponent(SENTINEL), '774411']) {
      expect(grepDir(env.app.outDir, needle), `out dir leaks ${needle}`).toEqual([]);
      expect(grepDir(env.dataDir, needle), `data dir leaks ${needle}`).toEqual([]);
      expect(dump.includes(needle), `DB leaks ${needle}`).toBe(false);
    }
    expect(dump).toContain('[REDACTED:password]');
    env.crm.configure({ otp: false });
  });
});

async function until<T>(fn: () => T | null | undefined, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timeout');
}
