// Mock CRM: a small test target for browser-works.
// It has a login page, an optional CAPTCHA page, an optional OTP page,
// a contacts list rendered by client-side JS from a JSON API, a create form,
// tracking cookies, rate limits and a bot block page.
import { Hono } from 'hono';
import { serve, type ServerType } from '@hono/node-server';
import { getCookie, setCookie } from 'hono/cookie';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { contactsPage, loginPage, challengePage, otpPage, newContactPage, blockPage } from './pages.ts';

export interface Contact {
  id: number;
  name: string;
  email: string;
  company: string;
  updatedAt: string;
}

export interface MockCrmConfig {
  /** Show a CAPTCHA page after login. */
  captcha: boolean;
  /** Ask for a one-time code after login (and after the CAPTCHA). */
  otp: boolean;
  /** Users: username to password. */
  users: Record<string, string>;
  /** Fixed one-time code. */
  otpCode: string;
  /** Max API requests per session in each window. 0 turns rate limits off. */
  rateLimitMax: number;
  rateLimitWindowMs: number;
  /** Retry-After value (seconds) sent with 429. */
  retryAfterSec: number;
  /** When true, every page and API call returns a bot block page (403). */
  botBlock: boolean;
  /** The next N API calls return 503. */
  fail5xx: number;
  /** When true, GET /api/contacts returns a different shape (schema change). */
  schemaV2: boolean;
  /** The next N POST /api/contacts calls return 503 without creating anything. */
  failNextCreate: number;
  /** When true, POST /api/contacts answers with a different shape (it still creates the contact). */
  createAnswerV2: boolean;
  /** Site migration: POST /api/contacts returns 410 Gone, and the page's form uses /api/v2/contacts. */
  apiV2Only: boolean;
}

interface Session {
  user: string;
  csrf: string;
  stage: 'captcha' | 'otp' | 'ok';
  challenge: string;
}

export interface MockCrm {
  app: Hono;
  state: { contacts: Contact[]; sessions: Map<string, Session>; config: MockCrmConfig; apiCalls: number; rateHits: number };
  url: string;
  close(): Promise<void>;
  reset(): void;
  configure(patch: Partial<MockCrmConfig>): void;
}

export const DEFAULT_CONFIG: MockCrmConfig = {
  captcha: false,
  otp: false,
  users: { demo: 'demo-pass' },
  otpCode: '123456',
  rateLimitMax: 0,
  rateLimitWindowMs: 1000,
  retryAfterSec: 1,
  botBlock: false,
  fail5xx: 0,
  schemaV2: false,
  failNextCreate: 0,
  createAnswerV2: false,
  apiV2Only: false,
};

const FIRST = ['Ada', 'Grace', 'Alan', 'Linus', 'Barbara', 'Ken', 'Margaret', 'Dennis', 'Frances', 'Edsger'];
const LAST = ['Lovelace', 'Hopper', 'Turing', 'Torvalds', 'Liskov', 'Thompson', 'Hamilton', 'Ritchie', 'Allen', 'Dijkstra'];
const COMPANIES = ['Acme', 'Globex', 'Initech', 'Umbrella', 'Hooli'];

export function seedContacts(): Contact[] {
  const out: Contact[] = [];
  const base = Date.UTC(2026, 0, 1);
  for (let i = 0; i < 30; i++) {
    const first = FIRST[i % 10];
    const last = LAST[(i * 3) % 10];
    out.push({
      id: i + 1,
      name: `${first} ${last}`,
      email: `${first}.${last}${i + 1}@example.com`.toLowerCase(),
      company: COMPANIES[i % 5],
      updatedAt: new Date(base + i * 10 * 86400000).toISOString(),
    });
  }
  return out;
}

function fakeJwt(sub: string): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, iat: Date.now(), jti: randomBytes(8).toString('hex') })}.${randomBytes(32).toString('base64url')}`;
}

export function createMockCrm(initial: Partial<MockCrmConfig> = {}): Omit<MockCrm, 'url' | 'close'> {
  const state = {
    contacts: seedContacts(),
    sessions: new Map<string, Session>(),
    config: { ...DEFAULT_CONFIG, ...initial, users: { ...DEFAULT_CONFIG.users, ...(initial.users ?? {}) } },
    apiCalls: 0,
    rateHits: 0,
  };
  const rate = new Map<string, number[]>();
  const app = new Hono();

  const session = (c: any): [string, Session] | undefined => {
    const sid = getCookie(c, 'sid');
    if (!sid) return undefined;
    const s = state.sessions.get(sid);
    return s ? [sid, s] : undefined;
  };

  // Bot block: an honest stand-in for a site that blocks automated traffic.
  app.use('*', async (c, next) => {
    if (c.req.path.startsWith('/__admin')) return next();
    if (state.config.botBlock) {
      if (c.req.path.startsWith('/api/')) return c.json({ error: 'blocked', message: 'Automated traffic detected' }, 403);
      return c.html(blockPage(), 403);
    }
    return next();
  });

  // Admin endpoints for tests. Not part of the "site".
  app.post('/__admin/reset', (c) => {
    reset();
    return c.json({ ok: true });
  });
  app.post('/__admin/config', async (c) => {
    configure(await c.req.json());
    return c.json(state.config);
  });
  app.get('/__admin/contacts', (c) => c.json(state.contacts));
  app.post('/__admin/expire-sessions', (c) => {
    state.sessions.clear();
    return c.json({ ok: true });
  });
  app.get('/__admin/challenge', (c) => {
    // Test helper: the puzzle answer for the newest session waiting on a CAPTCHA.
    const s = [...state.sessions.values()].filter((x) => x.stage === 'captcha').pop();
    return c.json({ answer: s ? s.challenge.split('').reverse().join('') : null });
  });
  app.get('/__admin/stats', (c) => c.json({ apiCalls: state.apiCalls, rateHits: state.rateHits }));

  app.get('/', (c) => c.redirect('/contacts'));
  app.get('/login', (c) => c.html(loginPage()));
  app.post('/api/login', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const { username, password } = body as { username?: string; password?: string };
    if (!username || state.config.users[username] === undefined || state.config.users[username] !== password) {
      return c.json({ error: 'invalid_credentials' }, 401);
    }
    const sid = randomBytes(24).toString('base64url');
    const stage = state.config.captcha ? 'captcha' : state.config.otp ? 'otp' : 'ok';
    const challenge = randomBytes(4).toString('hex').toUpperCase().slice(0, 5);
    state.sessions.set(sid, { user: username, csrf: randomBytes(24).toString('base64url'), stage, challenge });
    setCookie(c, 'sid', sid, { httpOnly: true, path: '/', sameSite: 'Lax' });
    return c.json({ next: stage === 'captcha' ? '/challenge' : stage === 'otp' ? '/otp' : '/contacts' });
  });

  app.get('/challenge', (c) => {
    const s = session(c);
    if (!s) return c.redirect('/login');
    return c.html(challengePage(s[1].challenge));
  });
  app.post('/api/challenge', async (c) => {
    const s = session(c);
    if (!s || s[1].stage !== 'captcha') return c.json({ error: 'no_challenge' }, 400);
    const { answer } = (await c.req.json().catch(() => ({}))) as { answer?: string };
    if ((answer ?? '').trim().toUpperCase() !== s[1].challenge.split('').reverse().join('')) return c.json({ error: 'wrong_answer' }, 400);
    s[1].stage = state.config.otp ? 'otp' : 'ok';
    return c.json({ next: s[1].stage === 'otp' ? '/otp' : '/contacts' });
  });

  app.get('/otp', (c) => {
    const s = session(c);
    if (!s) return c.redirect('/login');
    return c.html(otpPage());
  });
  app.post('/api/otp', async (c) => {
    const s = session(c);
    if (!s || s[1].stage !== 'otp') return c.json({ error: 'no_otp' }, 400);
    const { code } = (await c.req.json().catch(() => ({}))) as { code?: string };
    if (code !== state.config.otpCode) return c.json({ error: 'wrong_code' }, 400);
    s[1].stage = 'ok';
    return c.json({ next: '/contacts' });
  });

  const pageGuard = (c: any): Response | Session => {
    const s = session(c);
    if (!s) return c.redirect('/login?next=' + encodeURIComponent(c.req.path));
    if (s[1].stage === 'captcha') return c.redirect('/challenge');
    if (s[1].stage === 'otp') return c.redirect('/otp');
    return s[1];
  };
  app.get('/contacts', (c) => {
    const g = pageGuard(c);
    if (g instanceof Response) return g;
    return c.html(contactsPage(g.csrf));
  });
  app.get('/contacts/new', (c) => {
    const g = pageGuard(c);
    if (g instanceof Response) return g;
    return c.html(newContactPage(g.csrf, state.config.apiV2Only ? '/api/v2/contacts' : '/api/contacts'));
  });

  // Tracking endpoint: sets extra cookies. Real sites do this a lot.
  app.get('/track', (c) => {
    setCookie(c, '_trk_id', randomBytes(16).toString('hex'), { path: '/' });
    setCookie(c, '_trk_session', randomBytes(16).toString('hex'), { path: '/' });
    setCookie(c, 'ab_bucket', 'B', { path: '/' });
    return c.body(null, 204);
  });

  // API guard: session, CSRF header, rate limit, injected 5xx.
  app.use('/api/*', async (c, next) => {
    const p = c.req.path;
    if (p === '/api/login' || p === '/api/challenge' || p === '/api/otp') return next();
    state.apiCalls++;
    const s = session(c);
    if (!s || s[1].stage !== 'ok') return c.json({ error: 'unauthorized' }, 401);
    if (c.req.header('x-csrf-token') !== s[1].csrf) return c.json({ error: 'bad_csrf' }, 403);
    if (state.config.rateLimitMax > 0) {
      const now = Date.now();
      const list = (rate.get(s[0]) ?? []).filter((t) => now - t < state.config.rateLimitWindowMs);
      if (list.length >= state.config.rateLimitMax) {
        state.rateHits++;
        c.header('Retry-After', String(state.config.retryAfterSec));
        return c.json({ error: 'rate_limited' }, 429);
      }
      list.push(now);
      rate.set(s[0], list);
    }
    if (state.config.fail5xx > 0) {
      state.config.fail5xx--;
      return c.json({ error: 'unavailable' }, 503);
    }
    c.set('session' as never, s[1] as never);
    return next();
  });

  app.get('/api/me', (c) => {
    const s = session(c)!;
    return c.json({ username: s[1].user, plan: 'pro' });
  });
  // A Django-style token answer. The page fetches it so captures contain JWTs.
  app.get('/api/session-token', (c) => {
    const s = session(c)!;
    return c.json({ refresh: fakeJwt(s[1].user), access: fakeJwt(s[1].user) });
  });

  app.get('/api/contacts', (c) => {
    const updatedSince = c.req.query('updatedSince');
    const q = (c.req.query('q') ?? '').trim().toLowerCase();
    const page = Math.max(1, Number(c.req.query('page') ?? '1') || 1);
    const pageSize = 10;
    let list = state.contacts.slice();
    if (updatedSince) {
      const t = Date.parse(updatedSince);
      if (Number.isNaN(t)) return c.json({ error: 'bad_date' }, 400);
      list = list.filter((x) => Date.parse(x.updatedAt) >= t);
    }
    if (q) list = list.filter((x) => x.email.toLowerCase() === q || x.email.toLowerCase().includes(q) || x.name.toLowerCase().includes(q));
    const total = list.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const items = list.slice((page - 1) * pageSize, page * pageSize);
    if (state.config.schemaV2) {
      return c.json({ data: items.map((x) => ({ ...x, id: String(x.id) })), meta: { page, total } });
    }
    return c.json({ items, page, pageSize, total, totalPages });
  });

  const createContact = async (c: any) => {
    if (state.config.failNextCreate > 0) {
      state.config.failNextCreate--;
      return c.json({ error: 'unavailable' }, 503);
    }
    const body = (await c.req.json().catch(() => null)) as Partial<Contact> | null;
    if (!body || typeof body.email !== 'string' || !body.email.includes('@') || typeof body.name !== 'string' || !body.name) {
      return c.json({ error: 'invalid', fields: ['name', 'email'] }, 422);
    }
    const contact: Contact = {
      id: state.contacts.reduce((m, x) => Math.max(m, x.id), 0) + 1,
      name: body.name,
      email: body.email.toLowerCase(),
      company: typeof body.company === 'string' ? body.company : '',
      updatedAt: new Date().toISOString(),
    };
    state.contacts.push(contact);
    if (state.config.createAnswerV2) return c.json({ result: { contactId: contact.id } }, 201);
    return c.json(contact, 201);
  };
  app.post('/api/contacts', async (c) => (state.config.apiV2Only ? c.json({ error: 'gone', use: '/api/v2/contacts' }, 410) : createContact(c)));
  app.post('/api/v2/contacts', createContact);

  function reset() {
    state.contacts = seedContacts();
    state.sessions.clear();
    rate.clear();
    state.apiCalls = 0;
    state.rateHits = 0;
    state.config = { ...DEFAULT_CONFIG, ...initial, users: { ...DEFAULT_CONFIG.users, ...(initial.users ?? {}) } };
  }
  function configure(patch: Partial<MockCrmConfig>) {
    state.config = { ...state.config, ...patch, users: { ...state.config.users, ...(patch.users ?? {}) } };
  }

  return { app, state, reset, configure };
}

/** Start the mock CRM on a port (0 = random). */
export async function startMockCrm(config: Partial<MockCrmConfig> = {}, port = 0): Promise<MockCrm> {
  const crm = createMockCrm(config);
  const server: ServerType = await new Promise((resolve) => {
    const s = serve({ fetch: crm.app.fetch, port, hostname: '127.0.0.1' }, () => resolve(s));
  });
  const addr = server.address() as AddressInfo;
  return {
    ...crm,
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
