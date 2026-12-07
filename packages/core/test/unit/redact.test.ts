import { describe, it, expect } from 'vitest';
import { Redactor, secretVariants, isHighEntropy, truncate, headerType, placeholder } from '../../src/redact/redact.ts';

const b64u = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (sub: string) => `${b64u({ alg: 'HS256', typ: 'JWT' })}.${b64u({ sub, exp: 1999999999 })}.${'sig_' + 'Qk9vT3pXc2VjcmV0U2lnbmF0dXJlMTIz'}`;
const has = (v: unknown, needle: string) => JSON.stringify(v).includes(needle);

describe('headers', () => {
  const r = new Redactor();
  it('redacts sensitive header names and keeps the rest', () => {
    const out = r.headers({
      Cookie: 'sid=abc; a=b',
      'Set-Cookie': 'sid=abc; HttpOnly',
      Authorization: 'Bearer xyz',
      'Proxy-Authorization': 'Basic Zm9vOmJhcg==',
      'X-CSRF-Token': 'c1',
      'X-XSRF-TOKEN': 'c2',
      'X-Csrftoken': 'c3',
      'X-Api-Key': 'k1',
      'X-Auth-User': 'u1',
      'X-Session-Id': 's1',
      'X-Refresh-Token': 't1',
      Accept: 'application/json',
      'Content-Type': 'application/json',
    });
    expect(out.cookie).toBe('[REDACTED:cookie]');
    expect(out['set-cookie']).toBe('[REDACTED:cookie]');
    expect(out.authorization).toBe('[REDACTED:authorization]');
    expect(out['proxy-authorization']).toBe('[REDACTED:authorization]');
    expect(out['x-csrf-token']).toBe('[REDACTED:csrf]');
    expect(out['x-xsrf-token']).toBe('[REDACTED:csrf]');
    expect(out['x-csrftoken']).toBe('[REDACTED:csrf]');
    expect(out['x-api-key']).toBe('[REDACTED:key]');
    expect(out['x-auth-user']).toBe('[REDACTED:authorization]');
    expect(out['x-session-id']).toBe('[REDACTED:session]');
    expect(out['x-refresh-token']).toBe('[REDACTED:token]');
    expect(out.accept).toBe('application/json');
    expect(out['content-type']).toBe('application/json');
  });
  it('classifies header names', () => {
    expect(headerType('Authorization')).toBe('authorization');
    expect(headerType('x-xsrf-whatever')).toBe('csrf');
    expect(headerType('user-agent')).toBeNull();
  });
  it('redacts known secrets inside non-sensitive headers too', () => {
    const rs = new Redactor({ secrets: ['hunter2-secret'] });
    expect(rs.headers({ 'x-debug': 'pw=hunter2-secret' })['x-debug']).toBe('pw=[REDACTED:secret]');
  });
});

describe('JSON bodies', () => {
  const r = new Redactor();
  it('redacts a Django-style JWT answer {refresh, access}', () => {
    const body = JSON.stringify({ refresh: jwt('u1'), access: jwt('u1') });
    const out = r.body(body, 'application/json');
    expect(out).toEqual({ type: 'json', value: { refresh: '[REDACTED:token]', access: '[REDACTED:token]' } });
    expect(has(out, 'eyJ')).toBe(false);
  });
  it('redacts a JWT under a neutral key by shape', () => {
    const out = r.value({ data: { note: 'token is ' + jwt('x') } });
    expect(out).toEqual({ data: { note: 'token is [REDACTED:jwt]' } });
  });
  it('redacts values under every sensitive key, with typed placeholders', () => {
    const out = r.value({
      password: 'p',
      passwd: 'p',
      pwd: 'p',
      pass: 'p',
      pw: 'p',
      user_password: 'p',
      accessToken: 'a',
      refresh_token: 'r',
      clientSecret: 's',
      sessionId: 's',
      sid: 's',
      csrfmiddlewaretoken: 'c',
      xsrf: 'x',
      apiKey: 'k',
      ticket: 't',
      otp: 123456,
      name: 'Ada',
      count: 3,
    }) as Record<string, unknown>;
    expect(out.password).toBe('[REDACTED:password]');
    expect(out.pw).toBe('[REDACTED:password]');
    expect(out.user_password).toBe('[REDACTED:password]');
    expect(out.accessToken).toBe('[REDACTED:token]');
    expect(out.refresh_token).toBe('[REDACTED:token]');
    expect(out.clientSecret).toBe('[REDACTED:secret]');
    expect(out.sessionId).toBe('[REDACTED:session]');
    expect(out.sid).toBe('[REDACTED:session]');
    expect(out.csrfmiddlewaretoken).toBe('[REDACTED:csrf]');
    expect(out.xsrf).toBe('[REDACTED:csrf]');
    expect(out.apiKey).toBe('[REDACTED:key]');
    expect(out.ticket).toBe('[REDACTED:token]');
    expect(out.otp).toBe('[REDACTED:otp]');
    expect(out.name).toBe('Ada');
    expect(out.count).toBe(3);
  });
  it('redacts all leaves under a sensitive key that holds an object', () => {
    expect(r.value({ session: { id: 'x', user: { name: 'n' } } })).toEqual({ session: { id: '[REDACTED:session]', user: { name: '[REDACTED:session]' } } });
  });
  it('redacts a password that contains a quote, a backslash and a dot (JSON-escaped)', () => {
    const pw = 'Pa"ss\\wo.rd9';
    const rs = new Redactor({ secrets: [pw] });
    const raw = JSON.stringify({ username: 'demo', password: pw, note: `my pw is ${pw}` });
    expect(raw).toContain('Pa\\"ss\\\\wo.rd9'); // the JSON-escaped form is what is on the wire
    const out = rs.body(raw, 'application/json');
    const text = JSON.stringify(out);
    expect(text).not.toContain('Pa"ss');
    expect(text).not.toContain('Pa\\"ss');
    expect(text).not.toContain('wo.rd9');
    expect(out).toEqual({ type: 'json', value: { username: 'demo', password: '[REDACTED:password]', note: 'my pw is [REDACTED:secret]' } });
  });
  it('keeps UUIDs, dates, emails and plain words', () => {
    const v = {
      id: '3f2a1b4c-5d6e-4f70-8192-a3b4c5d6e7f8',
      updatedAt: '2026-01-01T00:00:00.000Z',
      email: 'ada.lovelace1@example.com',
      slug: 'a-very-long-human-readable-slug-text',
    };
    expect(r.value(v)).toEqual(v);
  });
});

describe('form bodies and URLs', () => {
  it('redacts form body pass=Summer2024%21 for password "Summer2024!"', () => {
    const r = new Redactor({ secrets: ['Summer2024!'] });
    const out = r.body('user=demo&pass=Summer2024%21&remember=1', 'application/x-www-form-urlencoded');
    expect(out).toEqual({ type: 'form', value: [['user', 'demo'], ['pass', '[REDACTED:password]'], ['remember', '1']] });
    expect(JSON.stringify(out)).not.toMatch(/Summer2024/);
  });
  it('redacts a known secret by value under a neutral form key (form encoding)', () => {
    const r = new Redactor({ secrets: ["it's (my) ~pw! now"] });
    const encoded = new URLSearchParams({ comment: "it's (my) ~pw! now" }).toString();
    expect(encoded).toContain('%21'); // URLSearchParams encodes ! ' ( ) ~
    const out = r.body(encoded, 'application/x-www-form-urlencoded');
    expect(out).toEqual({ type: 'form', value: [['comment', '[REDACTED:secret]']] });
  });
  it('redacts secrets in every encoding inside plain text', () => {
    const s = 'Summer 2024!/é';
    const r = new Redactor({ secrets: [s] });
    for (const v of secretVariants(s)) {
      expect(r.string(`x=${v};`)).toBe('x=[REDACTED:secret];');
    }
    // lowercase percent escapes too
    expect(r.string(encodeURIComponent(s).toLowerCase())).not.toContain('Summer');
  });
  it('redacts query values by key and by value', () => {
    const r = new Redactor({ secrets: ['Summer2024!'] });
    const out = r.url('https://x.test/api/login?user=demo&token=abc&next=%2Fhome&note=Summer2024%21');
    expect(out).toBe('https://x.test/api/login?user=demo&token=[REDACTED:token]&next=%2Fhome&note=[REDACTED:secret]');
  });
  it('redacts tokens in URL paths', () => {
    const r = new Redactor();
    const out = r.url('https://x.test/reset/k9Xa7Qm2Lp8Zr4Tn6Vb1Wc3Yd5/confirm');
    expect(out).toBe('https://x.test/reset/[REDACTED:token]/confirm');
  });
  it('keeps normal query values', () => {
    const r = new Redactor();
    expect(r.url('https://x.test/api/contacts?updatedSince=2026-03-01&page=2')).toBe('https://x.test/api/contacts?updatedSince=2026-03-01&page=2');
  });
});

describe('high-entropy strings', () => {
  it('detects tokens', () => {
    expect(isHighEntropy('k9Xa7Qm2Lp8Zr4Tn6Vb1Wc3Yd5')).toBe(true);
    expect(isHighEntropy('sk_live_51Hx9aQ2b7Zp0mN3kLr8T')).toBe(true);
  });
  it('ignores short strings, UUIDs, numbers and words', () => {
    expect(isHighEntropy('abc123')).toBe(false);
    expect(isHighEntropy('3f2a1b4c-5d6e-4f70-8192-a3b4c5d6e7f8')).toBe(false);
    expect(isHighEntropy('123456789012345678901234567')).toBe(false);
    expect(isHighEntropy('averyveryverylongwordwithoutdigits')).toBe(false);
  });
});

describe('order: redact first, then truncate', () => {
  it('a secret at the truncation boundary is still removed', () => {
    const secret = 'Boundary-Secret-42';
    const r = new Redactor({ secrets: [secret], maxString: 30 });
    const text = 'x'.repeat(20) + secret + 'y'.repeat(50);
    const redacted = r.string(text);
    const out = truncate(redacted, 30) as string;
    expect(out).not.toContain('Boundary');
    // Truncating first would have kept a partial secret.
    expect(text.slice(0, 30)).toContain('Boundary');
  });
  it('truncates long arrays and strings', () => {
    const out = truncate({ a: 'z'.repeat(50), list: Array.from({ length: 60 }, (_, i) => i) }, 10, 5) as any;
    expect(out.a).toMatch(/^z{10}\.\.\.\[truncated 40 chars\]$/);
    expect(out.list).toHaveLength(6);
  });
});

describe('placeholders', () => {
  it('are typed', () => {
    expect(placeholder('csrf')).toBe('[REDACTED:csrf]');
  });
});
