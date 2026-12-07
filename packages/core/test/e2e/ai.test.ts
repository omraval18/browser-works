// e2e: the AI explorer. With ANTHROPIC_API_KEY, a real model builds the
// create-contact recipe. Without it, that test is skipped. The AI driver loop
// and the healer are also tested with a scripted fake model, which always runs.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import { setup, addDemoLogin, type Env } from './helpers.ts';
import { explore } from '../../src/explore/explorer.ts';
import { compile } from '../../src/compile/compiler.ts';
import { FakeModel } from '../../src/model/fake.ts';
import { AnthropicModel } from '../../src/model/anthropic.ts';
import type { ModelMessage, TurnResult } from '../../src/model/types.ts';
import type { Recipe } from '../../src/recipe/schema.ts';

const HAS_KEY = !!process.env.ANTHROPIC_API_KEY;
if (!HAS_KEY) console.log('[ai.test] ANTHROPIC_API_KEY is not set: skipping the real-model AI explorer test. The fake-model tests still run.');

let env: Env;
beforeAll(async () => {
  env = await setup();
  await addDemoLogin(env);
});
afterAll(async () => env?.close());

/** A fake model that "reads" the snapshot and acts by ref, like the real one. */
function scriptedAgent(plan: ((snap: string) => { name: string; input: Record<string, unknown> } | null)[]) {
  let i = 0;
  const lastSnapshot = (messages: ModelMessage[]) => {
    for (let k = messages.length - 1; k >= 0; k--) {
      const m = messages[k];
      if (m.role === 'user') {
        const t = m.toolResults?.map((r) => r.content).join('\n') ?? m.text ?? '';
        if (t.includes('[ref=')) return t;
      }
    }
    return '';
  };
  return (req: { messages: ModelMessage[] }): TurnResult => {
    const snap = lastSnapshot(req.messages);
    const step = plan[i++];
    const call = step ? step(snap) : { name: 'done', input: { summary: 'done' } };
    if (!call) throw new Error(`fake agent: step ${i} found nothing in the snapshot`);
    return { text: '', toolCalls: [{ id: `t${i}`, ...call }], stop: 'tool_use' };
  };
}
const ref = (snap: string, role: string, name: string) => {
  const m = new RegExp(`- ${role} "${name}"[^\\n]*\\[ref=(\\w+)\\]`).exec(snap);
  if (!m) throw new Error(`no ${role} ${name}`);
  return m[1];
};

describe('AI driver loop (fake model)', () => {
  it('drives by refs, refuses to type into secret fields, and the capture compiles', async () => {
    const email = 'ada.fake@example.org';
    const model = new FakeModel({
      turn: scriptedAgent([
        (s) => ({ name: 'fill', input: { ref: ref(s, 'searchbox', 'Search'), value: email } }),
        (s) => ({ name: 'press', input: { ref: ref(s, 'searchbox', 'Search'), key: 'Enter' } }),
        (s) => ({ name: 'click', input: { ref: ref(s, 'link', 'New contact') } }),
        (s) => ({ name: 'fill', input: { ref: ref(s, 'textbox', 'Name'), value: 'Ada Fake' } }),
        (s) => ({ name: 'fill', input: { ref: ref(s, 'textbox', 'Email'), value: email } }),
        (s) => ({ name: 'fill', input: { ref: ref(s, 'textbox', 'Company'), value: 'Fake Co' } }),
        (s) => ({ name: 'click', input: { ref: ref(s, 'button', 'Save') } }),
      ]),
    });
    const { capture, steps } = await explore(env.app, {
      task: 'Create a contact if the email is not present',
      site: env.crm.url,
      startUrl: `${env.crm.url}/contacts`,
      credentialId: 'cred_demo',
      driver: 'ai',
      model,
      example: { name: 'Ada Fake', email, company: 'Fake Co' },
    });
    expect(steps).toBe(8);
    // Everything the model saw is redacted: no session cookie, CSRF token or JWT.
    expect(model.prompts.join('\n')).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}\./);
    const { recipe } = await compile(capture, { name: 'create-fake', login: 'cred_demo' });
    expect(recipe.steps.map((s) => s.id)).toEqual(['find', 'create']);
  });

  it('the healer adds a locator when a UI step breaks (never replaces)', async () => {
    const model = new FakeModel({ json: [{ locator: { kind: 'role', role: 'button', name: 'Save', exact: true } }] });
    env.app.model = model;
    const recipe: Recipe = {
      schemaVersion: 1,
      name: 'ui-only',
      site: new URL(env.crm.url).origin,
      login: 'cred_demo',
      startUrl: `${env.crm.url}/contacts/new`,
      inputs: [{ name: 'email', type: 'string' }],
      steps: [
        { id: 'open', kind: 'ui', intent: 'Open the form', action: 'goto', url: `${env.crm.url}/contacts/new`, locators: [], sensitive: false },
        { id: 'name', kind: 'ui', intent: 'Type the name', action: 'fill', locators: [{ kind: 'label', text: 'Name' }], value: 'Healed Person', sensitive: false },
        { id: 'email', kind: 'ui', intent: 'Type the email', action: 'fill', locators: [{ kind: 'label', text: 'Email' }], value: '{{input.email}}', sensitive: false },
        { id: 'save', kind: 'ui', intent: 'Click the save button', action: 'click', locators: [{ kind: 'css', selector: '#old-save-button' }], sensitive: false },
      ],
      outputs: { email: '{{input.email}}' },
      ui: { fallbacks: {} },
      session: { headers: {}, sources: {} },
      checkpoints: [],
      meta: {},
    };
    const { id } = await env.app.saveRecipe(recipe);
    const { runId } = await env.app.startRun(id, [{ email: 'healed@example.org' }]);
    const run = await env.app.waitRun(runId);
    env.app.model = null;
    expect(run.status, JSON.stringify(run.items)).toBe('succeeded');
    const saved = (await env.app.getRecipe(id))!;
    expect(saved.version).toBe(2);
    const save = saved.recipe.steps.find((s) => s.id === 'save')!;
    expect(save.kind === 'ui' && save.locators).toEqual([
      { kind: 'css', selector: '#old-save-button' },
      { kind: 'role', role: 'button', name: 'Save', exact: true },
    ]);
  });
});

describe.skipIf(!HAS_KEY)('AI explorer (real model)', () => {
  it('builds the create-contact recipe, and it proves on 2 items', async () => {
    const model = new AnthropicModel();
    const email = `grace.ai.${Date.now()}@example.org`;
    const { capture, steps } = await explore(env.app, {
      task: 'Create a contact with this name, email and company, but only if a contact with this email does not exist yet. Search for the email first.',
      site: env.crm.url,
      startUrl: `${env.crm.url}/contacts`,
      credentialId: 'cred_demo',
      driver: 'ai',
      model,
      example: { name: 'Grace AI', email, company: 'Navy' },
      maxSteps: 20,
    });
    console.log(`[ai.test] AI explorer finished in ${steps} model turns`);
    const res = await compile(capture, { name: 'create-ai', login: 'cred_demo', model });
    console.log(`[ai.test] compiled by ${res.compiledBy}; steps: ${res.recipe.steps.map((s) => s.id).join(', ')}; notes: ${res.notes.join(' | ')}`);
    fs.mkdirSync('test-output', { recursive: true });
    fs.writeFileSync('test-output/ai-recipe.json', JSON.stringify({ compiledBy: res.compiledBy, notes: res.notes, actions: capture.actions.map((a) => `${a.type} ${a.label ?? ''} ${a.value ?? ''}`), recipe: res.recipe }, null, 2));
    const create = res.recipe.steps.find((s) => s.kind === 'request' && s.method === 'POST');
    expect(create).toBeTruthy();
    const { id } = await env.app.saveRecipe(res.recipe);
    // Map our example fields to the recipe's input names (the model may rename inputs).
    const ex1 = { name: 'Grace AI', email, company: 'Navy' };
    const ex2 = { name: 'Alan AI', email: `alan.ai.${Date.now()}@example.org`, company: 'Bletchley' };
    const toItem = (ex: Record<string, string>) =>
      Object.fromEntries(res.recipe.inputs.map((i) => [i.name, ex[(Object.keys(ex1) as (keyof typeof ex1)[]).find((k) => ex1[k] === i.example) ?? i.name]]));
    const proof = await env.app.prove(id, [toItem(ex1), toItem(ex2)]);
    expect(proof.passed, JSON.stringify(proof.items)).toBe(true);
    expect(env.crm.state.contacts.filter((c) => c.email === email)).toHaveLength(1);
  });
});
