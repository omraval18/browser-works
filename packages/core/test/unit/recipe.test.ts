import { describe, it, expect } from 'vitest';
import { Recipe, checkRecipeRules, parseRecipe } from '../../src/recipe/schema.ts';
import { render, renderUrl, renderDeep, evalCondition, TemplateError, sessionMarker, parsePath } from '../../src/recipe/template.ts';
import { inferSchema, validate, mergeSchemas } from '../../src/recipe/jsonschema.ts';
import { sessionHeadersAllowed } from '../../src/replay/origin.ts';
import { SiteLimiter, parseRetryAfter, backoffMs } from '../../src/replay/ratelimit.ts';
import { encrypt, decrypt } from '../../src/util/crypto.ts';
import { parseLocatorCode } from '../../src/explore/tools.ts';
import { toIdent } from '../../src/browser/locators.ts';
import { extractJson } from '../../src/model/types.ts';
import { randomBytes } from 'node:crypto';

const base = {
  schemaVersion: 1,
  name: 'r',
  site: 'https://crm.test',
  login: 'cred_x',
  startUrl: 'https://crm.test/contacts',
  inputs: [{ name: 'email' }],
  outputs: { id: '{{steps.create.answer.id}}' },
};
const write = { id: 'create', kind: 'request', intent: 'create', method: 'POST', url: 'https://crm.test/api/contacts', origin: 'https://crm.test', expect: { status: [201] }, sensitive: true };

describe('recipe schema', () => {
  it('parses a minimal recipe and fills defaults', () => {
    const r = parseRecipe({ ...base, steps: [{ ...write, idempotencyKey: 'create|{{input.email}}' }] });
    expect(r.steps[0]).toMatchObject({ body: { type: 'none' }, headersFrom: 'session' });
    expect(r.ui).toEqual({ fallbacks: {} });
    expect(r.inputs[0].type).toBe('string');
  });
  it('rejects bad step ids and unknown kinds', () => {
    expect(() => parseRecipe({ ...base, steps: [{ ...write, id: '1bad' }] })).toThrow();
    expect(() => parseRecipe({ ...base, steps: [{ id: 'x', kind: 'teleport' }] })).toThrow();
  });
  it('requires a duplicate guard on every write and sensitive=true on non-GET', () => {
    expect(checkRecipeRules(parseRecipe({ ...base, steps: [write] }))).toEqual(['step create: write has no duplicate guard']);
    expect(checkRecipeRules(parseRecipe({ ...base, steps: [{ ...write, sensitive: false, idempotencyKey: 'k' }] }))).toContain('step create: non-GET steps must be sensitive');
    expect(checkRecipeRules(parseRecipe({ ...base, steps: [{ ...write, origin: 'https://crm.test/x', idempotencyKey: 'k' }] }))).toContain('step create: origin must be an exact origin');
  });
  it('rejects a recipe that carries a redacted secret', () => {
    const r = parseRecipe({ ...base, steps: [{ ...write, idempotencyKey: 'k', body: { type: 'json', value: { password: '[REDACTED:password]' } } }] });
    expect(checkRecipeRules(r)).toContain('recipe contains a redacted secret placeholder; use a login flow');
  });
  it('is versioned', () => {
    expect(() => Recipe.parse({ ...base, schemaVersion: 2, steps: [write] })).toThrow();
  });
});

describe('templates', () => {
  const scope = { input: { email: 'a@b.c', n: 3, empty: '' }, steps: { find: { answer: { items: [{ id: 7, email: 'A@B.C' }], total: 1 } } } };
  it('renders paths, keeps types for whole templates, and joins strings', () => {
    expect(render('{{input.email}}', scope)).toBe('a@b.c');
    expect(render('{{input.n}}', scope)).toBe(3);
    expect(render('{{steps.find.answer.items[0].id}}', scope)).toBe(7);
    expect(render('{{steps.find.answer.items.length}}', scope)).toBe(1);
    expect(render('id-{{steps.find.answer.items[0].id}}!', scope)).toBe('id-7!');
    expect(parsePath('a.b[2].c')).toEqual(['a', 'b', 2, 'c']);
  });
  it('supports fallbacks with ||', () => {
    expect(render('{{input.empty || input.email}}', scope)).toBe('a@b.c');
    expect(render('{{steps.create.answer.id || steps.find.answer.items[0].id}}', scope)).toBe(7);
    expect(render('{{input.missing || "x"}}', scope)).toBe('x');
  });
  it('throws when a template resolves to nothing (never guesses)', () => {
    expect(() => render('{{input.missing}}', scope)).toThrow(TemplateError);
  });
  it('never resolves session or secret values outside the page', () => {
    expect(() => render('{{session.csrf}}', scope)).toThrow(TemplateError);
    expect(() => render('{{secret.password}}', scope)).toThrow(TemplateError);
    expect(render('{{session.csrf}}', scope, { keepSession: true })).toBe(sessionMarker('session.csrf'));
    expect(renderDeep({ a: ['{{input.email}}'] }, scope)).toEqual({ a: ['a@b.c'] });
  });
  it('encodes URL query values and drops empty optional params', () => {
    expect(renderUrl('https://x.test/api?q={{input.email}}&s={{input.empty}}&page=1', scope)).toBe('https://x.test/api?q=a%40b.c&page=1');
  });
  it('evaluates conditions; "some" returns the matching item (case-insensitive)', () => {
    expect(evalCondition({ left: '{{steps.find.answer.items}}', op: 'some', where: { path: 'email', equals: '{{input.email}}' } }, scope)).toEqual({ ok: true, match: { id: 7, email: 'A@B.C' } });
    expect(evalCondition({ left: '{{steps.find.answer.items}}', op: 'some', where: { path: 'email', equals: 'zz' } }, scope).ok).toBe(false);
    expect(evalCondition({ left: '{{steps.find.answer.items}}', op: 'nonEmpty' }, scope).ok).toBe(true);
    expect(evalCondition({ left: '{{steps.find.answer.total}}', op: 'gt', right: 0 }, scope).ok).toBe(true);
    expect(evalCondition({ left: '{{steps.nope.answer}}', op: 'exists' }, scope).ok).toBe(false);
  });
});

describe('JSON schema inference', () => {
  it('infers types and required keys; extra keys and nulls are allowed', () => {
    const s = inferSchema({ items: [{ id: 1, email: 'a', note: null }, { id: 2, email: 'b' }], total: 2 });
    expect(validate(s, { items: [{ id: 3, email: 'c', extra: true }], total: 1 })).toEqual({ ok: true });
    expect(validate(s, { items: [{ id: '3', email: 'c' }], total: 1 }).ok).toBe(false);
    expect(validate(s, { data: [] }).ok).toBe(false);
  });
  it('merges samples: a key is required only if every sample has it', () => {
    const m = mergeSchemas([inferSchema({ a: 1, b: 2 }), inferSchema({ a: 3 })]);
    expect(m.required).toEqual(['a']);
  });
});

describe('exact-origin rule for session headers', () => {
  it('allows only the exact captured origin', () => {
    expect(sessionHeadersAllowed('https://crm.test/api/x', 'https://crm.test', 'https://crm.test')).toBe(true);
    expect(sessionHeadersAllowed('/api/x', 'https://crm.test', 'https://crm.test')).toBe(true);
    expect(sessionHeadersAllowed('https://api.crm.test/x', 'https://crm.test', 'https://crm.test')).toBe(false); // same registrable domain is not enough
    expect(sessionHeadersAllowed('http://crm.test/x', 'https://crm.test', 'https://crm.test')).toBe(false);
    expect(sessionHeadersAllowed('https://crm.test:8443/x', 'https://crm.test', 'https://crm.test')).toBe(false);
    expect(sessionHeadersAllowed('https://evil.test/x', 'https://crm.test', 'https://crm.test')).toBe(false);
    expect(sessionHeadersAllowed('https://crm.test/x', 'https://crm.test', 'https://other.test')).toBe(false);
  });
});

describe('rate limiter', () => {
  it('spaces requests per site, honors pauses, and fails fast when blocked', async () => {
    const l = new SiteLimiter({ rps: 20, burst: 1 });
    const t0 = Date.now();
    for (let i = 0; i < 4; i++) await l.take('https://a.test');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(130);
    l.pause('https://a.test', 200);
    const t1 = Date.now();
    await l.take('https://a.test');
    expect(Date.now() - t1).toBeGreaterThanOrEqual(180);
    await l.take('https://b.test'); // other sites are not affected
    l.block('https://a.test', 60_000, 'block page');
    await expect(l.take('https://a.test')).rejects.toThrow(/blocked/);
  });
  it('parses Retry-After and backs off exponentially', () => {
    expect(parseRetryAfter('3')).toBe(3000);
    expect(parseRetryAfter(new Date(Date.now() + 5000).toUTCString())).toBeGreaterThan(3000);
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(backoffMs(3, 100)).toBeGreaterThanOrEqual(400);
    expect(backoffMs(3, 100)).toBeLessThanOrEqual(800);
  });
});

describe('misc', () => {
  it('encrypts credentials at rest (AES-256-GCM)', () => {
    const key = randomBytes(32);
    const box = encrypt('Summer2024!', key);
    expect(box).not.toContain('Summer');
    expect(decrypt(box, key)).toBe('Summer2024!');
    expect(() => decrypt(box, randomBytes(32))).toThrow();
  });
  it('parses Playwright locator code', () => {
    expect(parseLocatorCode("getByRole('button', { name: 'Save', exact: true })")).toEqual({ kind: 'role', role: 'button', name: 'Save', exact: true });
    expect(parseLocatorCode("getByLabel('Email')")).toEqual({ kind: 'label', text: 'Email', exact: undefined });
    expect(parseLocatorCode("getByTestId('x')")).toEqual({ kind: 'testid', id: 'x' });
    expect(parseLocatorCode("locator('#a')")).toEqual({ kind: 'css', selector: '#a' });
    expect(parseLocatorCode('frameLocator(x)')).toBeNull();
  });
  it('makes identifiers', () => {
    expect(toIdent('Updated since')).toBe('updatedSince');
    expect(toIdent('updatedSince')).toBe('updatedSince');
    expect(toIdent('e-mail address')).toBe('eMailAddress');
  });
  it('extracts JSON from model text', () => {
    expect(extractJson('Here:\n```json\n{"a": "}"}\n```')).toEqual({ a: '}' });
    expect(extractJson('x [1,2] y')).toEqual([1, 2]);
  });
});
