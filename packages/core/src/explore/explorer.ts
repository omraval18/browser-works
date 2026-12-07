// Phase 1: the explorer. A driver (AI, script, or a person in the live view)
// does the task once while capture runs. The result is a redacted Capture.
import { eq } from 'drizzle-orm';
import type { BrowserWorks } from '../app.ts';
import { Recorder } from '../capture/recorder.ts';
import type { Capture } from '../capture/types.ts';
import { BrowserTools } from './tools.ts';
import type { Model, ModelMessage, ModelTool } from '../model/types.ts';
import { RunLogger } from '../util/log.ts';
import { newId, newToken, sha256 } from '../util/crypto.ts';
import { runs, events } from '../db/schema.ts';
import { checkPage, type RunContext } from '../replay/runner.ts';
import { Login, LoginFlow } from '../replay/login.ts';
import { credentials } from '../db/schema.ts';
import { decrypt, loadKey } from '../util/crypto.ts';
import { Recipe, RECIPE_SCHEMA_VERSION } from '../recipe/schema.ts';
import path from 'node:path';

export type ScriptedDriver = (t: BrowserTools) => Promise<void>;

export interface ExploreOptions {
  task: string;
  site: string;
  startUrl: string;
  credentialId: string | null;
  driver: 'scripted' | 'ai' | 'person';
  script?: ScriptedDriver;
  model?: Model | null;
  /** Example values for the AI, for example { email: 'x@y.z' }. */
  example?: Record<string, unknown>;
  maxSteps?: number;
  /** Person mode: how long to wait for the person to finish. */
  personTimeoutMs?: number;
  /** Called with the exploration (run) id and viewer token once the session is live. */
  onLive?: (info: { explorationId: string; viewerToken: string }) => void;
}

export interface ExploreResult {
  capture: Capture;
  explorationId: string;
  summary?: string;
  steps: number;
}

export async function explore(app: BrowserWorks, o: ExploreOptions): Promise<ExploreResult> {
  // An exploration is a run row, so the live view and human-step API work the same way.
  const explorationId = newId('exp');
  const viewerToken = newToken();
  await app.db.insert(runs).values({ id: explorationId, recipeId: 'explore', recipeVersion: 0, credentialId: o.credentialId, trigger: `explore:${o.driver}`, viewerTokenHash: sha256(viewerToken), status: 'running' });
  const redactor = app.redactorFor(o.credentialId);
  const logger = new RunLogger(app.db, explorationId, null, redactor, path.join(app.outDir, 'logs'));
  const page = await app.host.open(o.credentialId ?? `anon_${explorationId}`);
  const waitForEvent = async (key: string, timeoutMs: number) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const [row] = await app.db.select().from(events).where(eq(events.key, key));
      if (row) return row.payload;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`timeout waiting for ${key}`);
  };
  const human = app.human.gate({ runId: explorationId, itemId: null, redactor, logger, waitForEvent });
  o.onLive?.({ explorationId, viewerToken });

  const recorder = new Recorder(page, { task: o.task, site: o.site, startUrl: o.startUrl, driver: o.driver, redactor, domActions: o.driver === 'person' });
  await recorder.start();

  // Sign in first if needed (the login calls are captured, redacted, and later dropped by the compiler).
  const fakeRecipe = Recipe.parse({ schemaVersion: RECIPE_SCHEMA_VERSION, name: 'explore', site: o.site, login: o.credentialId, startUrl: o.startUrl, inputs: [], steps: [{ id: 'noop', kind: 'ui', intent: 'noop', action: 'waitFor' }], outputs: {} });
  const ctx = { page, recipe: fakeRecipe, recipeId: 'explore', itemKey: explorationId, input: {}, logger, redactor, limiter: app.limiter, idem: null as never, human, login: null } as RunContext;
  if (o.credentialId) {
    const [row] = await app.db.select().from(credentials).where(eq(credentials.id, o.credentialId));
    if (row) {
      const key = loadKey();
      ctx.login = new Login(
        { id: row.id, site: row.site, username: row.username, loginUrl: row.loginUrl, loginFlow: LoginFlow.parse(row.loginFlow ?? {}) },
        { human, logger, redactor, secret: async () => (row.secretEnc && key ? decrypt(row.secretEnc, key) : null), checkPage: (p) => checkPage({ ...ctx, page: p }, { allowLogin: false }) },
      );
    }
  }
  await page.goto(o.startUrl, { waitUntil: 'domcontentloaded' });
  await checkPage(ctx);
  await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});

  const tools = new BrowserTools(page, recorder, human, redactor, o.site);
  let summary: string | undefined;
  let steps = 0;
  try {
    if (o.driver === 'scripted') {
      if (!o.script) throw new Error('scripted driver needs a script');
      await o.script(tools);
    } else if (o.driver === 'ai') {
      if (!o.model) throw new Error('AI driver needs a model (set ANTHROPIC_API_KEY)');
      const r = await aiDrive(o.model, tools, o, logger);
      summary = r.summary;
      steps = r.steps;
    } else {
      logger.log('info', 'person drives: do the task in the live view, then call POST /explore/:id/finish');
      await waitForEvent(`explore:${explorationId}:done`, o.personTimeoutMs ?? 30 * 60_000);
    }
  } finally {
    await tools.settle();
  }
  const capture = await recorder.stop();
  await app.saveCapture(capture);
  await app.db.update(runs).set({ status: 'succeeded', finishedAt: new Date() }).where(eq(runs.id, explorationId));
  await logger.flush();
  return { capture, explorationId, summary, steps };
}

const TOOLS: ModelTool[] = [
  { name: 'click', description: 'Click an element by its ref from the latest snapshot.', input_schema: { type: 'object', properties: { ref: { type: 'string' }, intent: { type: 'string' } }, required: ['ref'] } },
  {
    name: 'fill',
    description: 'Type a value into a text field by ref. Never use for passwords or one-time codes.',
    input_schema: { type: 'object', properties: { ref: { type: 'string' }, value: { type: 'string' }, intent: { type: 'string' } }, required: ['ref', 'value'] },
  },
  { name: 'press', description: 'Press a key (for example Enter) in an element by ref.', input_schema: { type: 'object', properties: { ref: { type: 'string' }, key: { type: 'string' } }, required: ['ref', 'key'] } },
  { name: 'goto', description: 'Open a URL on the site.', input_schema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } },
  {
    name: 'request_secret',
    description: 'Ask a person to type a password or one-time code into a field (by ref). You never see the value.',
    input_schema: { type: 'object', properties: { ref: { type: 'string' }, label: { type: 'string' } }, required: ['ref', 'label'] },
  },
  {
    name: 'request_human',
    description: 'Ask a person to solve a CAPTCHA or finish a login step in the live view. Never try to solve a CAPTCHA yourself.',
    input_schema: { type: 'object', properties: { kind: { type: 'string', enum: ['captcha', 'login_assist'] }, label: { type: 'string' } }, required: ['kind', 'label'] },
  },
  { name: 'done', description: 'Call when the task is finished.', input_schema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] } },
];

const SYSTEM = `You operate a web browser to do one task, once, so it can be recorded and replayed later by code.
You see an accessibility snapshot. Act on elements only by their ref (for example ref "e12"). Do not guess coordinates.
Rules:
- Do the task with the fewest actions, the way a careful person would, using the site's normal pages and forms.
- Never type passwords or one-time codes. Use request_secret.
- Never try to solve a CAPTCHA or security check. Use request_human.
- If the task says "if not present", first search for the record, then create it only if it is missing.
- After each action you get a fresh snapshot. Call done when the task is finished.`;

async function aiDrive(model: Model, tools: BrowserTools, o: ExploreOptions, logger: RunLogger): Promise<{ summary?: string; steps: number }> {
  const messages: ModelMessage[] = [{ role: 'user', text: `Task: ${o.task}\nExample values: ${JSON.stringify(o.example ?? {})}\n\nCurrent page:\n${await tools.snapshot()}` }];
  const max = o.maxSteps ?? 25;
  for (let step = 0; step < max; step++) {
    const turn = await model.turn({ system: SYSTEM, messages, tools: TOOLS });
    messages.push({ role: 'assistant', text: turn.text, toolCalls: turn.toolCalls, raw: turn.raw });
    if (turn.stop === 'refusal') throw new Error('the model refused the task');
    if (!turn.toolCalls.length) {
      messages.push({ role: 'user', text: 'Use a tool. Call done when the task is finished.' });
      continue;
    }
    const results: { id: string; content: string; isError?: boolean }[] = [];
    let finished: string | undefined;
    for (const call of turn.toolCalls) {
      const a = call.input as Record<string, string>;
      try {
        logger.log('info', `ai: ${call.name} ${a.ref ?? a.url ?? ''} ${a.intent ?? ''}`.trim());
        switch (call.name) {
          case 'click':
            await tools.click(a.ref, a.intent);
            break;
          case 'fill':
            await tools.fill(a.ref, a.value, a.intent);
            break;
          case 'press':
            await tools.press(a.ref, a.key);
            break;
          case 'goto':
            await tools.goto(a.url);
            break;
          case 'request_secret':
            await tools.requestSecret(a.ref, a.label);
            break;
          case 'request_human':
            await tools.requestHuman(a.kind as 'captcha', a.label);
            break;
          case 'done':
            finished = a.summary ?? 'done';
            break;
          default:
            throw new Error(`unknown tool ${call.name}`);
        }
        results.push({ id: call.id, content: finished ? 'ok' : `ok\n${await tools.snapshot()}` });
      } catch (e) {
        results.push({ id: call.id, content: `error: ${(e as Error).message}\n${await tools.snapshot().catch(() => '')}`, isError: true });
      }
    }
    messages.push({ role: 'user', toolResults: results });
    if (finished) return { summary: finished, steps: step + 1 };
  }
  throw new Error(`AI explorer did not finish in ${max} steps`);
}
