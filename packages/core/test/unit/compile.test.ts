import { describe, it, expect } from 'vitest';
import type { Capture, CapturedAction, CapturedCall } from '../../src/capture/types.ts';
import { buildTimeline, dropReason } from '../../src/compile/timeline.ts';
import { matchFields, collectInputs } from '../../src/compile/matcher.ts';
import { compile } from '../../src/compile/compiler.ts';
import { FakeModel } from '../../src/model/fake.ts';
import { inferSchema } from '../../src/recipe/jsonschema.ts';

const SITE = 'https://crm.test';
let t = 1_000_000;
const act = (a: Partial<CapturedAction> & Pick<CapturedAction, 'type'>): CapturedAction => ({
  id: `act_${t}`,
  ts: (t += 100),
  pageUrl: `${SITE}/contacts`,
  locators: [],
  sensitive: false,
  source: 'driver',
  ...a,
});
const call = (method: string, url: string, answer: unknown, extra: Partial<CapturedCall> = {}): CapturedCall => {
  const ts = (t += 100);
  const body = { type: 'json' as const, value: answer };
  return {
    id: `call_${ts}`,
    ts,
    endTs: ts + 20,
    method,
    url,
    origin: new URL(url).origin,
    resourceType: 'fetch',
    pageUrl: `${SITE}/contacts`,
    requestHeaders: { 'x-csrf-token': '[REDACTED:csrf]', cookie: '[REDACTED:cookie]', accept: '*/*' },
    requestBody: { type: 'none' },
    status: method === 'POST' ? 201 : 200,
    responseHeaders: { 'content-type': 'application/json' },
    responseBody: body,
    responseSchema: inferSchema(answer),
    ...extra,
  };
};

const contact = (id: number, email: string) => ({ id, name: `P${id}`, email, company: 'Acme', updatedAt: '2026-01-01T00:00:00.000Z' });

function sampleCapture(): Capture {
  const actions: CapturedAction[] = [];
  const calls: CapturedCall[] = [];
  actions.push(act({ type: 'goto', url: `${SITE}/contacts` }));
  calls.push(call('GET', `${SITE}/api/me`, { username: 'demo' }));
  calls.push(call('GET', `${SITE}/api/contacts?page=1`, { items: [contact(1, 'a@x.com'), contact(2, 'b@x.com')], page: 1, totalPages: 1 }));
  calls.push(call('GET', `${SITE}/track`, null, { status: 204 }));
  calls.push(call('GET', `https://www.google-analytics.com/g/collect?v=2`, null));
  calls.push(call('GET', `https://cdn.other.net/api/x`, { a: 1 }));
  actions.push(act({ type: 'fill', field: 'q', label: 'Search', value: 'new@x.com' }));
  actions.push(act({ type: 'press', key: 'Enter', label: 'Search' }));
  calls.push(call('GET', `${SITE}/api/contacts?q=new%40x.com&page=1`, { items: [], page: 1, totalPages: 1 }));
  actions.push(act({ type: 'click', label: 'New contact', locators: [{ kind: 'role', role: 'link', name: 'New contact' }] }));
  actions.push(act({ type: 'fill', field: 'name', label: 'Name', value: 'New Person', locators: [{ kind: 'label', text: 'Name' }] }));
  actions.push(act({ type: 'fill', field: 'email', label: 'Email', value: 'new@x.com', locators: [{ kind: 'label', text: 'Email' }] }));
  actions.push(act({ type: 'click', label: 'Save', locators: [{ kind: 'role', role: 'button', name: 'Save' }] }));
  calls.push(
    call('POST', `${SITE}/api/contacts`, contact(31, 'new@x.com'), {
      requestBody: { type: 'json', value: { name: 'New Person', email: 'new@x.com', csrfmiddlewaretoken: '[REDACTED:csrf]', source: 'web' } },
    }),
  );
  calls.push(call('GET', `${SITE}/api/contacts/31/notes`, { notes: [] }));
  return {
    id: 'cap_1',
    task: 'create contact if missing',
    site: SITE,
    startUrl: `${SITE}/contacts`,
    driver: 'scripted',
    createdAt: new Date().toISOString(),
    actions,
    calls,
    sessionSources: { 'x-csrf-token': { from: 'meta', name: 'csrf-token' } },
    example: {},
  };
}

describe('timeline', () => {
  it('drops analytics, third-party and tracking calls', () => {
    const tl = buildTimeline(sampleCapture());
    const reasons = Object.fromEntries(tl.dropped.map((d) => [new URL(d.call.url).pathname, d.reason]));
    expect(reasons['/track']).toBe('analytics');
    expect(reasons['/g/collect']).toBe('analytics');
    expect(reasons['/api/x']).toBe('third-party');
    expect(tl.kept.map((k) => new URL(k.call.url).pathname)).toEqual(['/api/me', '/api/contacts', '/api/contacts', '/api/contacts', '/api/contacts/31/notes']);
  });
  it('keeps same-site subdomains and drops fonts', () => {
    const c = sampleCapture().calls[0];
    expect(dropReason({ ...c, url: 'https://api.crm.test/v1/x' }, SITE)).toBeNull();
    expect(dropReason({ ...c, url: `${SITE}/static/a.woff2` }, SITE)).toBe('font');
  });
  it('links each call to the action just before it (within 2 s)', () => {
    const cap = sampleCapture();
    const tl = buildTimeline(cap);
    const search = tl.kept.find((k) => k.call.url.includes('q='))!;
    expect(search.action?.type).toBe('press');
    const late = { ...cap, calls: [{ ...cap.calls[0], ts: cap.actions[0].ts + 5000 }] };
    expect(buildTimeline(late).kept[0].action).toBeNull();
  });
});

describe('field matcher', () => {
  it('merges inputs typed twice and prefers the descriptive field name', () => {
    const inputs = collectInputs(sampleCapture());
    expect(inputs.map((i) => i.name)).toEqual(['email', 'name']);
    expect(inputs[0].fields).toEqual(['q', 'email']);
  });
  it('links values to inputs, earlier answers, the session, or constants', () => {
    const cap = sampleCapture();
    const m = matchFields(cap, buildTimeline(cap).kept);
    const byLoc = (url: string, loc: string) => m.calls.find((c) => c.urlTemplate.includes(url))!.slots.find((s) => s.location === loc)!;
    expect(byLoc('q=', 'query.q').template).toBe('{{input.email}}');
    expect(byLoc('q=', 'query.page')).toMatchObject({ source: 'constant', trivial: true });
    const post = m.calls.find((c) => c.body.type === 'json')!;
    expect(post.body).toEqual({ type: 'json', value: { name: '{{input.name}}', email: '{{input.email}}', csrfmiddlewaretoken: '{{session.csrf}}', source: 'web' } });
    const notes = m.calls.find((c) => c.urlTemplate.includes('notes'))!;
    expect(notes.urlTemplate).toMatch(/\/api\/contacts\/\{\{steps\.call_\d+\.answer\.id\}\}\/notes$/);
    expect(post.sessionHeaders).toEqual({ 'x-csrf-token': 'csrf' });
    expect(m.stats.linkedPct).toBeGreaterThan(80);
  });
});

describe('compiler (heuristics)', () => {
  it('builds find -> create with a duplicate guard and session headers', async () => {
    const { recipe, compiledBy } = await compile(sampleCapture(), { name: 'create', login: 'cred_x' });
    expect(compiledBy).toBe('heuristics');
    expect(recipe.login).toBe('cred_x');
    // The follow-up read after the write is page noise, not part of the task.
    expect(recipe.steps.map((s) => s.id)).toEqual(['find', 'create']);
    const [find, create] = recipe.steps as any[];
    expect(find.url).toBe(`${SITE}/api/contacts?q={{input.email}}&page=1`);
    expect(create.sensitive).toBe(true);
    expect(create.skipIf).toEqual({ left: '{{steps.find.answer.items}}', op: 'some', where: { path: 'email', equals: '{{input.email}}' } });
    expect(create.idempotencyKey).toBe('create|{{input.name}}|{{input.email}}');
    expect(recipe.session).toEqual({ headers: { 'x-csrf-token': '{{session.csrf}}' }, sources: { csrf: { from: 'meta', name: 'csrf-token' } } });
    // The schema of the find step comes from every answer of that path (the first list had items).
    expect(find.expect.schema.properties.items.items.properties.email).toEqual({ type: 'string' });
    expect(recipe.ui.fallbacks.create.map((u: any) => u.action)).toEqual(['goto', 'fill', 'press', 'click', 'fill', 'fill', 'click']);
    expect((recipe.ui.fallbacks.create[4] as any).value).toBe('{{input.name}}');
  });

  it('drops the login call and never puts a secret placeholder into a recipe', async () => {
    const cap = sampleCapture();
    cap.calls.unshift(call('POST', `${SITE}/api/login`, { next: '/contacts' }, { requestBody: { type: 'json', value: { username: 'demo', password: '[REDACTED:password]' } } }));
    const { recipe } = await compile(cap, { name: 'x', login: 'cred_x' });
    expect(JSON.stringify(recipe)).not.toContain('REDACTED:password');
    expect(recipe.steps.some((s) => s.kind === 'request' && s.url.includes('/login'))).toBe(false);
  });

  it('uses the model to pick and name steps, and falls back to heuristics on a bad answer', async () => {
    const cap = sampleCapture();
    const ids = buildTimeline(cap).kept.map((k) => k.call.id);
    const good = new FakeModel({
      json: [{ steps: [{ callId: ids[3], name: 'createContact', intent: 'Create the contact' }], inputs: { name: 'fullName' }, description: 'Create a contact' }],
    });
    const r1 = await compile(cap, { name: 'x', login: null, model: good });
    expect(r1.compiledBy).toBe('model');
    // The model left out the read-check: the compiler adds it back.
    expect(r1.recipe.steps.map((s) => s.id)).toEqual(['find', 'createContact']);
    expect(r1.recipe.inputs.map((i) => i.name).sort()).toEqual(['email', 'fullName']);
    expect(r1.notes.join(' ')).toContain('read-check');
    const bad = new FakeModel({ json: [{ steps: [{ callId: 'call_nope', name: 'x', intent: 'y' }] }] });
    const r2 = await compile(cap, { name: 'x', login: null, model: bad });
    expect(r2.compiledBy).toBe('heuristics');
  });

  it('merges pagination siblings into one paginated step', async () => {
    const cap = sampleCapture();
    cap.actions = [act({ type: 'fill', field: 'updatedSince', value: '2026-03-01' }), act({ type: 'click', label: 'Apply' })];
    cap.calls = [
      call('GET', `${SITE}/api/contacts?updatedSince=2026-03-01&page=1`, { items: [contact(1, 'a@x.com')], page: 1, totalPages: 2 }),
    ];
    cap.actions.push(act({ type: 'click', label: 'Next' }));
    cap.calls.push(call('GET', `${SITE}/api/contacts?updatedSince=2026-03-01&page=2`, { items: [contact(2, 'b@x.com')], page: 2, totalPages: 2 }));
    const { recipe } = await compile(cap, { name: 'list', login: null });
    expect(recipe.steps).toHaveLength(1);
    const s = recipe.steps[0] as any;
    expect(s.id).toBe('list');
    expect(s.url).toBe(`${SITE}/api/contacts?updatedSince={{input.updatedSince}}`);
    expect(s.paginate).toEqual({ param: 'page', itemsPath: 'items', totalPagesPath: 'totalPages', maxPages: 50 });
    expect(recipe.inputs).toEqual([{ name: 'updatedSince', type: 'date', example: '2026-03-01' }]);
    expect(recipe.outputs).toEqual({ items: '{{steps.list.answer.items}}', count: '{{steps.list.answer.items.length}}' });
  });
});
