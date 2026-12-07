// CLI. Everything else is the HTTP API. Run with: pnpm bw <command> [options]
import { parseArgs } from 'node:util';
import fs from 'node:fs';
import { eq } from 'drizzle-orm';
import { BrowserWorks } from './app.ts';
import { startServer } from './server/http.ts';
import { explore } from './explore/explorer.ts';
import { compile } from './compile/compiler.ts';
import { modelFromEnv } from './model/anthropic.ts';
import { captures } from './db/schema.ts';
import type { Capture } from './capture/types.ts';

const HELP = `browser-works CLI

  serve                                   start the HTTP API, viewer and engine (PORT, default 4000)
  credential --id ID --site URL --username U --login-url URL [--save-secret]
                                          add a login; with --save-secret the password is read from stdin
                                          and stored encrypted (needs BW_SECRET_KEY)
  record --task T --site URL --start-url URL [--login ID] --driver ai|person [--example JSON]
                                          phase 1: record a task once (AI needs ANTHROPIC_API_KEY)
  compile CAPTURE_ID --name NAME [--login ID] [--no-model]
  prove RECIPE_ID --items FILE.json       replay on item 1 and item 2
  run RECIPE_ID --items FILE.json [--login ID]
  schedule RECIPE_ID --cron "*/15 * * * *" --items FILE.json
`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    id: { type: 'string' },
    site: { type: 'string' },
    username: { type: 'string' },
    'login-url': { type: 'string' },
    'save-secret': { type: 'boolean', default: false },
    task: { type: 'string' },
    'start-url': { type: 'string' },
    login: { type: 'string' },
    driver: { type: 'string', default: 'person' },
    example: { type: 'string' },
    name: { type: 'string' },
    'no-model': { type: 'boolean', default: false },
    items: { type: 'string' },
    cron: { type: 'string' },
    help: { type: 'boolean', default: false },
  },
});

const [cmd, arg] = positionals;
if (!cmd || values.help) {
  console.log(HELP);
  process.exit(0);
}

const model = modelFromEnv();
const app = await new BrowserWorks({ model }).init();
const items = () => JSON.parse(fs.readFileSync(values.items!, 'utf8')) as Record<string, unknown>[];
const readStdin = async () => {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
};

try {
  switch (cmd) {
    case 'serve': {
      const s = await startServer(app);
      console.log(`browser-works API on ${s.url} (engine: ${app.engine.name}, model: ${model ? model.name : 'none; AI explorer off'})`);
      await new Promise(() => {});
      break;
    }
    case 'credential': {
      const secret = values['save-secret'] ? await readStdin() : undefined;
      const id = await app.addCredential({ id: values.id, site: values.site!, username: values.username!, loginUrl: values['login-url']!, secret, saveSecret: values['save-secret'] });
      console.log(JSON.stringify({ id, savedSecret: !!secret }));
      break;
    }
    case 'record': {
      const s = await startServer(app);
      const r = await explore(app, {
        task: values.task!,
        site: values.site!,
        startUrl: values['start-url'] ?? values.site!,
        credentialId: values.login ?? null,
        driver: values.driver as 'ai' | 'person',
        model,
        example: values.example ? JSON.parse(values.example) : undefined,
        onLive: ({ explorationId, viewerToken }) => console.log(`live view: ${s.url}/viewer/${explorationId}#token=${viewerToken}\nfinish (person mode): POST ${s.url}/explore/${explorationId}/finish`),
      });
      console.log(JSON.stringify({ captureId: r.capture.id, calls: r.capture.calls.length, actions: r.capture.actions.length }));
      await s.close();
      break;
    }
    case 'compile': {
      const [row] = await app.db.select().from(captures).where(eq(captures.id, arg));
      if (!row) throw new Error('capture not found');
      const res = await compile(row.body as Capture, { name: values.name ?? 'recipe', login: values.login ?? null, model: values['no-model'] ? null : model });
      const saved = await app.saveRecipe(res.recipe);
      console.log(JSON.stringify({ ...saved, compiledBy: res.compiledBy, linkedPct: res.stats.linkedPct, notes: res.notes }, null, 2));
      break;
    }
    case 'prove':
      console.log(JSON.stringify(await app.prove(arg, items(), { credentialId: values.login }), null, 2));
      break;
    case 'run': {
      const { runId } = await app.startRun(arg, items(), { credentialId: values.login });
      const run = await app.waitRun(runId, 60 * 60_000);
      console.log(JSON.stringify({ runId, status: run.status, items: run.items.map((i) => ({ status: i.status, output: i.output, error: i.error })) }, null, 2));
      break;
    }
    case 'schedule':
      console.log(JSON.stringify({ id: await app.addSchedule(arg, values.cron!, items(), values.login) }));
      console.log('The schedule fires while "serve" runs.');
      break;
    default:
      console.log(HELP);
  }
} finally {
  if (cmd !== 'serve') await app.close();
}
