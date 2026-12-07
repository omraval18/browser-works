// HTTP API (Hono). No product UI: only the viewer page.
// Auth: when BW_API_TOKEN is set, API routes need "Authorization: Bearer <token>".
// Viewer routes use the per-run viewer token.
import { Hono, type Context } from 'hono';
import { serve, type ServerType } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { BrowserWorks } from '../app.ts';
import { viewerHtml } from './viewer.ts';
import { attachScreencast } from './screencast.ts';
import { captures } from '../db/schema.ts';
import { compile } from '../compile/compiler.ts';
import { explore } from '../explore/explorer.ts';
import type { Capture } from '../capture/types.ts';

const bearer = (c: Context) => (c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, '') || null;

export function createApi(app: BrowserWorks) {
  const api = new Hono();
  const apiToken = process.env.BW_API_TOKEN;
  const explorations = new Map<string, { status: string; captureId?: string; error?: string; viewerToken?: string }>();

  // Never log bodies. Errors return a short message, never the request.
  api.onError((err, c) => c.json({ error: err instanceof z.ZodError ? 'invalid_request' : 'error', message: err instanceof z.ZodError ? err.issues.map((i) => i.message).join('; ') : app.redactorFor(null).string(err.message) }, 400));

  const requireApi = async (c: Context, next: () => Promise<void>) => {
    if (apiToken && bearer(c) !== apiToken) return c.json({ error: 'unauthorized' }, 401);
    await next();
  };
  const viewerOrApi = async (c: Context, runId: string) => (!!apiToken && bearer(c) === apiToken) || (await app.verifyViewerToken(runId, bearer(c)));

  api.get('/health', (c) => c.json({ ok: true, engine: app.engine.name, model: app.model?.name ?? null }));

  api.post('/credentials', requireApi, async (c) => {
    const b = z
      .object({ id: z.string().optional(), site: z.string().url(), username: z.string(), loginUrl: z.string().url(), loginFlow: z.unknown().optional(), secret: z.string().optional(), saveSecret: z.boolean().default(false) })
      .parse(await c.req.json());
    const id = await app.addCredential(b);
    return c.json({ id, savedSecret: !!(b.secret && b.saveSecret) }, 201);
  });

  api.post('/recipes', requireApi, async (c) => c.json(await app.saveRecipe(await c.req.json()), 201));
  api.get('/recipes/:id', requireApi, async (c) => {
    const r = await app.getRecipe(c.req.param('id')!);
    return r ? c.json(r) : c.json({ error: 'not_found' }, 404);
  });

  api.post('/recipes/:id/runs', requireApi, async (c) => {
    const b = z.object({ items: z.array(z.record(z.string(), z.unknown())).min(1), credentialId: z.string().nullable().optional() }).parse(await c.req.json());
    const r = await app.startRun(c.req.param('id')!, b.items, { credentialId: b.credentialId, trigger: 'api' });
    return c.json({ runId: r.runId, itemIds: r.itemIds, viewerToken: r.viewerToken, viewerUrl: `/viewer/${r.runId}#token=${r.viewerToken}` }, 202);
  });

  api.post('/recipes/:id/prove', requireApi, async (c) => {
    const b = z.object({ items: z.array(z.record(z.string(), z.unknown())).min(1).max(2), credentialId: z.string().nullable().optional() }).parse(await c.req.json());
    return c.json(await app.prove(c.req.param('id')!, b.items, { credentialId: b.credentialId }));
  });

  api.post('/recipes/:id/schedules', requireApi, async (c) => {
    const b = z.object({ cron: z.string(), items: z.array(z.record(z.string(), z.unknown())).min(1), credentialId: z.string().nullable().optional() }).parse(await c.req.json());
    return c.json({ id: await app.addSchedule(c.req.param('id')!, b.cron, b.items, b.credentialId) }, 201);
  });

  api.get('/runs/:id', requireApi, async (c) => {
    const r = await app.getRun(c.req.param('id')!);
    if (!r) return c.json({ error: 'not_found' }, 404);
    return c.json({ ...r, openHumanSteps: app.human.openSteps(r.id) });
  });

  // Human steps: complete (CAPTCHA, login assist) or cancel.
  api.post('/runs/:id/human-steps/:stepId', async (c) => {
    const runId = c.req.param('id')!;
    if (!(await viewerOrApi(c, runId))) return c.json({ error: 'unauthorized' }, 401);
    const b = z.object({ action: z.enum(['done', 'cancel']).default('done') }).parse(await c.req.json().catch(() => ({})));
    const ok = await app.human.complete(runId, c.req.param('stepId')!, b.action);
    return ok ? c.json({ ok: true }) : c.json({ error: 'not_open' }, 409);
  });

  // Secure input. Viewer token only. The value is typed into the page and dropped.
  // The response never echoes it and nothing here logs it.
  api.post('/runs/:id/human-steps/:stepId/secret', async (c) => {
    const runId = c.req.param('id')!;
    if (!(await app.verifyViewerToken(runId, bearer(c)))) return c.json({ error: 'unauthorized' }, 401);
    let value: unknown;
    try {
      value = ((await c.req.json()) as { value?: unknown }).value;
    } catch {
      return c.json({ error: 'invalid_request' }, 400);
    }
    if (typeof value !== 'string' || !value) return c.json({ error: 'invalid_request' }, 400);
    const r = await app.human.submitSecret(runId, c.req.param('stepId')!, value);
    value = undefined;
    if (r === 'ok') return c.body(null, 204);
    return c.json({ error: r }, r === 'not_found' ? 404 : 409);
  });

  api.get('/viewer/:runId', (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    return c.html(viewerHtml(c.req.param('runId')!));
  });

  // Phase 1 over HTTP: AI or person drives (scripted drivers are code, see the CLI and tests).
  api.post('/explore', requireApi, async (c) => {
    const b = z
      .object({
        task: z.string(),
        site: z.string().url(),
        startUrl: z.string().url(),
        credentialId: z.string().nullable().default(null),
        driver: z.enum(['ai', 'person']),
        example: z.record(z.string(), z.unknown()).optional(),
      })
      .parse(await c.req.json());
    if (b.driver === 'ai' && !app.model) return c.json({ error: 'no_model', message: 'set ANTHROPIC_API_KEY or use driver "person"' }, 400);
    const live = new Promise<{ explorationId: string; viewerToken: string }>((resolve) => {
      explore(app, { ...b, model: app.model, onLive: resolve })
        .then((r) => explorations.set(r.explorationId, { status: 'captured', captureId: r.capture.id }))
        .catch((e) => {
          void live.then((l) => explorations.set(l.explorationId, { status: 'failed', error: app.redactorFor(b.credentialId).string(String(e?.message ?? e)) }));
        });
    });
    const { explorationId, viewerToken } = await live;
    explorations.set(explorationId, { status: 'running' });
    return c.json({ explorationId, viewerUrl: `/viewer/${explorationId}#token=${viewerToken}`, viewerToken }, 202);
  });
  api.get('/explore/:id', requireApi, (c) => c.json(explorations.get(c.req.param('id')!) ?? { status: 'unknown' }));
  api.post('/explore/:id/finish', requireApi, async (c) => {
    await app.signal(`explore:${c.req.param('id')!}:done`, {});
    return c.json({ ok: true });
  });

  api.post('/captures/:id/compile', requireApi, async (c) => {
    const b = z.object({ name: z.string(), login: z.string().nullable().default(null), useModel: z.boolean().default(true) }).parse(await c.req.json());
    const [row] = await app.db.select().from(captures).where(eq(captures.id, c.req.param('id')!));
    if (!row) return c.json({ error: 'not_found' }, 404);
    const res = await compile(row.body as Capture, { name: b.name, login: b.login, model: b.useModel ? app.model : null });
    const saved = await app.saveRecipe(res.recipe);
    return c.json({ ...saved, compiledBy: res.compiledBy, notes: res.notes, linkedPct: res.match.stats.linkedPct }, 201);
  });

  return api;
}

export async function startServer(app: BrowserWorks, port = Number(process.env.PORT ?? 4000)): Promise<{ url: string; close(): Promise<void> }> {
  const api = createApi(app);
  const sc = attachScreencast(app);
  const server: ServerType = await new Promise((resolve) => {
    const s = serve({ fetch: api.fetch, port, hostname: process.env.HOST ?? '127.0.0.1' }, () => resolve(s));
  });
  server.on('upgrade', (req, socket, head) => void sc.onUpgrade(req, socket, head));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((r) => {
        sc.close();
        (server as any).closeAllConnections?.();
        server.close(() => r());
      }),
  };
}
