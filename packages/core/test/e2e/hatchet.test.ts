// e2e against a real Hatchet (Hatchet Lite). Gated: set HATCHET_IT=1 and the
// HATCHET_CLIENT_* variables (see README). Skipped otherwise.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMockCrm } from '@bw/mock-crm';
import { BrowserWorks } from '../../src/app.ts';
import { HatchetEngine } from '../../src/engine/hatchet.ts';
import { explore } from '../../src/explore/explorer.ts';
import { compile } from '../../src/compile/compiler.ts';
import { createContactScript, TEST_DB } from './helpers.ts';

const ON = process.env.HATCHET_IT === '1';
if (!ON) console.log('[hatchet.test] HATCHET_IT is not 1: skipping the Hatchet adapter test.');

describe.skipIf(!ON)('Hatchet engine', () => {
  it('runs a fan-out batch with concurrency 1 per login and no duplicates on re-run', async () => {
    const crm = await startMockCrm();
    const app = await new BrowserWorks({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'bw-h-')), databaseUrl: TEST_DB, resetDb: !!TEST_DB, engine: new HatchetEngine() }).init();
    try {
      await app.addCredential({ id: 'cred_demo', site: crm.url, username: 'demo', loginUrl: `${crm.url}/login`, secret: 'demo-pass', saveSecret: true });
      const { capture } = await explore(app, { task: 'create', site: crm.url, startUrl: `${crm.url}/contacts`, credentialId: 'cred_demo', driver: 'scripted', script: createContactScript({ name: 'H', email: 'h@example.org', company: 'H' }) });
      const { id } = await app.saveRecipe((await compile(capture, { name: 'create', login: 'cred_demo' })).recipe);
      const items = Array.from({ length: 5 }, (_, i) => ({ name: `H${i}`, email: `h${i}@example.net`, company: 'H' }));
      const before = crm.state.contacts.length;
      expect((await app.waitRun((await app.startRun(id, items)).runId, 300_000)).status).toBe('succeeded');
      expect((await app.waitRun((await app.startRun(id, items)).runId, 300_000)).status).toBe('succeeded');
      expect(crm.state.contacts.length).toBe(before + 5);
    } finally {
      await app.close();
      await crm.close();
    }
  });
});
