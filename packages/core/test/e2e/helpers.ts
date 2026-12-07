import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { startMockCrm, type MockCrm, type MockCrmConfig } from '@bw/mock-crm';
import { BrowserWorks } from '../../src/app.ts';
import { startServer } from '../../src/server/http.ts';
import type { BrowserTools } from '../../src/explore/tools.ts';
import type { Model } from '../../src/model/types.ts';

export const TEST_DB = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;

export interface Env {
  crm: MockCrm;
  app: BrowserWorks;
  api: { url: string; close(): Promise<void> };
  dataDir: string;
  close(): Promise<void>;
}

export async function setup(opts: { crm?: Partial<MockCrmConfig>; model?: Model | null } = {}): Promise<Env> {
  process.env.BW_SECRET_KEY ??= randomBytes(32).toString('hex');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-test-'));
  const crm = await startMockCrm(opts.crm ?? {});
  const app = await new BrowserWorks({ dataDir, databaseUrl: TEST_DB, resetDb: !!TEST_DB, model: opts.model ?? null, retryBaseMs: 200 }).init();
  const api = await startServer(app, 0);
  return {
    crm,
    app,
    api,
    dataDir,
    async close() {
      await api.close();
      await app.close();
      await crm.close();
    },
  };
}

export async function addDemoLogin(env: Env, id = 'cred_demo', opts: { username?: string; password?: string; save?: boolean } = {}) {
  return env.app.addCredential({
    id,
    site: env.crm.url,
    username: opts.username ?? 'demo',
    loginUrl: `${env.crm.url}/login`,
    secret: opts.save === false ? undefined : (opts.password ?? 'demo-pass'),
    saveSecret: opts.save !== false,
  });
}

/** Scripted driver: list contacts updated since a date (visits two pages). */
export const listContactsScript = (since: string) => async (t: BrowserTools) => {
  await t.goto('/contacts', 'Open the contacts list');
  await t.fill(await t.ref('textbox', 'Updated since'), since, 'Filter by update date');
  await t.click(await t.ref('button', 'Apply'), 'Apply the filter');
  await t.click(await t.ref('button', 'Next'), 'Next page');
};

/** Scripted driver: create a contact if the email is not present. */
export const createContactScript = (c: { name: string; email: string; company: string }) => async (t: BrowserTools) => {
  await t.goto('/contacts', 'Open the contacts list');
  const search = await t.ref('searchbox', 'Search');
  await t.fill(search, c.email, 'Search for the email');
  await t.press(search, 'Enter', 'Run the search');
  await t.page.waitForTimeout(300);
  await t.click(await t.ref('link', 'New contact'), 'Open the create form');
  await t.fill(await t.ref('textbox', 'Name'), c.name);
  await t.fill(await t.ref('textbox', 'Email'), c.email);
  await t.fill(await t.ref('textbox', 'Company'), c.company);
  await t.click(await t.ref('button', 'Save'), 'Save the contact');
  await t.page.getByText(/Saved contact #\d+/).waitFor();
};

export async function json(url: string, init: RequestInit & { token?: string } = {}) {
  const r = await fetch(url, { ...init, headers: { 'content-type': 'application/json', ...(init.token ? { authorization: `Bearer ${init.token}` } : {}), ...(init.headers ?? {}) } });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null, text };
}

/** Grep every file under a folder for a string. Returns matching file paths. */
export function grepDir(dir: string, needle: string): string[] {
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        try {
          const buf = fs.readFileSync(p);
          if (buf.includes(needle) || buf.includes(Buffer.from(needle, 'utf16le'))) hits.push(p);
        } catch {
          /* locked file */
        }
      }
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return hits;
}
