// Compiler: capture -> recipe. The model (if any) only picks relevant calls and
// names steps, inputs and outputs. Everything else is deterministic code:
// templates, pagination, duplicate guards, schemas, UI fallbacks.
import { z } from 'zod';
import type { Capture, CapturedAction, CapturedCall } from '../capture/types.ts';
import { buildTimeline, type Timeline, type TimelineCall } from './timeline.ts';
import { matchFields, leaves, type MatchResult, type MatchedCall } from './matcher.ts';
import { mergeSchemas, type JsonSchema } from '../recipe/jsonschema.ts';
import {
  RECIPE_SCHEMA_VERSION,
  Recipe,
  checkRecipeRules,
  type Condition,
  type HumanStep,
  type RequestStep,
  type SessionSource,
  type UiStep,
} from '../recipe/schema.ts';
import type { Model } from '../model/types.ts';
import { truncate } from '../redact/redact.ts';
import { templateRefs } from '../recipe/template.ts';

export interface CompileOptions {
  name: string;
  login: string | null;
  model?: Model | null;
  rateLimit?: { rps: number; burst?: number };
}

export interface CompileResult {
  recipe: Recipe;
  timeline: Timeline;
  match: MatchResult;
  compiledBy: 'model' | 'heuristics';
  notes: string[];
  /** Field-link stats over the calls the recipe uses (not page noise). */
  stats: { slots: number; linked: number; constants: number; trivialConstants: number; linkedPct: number };
}

interface Candidate {
  tc: TimelineCall;
  m: MatchedCall;
  isWrite: boolean;
  isLogin: boolean;
}

const LOGIN_URL = /\/(login|signin|sign-in|logout|auth|oauth|token|session-token)(\/|\?|$)/i;

export function isLoginCall(call: CapturedCall, m: MatchedCall): boolean {
  return m.usesSecret || LOGIN_URL.test(new URL(call.url).pathname);
}

function pathKey(url: string) {
  const u = new URL(url);
  return `${u.origin}${u.pathname}`;
}

/** Template URL without the pagination param. */
function stripParam(urlTemplate: string, param: string): string {
  const [base, q] = urlTemplate.split(/\?(.*)/s);
  if (!q) return urlTemplate;
  const kept = q.split('&').filter((p) => p.split('=')[0] !== param);
  return kept.length ? `${base}?${kept.join('&')}` : base;
}

function firstArrayPath(v: unknown): string | null {
  if (Array.isArray(v)) return '';
  if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) if (Array.isArray(x)) return k;
  }
  return null;
}

const ModelPick = z.object({
  steps: z.array(z.object({ callId: z.string(), name: z.string().regex(/^[a-zA-Z][\w]*$/), intent: z.string() })).min(1),
  inputs: z.record(z.string(), z.string().regex(/^[a-zA-Z][\w]*$/)).default({}),
  outputs: z.record(z.string().regex(/^[a-zA-Z][\w]*$/), z.string()).optional(),
  description: z.string().optional(),
});

export async function compile(capture: Capture, opts: CompileOptions): Promise<CompileResult> {
  const notes: string[] = [];
  const timeline = buildTimeline(capture);
  const match = matchFields(capture, timeline.kept);
  const byId = new Map(match.calls.map((m) => [m.callId, m]));
  const candidates: Candidate[] = timeline.kept.map((tc) => {
    const m = byId.get(tc.call.id)!;
    return { tc, m, isWrite: tc.call.method !== 'GET', isLogin: isLoginCall(tc.call, m) };
  });

  // Schemas per method+path, merged over every captured answer of that path.
  const schemaByPath = new Map<string, JsonSchema[]>();
  for (const { call } of timeline.kept) {
    if (!call.responseSchema || call.status >= 400) continue;
    const k = `${call.method} ${pathKey(call.url)}`;
    schemaByPath.set(k, [...(schemaByPath.get(k) ?? []), call.responseSchema]);
  }

  // 1. Pick relevant calls.
  let picked = heuristicPick(candidates);
  let compiledBy: CompileResult['compiledBy'] = 'heuristics';
  let modelNames: Map<string, { name: string; intent: string }> | null = null;
  let inputRenames: Record<string, string> = {};
  let modelOutputs: Record<string, string> | undefined;
  let description: string | undefined;
  if (opts.model) {
    try {
      const pick = await opts.model.json({
        system:
          'You turn a recorded browser session into a replayable recipe. You see redacted network calls. Pick the calls that do the task, in order, and name them. Prefer the API calls the page made. Skip analytics, config, login and duplicate calls. For a write, include the read call that checks whether the record already exists.',
        prompt: modelPrompt(capture, candidates, match),
        schema: ModelPick,
      });
      const valid = pick.steps.every((s) => candidates.some((c) => c.tc.call.id === s.callId && !c.isLogin));
      if (valid) {
        const chosen = new Set(pick.steps.map((s) => s.callId));
        // Keep pagination siblings of chosen calls, so the merge below still works.
        picked = candidates.filter(
          (c) => chosen.has(c.tc.call.id) || (picked.includes(c) && candidates.some((o) => chosen.has(o.tc.call.id) && o.tc.call.method === c.tc.call.method && o.tc.call.method === 'GET' && pathKey(o.tc.call.url) === pathKey(c.tc.call.url) && o.m.urlTemplate.replace(/[?&](page|p|offset)=[^&]*/, '') === c.m.urlTemplate.replace(/[?&](page|p|offset)=[^&]*/, ''))),
        );
        // Safety net: keep the read-check before each write even if the model left it out.
        const heur = heuristicPick(candidates);
        for (const w of picked.filter((c) => c.isWrite)) {
          const bodyInputs = new Set(w.m.slots.filter((x) => x.source === 'input').map((x) => String(x.template)));
          const guard = heur.filter((c) => !c.isWrite && c.tc.call.ts < w.tc.call.ts && c.m.slots.some((x) => x.source === 'input' && [...bodyInputs].some((b) => String(x.template).includes(b.slice(2, -2))))).pop();
          if (guard && !picked.includes(guard)) {
            picked = candidates.filter((c) => picked.includes(c) || c === guard);
            notes.push(`added read-check ${guard.tc.call.id} the model left out`);
          }
        }
        modelNames = new Map(pick.steps.map((s) => [s.callId, { name: s.name, intent: s.intent }]));
        inputRenames = pick.inputs;
        modelOutputs = pick.outputs;
        description = pick.description;
        compiledBy = 'model';
      } else notes.push('model picked unknown or login calls; used heuristics');
    } catch (e) {
      notes.push(`model compile failed (${(e as Error).message}); used heuristics`);
    }
  }

  const stats = { slots: 0, linked: 0, constants: 0, trivialConstants: 0, linkedPct: 100 };
  for (const c of picked) {
    for (const sl of c.m.slots) {
      stats.slots++;
      if (sl.source === 'constant') {
        stats.constants++;
        if (sl.trivial) stats.trivialConstants++;
      } else stats.linked++;
    }
  }
  if (stats.slots - stats.trivialConstants > 0) stats.linkedPct = Math.round((stats.linked / (stats.slots - stats.trivialConstants)) * 1000) / 10;

  // 2. Merge pagination siblings and duplicates.
  const groups: { lead: Candidate; pages: Candidate[]; pageParam?: string }[] = [];
  for (const c of picked) {
    const pageParam = [...new URL(c.tc.call.url).searchParams.keys()].find((k) => /^(page|p|pageNumber|offset)$/i.test(k));
    const key = pageParam ? stripParam(c.m.urlTemplate, pageParam) : c.m.urlTemplate;
    const g = groups.find((x) => !c.isWrite && x.lead.tc.call.method === c.tc.call.method && (x.pageParam ? stripParam(x.lead.m.urlTemplate, x.pageParam) : x.lead.m.urlTemplate) === key);
    if (g) {
      g.pages.push(c);
      g.pageParam ??= pageParam;
    } else groups.push({ lead: c, pages: [c], pageParam });
  }

  // 3. Build request steps.
  const used = new Set<string>();
  const uniq = (n: string) => {
    let name = n;
    for (let i = 2; used.has(name); i++) name = `${n}${i}`;
    used.add(name);
    return name;
  };
  const callToStep = new Map<string, string>();
  const steps: RequestStep[] = [];
  const writes = groups.filter((g) => g.lead.isWrite);
  for (const g of groups) {
    const { call } = g.lead.tc;
    const later = g.pages[g.pages.length - 1];
    const fromModel = modelNames?.get(call.id) ?? modelNames?.get(later.tc.call.id);
    const paginated = !!g.pageParam && g.pages.length > 1;
    const isFind = !g.lead.isWrite && writes.some((w) => groups.indexOf(w) > groups.indexOf(g));
    const base = fromModel?.name ?? (g.lead.isWrite ? ({ POST: 'create', PUT: 'update', PATCH: 'update', DELETE: 'remove' } as Record<string, string>)[call.method] ?? 'write' : paginated ? 'list' : isFind ? 'find' : 'get');
    const id = uniq(base);
    for (const p of g.pages) callToStep.set(p.tc.call.id, id);
    const answerSample = later.tc.call.responseBody.type === 'json' ? later.tc.call.responseBody.value : undefined;
    const schemas = schemaByPath.get(`${call.method} ${pathKey(call.url)}`) ?? [];
    const schema = schemas.length ? mergeSchemas(schemas) : undefined;
    const step: RequestStep = {
      id,
      kind: 'request',
      intent: fromModel?.intent ?? describeIntent(g.lead.tc.action, call, paginated),
      method: call.method as RequestStep['method'],
      url: paginated ? stripParam(later.m.urlTemplate, g.pageParam!) : later.m.urlTemplate,
      origin: call.origin,
      body: later.m.body.type === 'text' ? { type: 'text', value: later.m.body.value } : (later.m.body as RequestStep['body']),
      headersFrom: Object.keys(later.m.sessionHeaders).length ? 'session' : 'none',
      expect: { status: [later.tc.call.status], ...(schema && Object.keys(schema).length ? { schema } : {}) },
      sensitive: call.method !== 'GET',
    };
    if (paginated) {
      const itemsPath = firstArrayPath(answerSample) ?? 'items';
      const totalPagesPath = answerSample && typeof answerSample === 'object' ? Object.keys(answerSample).find((k) => /^(totalPages|pages|pageCount|lastPage)$/i.test(k)) : undefined;
      step.paginate = { param: g.pageParam!, itemsPath, totalPagesPath, maxPages: 50 };
    }
    steps.push(step);
  }

  // Rewrite answer references from call ids to step ids.
  const rewrite = (s: string) => s.replace(/steps\.(call_[\w]+)\.answer/g, (_m, cid: string) => `steps.${callToStep.get(cid) ?? cid}.answer`);
  for (const s of steps) {
    s.url = rewrite(s.url);
    if (s.body.type === 'json') s.body = { type: 'json', value: JSON.parse(rewrite(JSON.stringify(s.body.value))) };
    if (s.body.type === 'form') s.body = { type: 'form', value: s.body.value.map(([k, v]) => [k, rewrite(v)] as [string, string]) };
  }
  for (const s of steps) {
    for (const ref of templateRefs([s.url, s.body])) {
      const m = /^steps\.(\w+)\./.exec(ref);
      if (m && !steps.some((x) => x.id === m[1])) notes.push(`step ${s.id} uses an answer of a dropped call (${m[1]})`);
    }
  }

  // 4. Inputs.
  const usedInputs = new Set(steps.flatMap((s) => templateRefs([s.url, s.body])).filter((r) => r.startsWith('input.')).map((r) => r.split('.')[1]));
  const inputs = match.inputs
    .filter((i) => usedInputs.has(i.name))
    .map((i) => ({ name: inputRenames[i.name] ?? i.name, type: i.type, example: i.value }));
  const renameInput = (s: string) => s.replace(/\{\{\s*input\.(\w+)/g, (_m, n: string) => `{{input.${inputRenames[n] ?? n}`);
  for (const s of steps) {
    s.url = renameInput(s.url);
    if (s.body.type === 'json') s.body = { type: 'json', value: JSON.parse(renameInput(JSON.stringify(s.body.value))) };
    if (s.body.type === 'form') s.body = { type: 'form', value: s.body.value.map(([k, v]) => [k, renameInput(v)] as [string, string]) };
  }

  // 5. Duplicate guards for writes: a read-check (skipIf) and an idempotency key.
  for (const w of steps.filter((s) => s.sensitive)) {
    const bodyRefs = templateRefs(w.body).filter((r) => r.startsWith('input.'));
    const reads = steps.slice(0, steps.indexOf(w)).filter((s) => !s.sensitive);
    for (const r of reads.reverse()) {
      const shared = templateRefs([r.url]).filter((x) => bodyRefs.includes(x));
      if (!shared.length) continue;
      const items = r.expect.schema ? arrayPathInSchema(r.expect.schema) : null;
      const itemProps = items !== null && r.expect.schema ? itemKeys(r.expect.schema, items) : [];
      // The body key that carries the shared input, if items have the same key.
      const bodyKey = w.body.type === 'json' ? leaves(w.body.value).find((l) => typeof l.value === 'string' && (l.value as string).includes(`{{${shared[0]}}}`))?.key : undefined;
      const left = `{{steps.${r.id}.answer${items ? '.' + items : ''}}}`;
      const cond: Condition =
        bodyKey && itemProps.includes(bodyKey) ? { left, op: 'some', where: { path: bodyKey, equals: `{{${shared[0]}}}` } } : { left, op: 'nonEmpty' };
      w.skipIf = cond;
      w.verifyWith = r.id;
      break;
    }
    if (!w.skipIf) notes.push(`write ${w.id} has no read-check; it relies on the idempotency key only`);
    w.idempotencyKey = [w.id, ...bodyRefs.map((r) => `{{${r}}}`)].join('|');
  }

  // 6. Outputs.
  let outputs: Record<string, string> = {};
  const last = steps[steps.length - 1];
  if (modelOutputs && Object.values(modelOutputs).every((t) => templateRefs([t]).every((r) => /^steps\.(\w+)/.test(r) && steps.some((s) => r.startsWith(`steps.${s.id}.`) || r === `steps.${s.id}.answer`)))) {
    outputs = modelOutputs;
  } else if (last.sensitive) {
    const sample = candidates.find((c) => callToStep.get(c.tc.call.id) === last.id)?.tc.call.responseBody;
    const hasId = sample?.type === 'json' && sample.value && typeof sample.value === 'object' && 'id' in (sample.value as object);
    outputs = hasId ? { id: `{{steps.${last.id}.answer.id}}` } : { result: `{{steps.${last.id}.answer}}` };
  } else if (last.paginate) {
    outputs = { items: `{{steps.${last.id}.answer.${last.paginate.itemsPath}}}`, count: `{{steps.${last.id}.answer.${last.paginate.itemsPath}.length}}` };
  } else outputs = { result: `{{steps.${last.id}.answer}}` };

  // 7. Session headers and their sources.
  const session = { headers: {} as Record<string, string>, sources: {} as Record<string, SessionSource> };
  for (const g of groups) {
    for (const [header, key] of Object.entries(g.lead.m.sessionHeaders)) {
      session.headers[header] = header === 'authorization' ? `Bearer {{session.${key}}}` : `{{session.${key}}}`;
      const src = capture.sessionSources[header];
      if (src) session.sources[key] = src;
      else notes.push(`no source found for session header ${header}`);
    }
  }
  for (const [k, src] of Object.entries(capture.sessionSources)) {
    if (k.startsWith('body:') && !session.sources.csrf) session.sources.csrf = src;
  }

  // 8. UI fallbacks for writes: the actions that led to the call.
  const fallbacks: Record<string, (UiStep | HumanStep)[]> = {};
  for (const s of steps.filter((x) => x.sensitive)) {
    const cand = candidates.find((c) => callToStep.get(c.tc.call.id) === s.id);
    const ui = uiFallback(capture.actions, cand?.tc, match);
    if (ui.length) {
      fallbacks[s.id] = ui;
      s.fallback = s.id;
    }
  }

  const recipe = Recipe.parse({
    schemaVersion: RECIPE_SCHEMA_VERSION,
    name: opts.name,
    description: description ?? capture.task,
    site: new URL(capture.site).origin,
    login: opts.login,
    startUrl: capture.startUrl,
    inputs,
    steps,
    outputs,
    ui: { fallbacks },
    session,
    rateLimit: opts.rateLimit,
    meta: { captureId: capture.id, compiledBy, linkedPct: stats.linkedPct, fieldStats: stats, compiledAt: new Date().toISOString() },
  });
  const problems = checkRecipeRules(recipe);
  if (problems.length) throw new Error(`compiled recipe breaks rules: ${problems.join('; ')}`);
  return { recipe, timeline, match, compiledBy, notes, stats };
}

function heuristicPick(cands: Candidate[]): Candidate[] {
  const usable = cands.filter((c) => !c.isLogin && c.tc.call.status > 0 && c.tc.call.status < 400);
  const keep = new Set<Candidate>();
  for (const c of usable) {
    if (c.isWrite) keep.add(c);
    else if (c.m.slots.some((s) => s.source === 'input')) keep.add(c);
  }
  // Dependencies: reads whose answers later kept calls use.
  let changed = true;
  while (changed) {
    changed = false;
    for (const c of [...keep]) {
      for (const s of c.m.slots) {
        if (s.source !== 'response') continue;
        const cid = /steps\.(call_[\w]+)\./.exec(String(s.template))?.[1];
        const dep = usable.find((u) => u.tc.call.id === cid);
        if (dep && !keep.has(dep)) {
          keep.add(dep);
          changed = true;
        }
      }
    }
  }
  if (keep.size === 0) {
    // A read task with no inputs: the last JSON read linked to an action.
    const last = [...usable].reverse().find((c) => c.tc.action && c.tc.call.responseBody.type === 'json');
    if (last) keep.add(last);
  }
  return usable.filter((c) => keep.has(c));
}

function describeIntent(action: CapturedAction | null, call: CapturedCall, paginated: boolean): string {
  const path = new URL(call.url).pathname;
  const verb = call.method === 'GET' ? (paginated ? 'List all pages of' : 'Read') : call.method === 'POST' ? 'Create via' : `${call.method}`;
  const after = action ? ` (after ${action.type}${action.label ? ` "${action.label}"` : ''})` : '';
  return `${verb} ${path}${after}`;
}

function arrayPathInSchema(schema: JsonSchema): string | null {
  if (schema.type === 'array') return '';
  const props = (schema.properties ?? {}) as Record<string, JsonSchema>;
  for (const [k, v] of Object.entries(props)) if (v.type === 'array') return k;
  return null;
}

function itemKeys(schema: JsonSchema, path: string): string[] {
  const arr = path ? ((schema.properties as Record<string, JsonSchema>)[path] as JsonSchema) : schema;
  const items = arr?.items as JsonSchema | undefined;
  return Object.keys((items?.properties as object) ?? {});
}

function uiFallback(actions: CapturedAction[], tc: TimelineCall | undefined, match: MatchResult): UiStep[] {
  if (!tc?.action) return [];
  const end = actions.indexOf(tc.action);
  // Walk back to the last navigation (goto) or the start.
  let start = end;
  while (start > 0 && actions[start].type !== 'goto') start--;
  const slice = actions.slice(start, end + 1);
  const out: UiStep[] = [];
  if (slice[0]?.type !== 'goto') out.push({ id: 'ui0', kind: 'ui', intent: 'Open the page', action: 'goto', url: slice[0]?.pageUrl, locators: [], sensitive: false });
  for (const a of slice) {
    if (a.sensitive) return []; // never replay secrets from a fallback
    const value = a.value === undefined ? undefined : match.inputs.find((i) => i.value === a.value) ? `{{input.${match.inputs.find((i) => i.value === a.value)!.name}}}` : a.value;
    out.push({
      id: `ui${out.length}`,
      kind: 'ui',
      intent: a.intent ?? `${a.type} ${a.label ?? ''}`.trim(),
      action: a.type,
      locators: a.locators,
      value,
      url: a.type === 'goto' ? a.url : undefined,
      key: a.key,
      sensitive: false,
    });
  }
  return out;
}

function modelPrompt(capture: Capture, cands: Candidate[], match: MatchResult): string {
  const lines = cands.map((c) => {
    const call = c.tc.call;
    const answer = call.responseBody.type === 'json' ? JSON.stringify(truncate(call.responseBody.value, 80, 3)).slice(0, 600) : call.responseBody.type;
    return JSON.stringify({
      callId: call.id,
      method: call.method,
      url: c.m.urlTemplate,
      body: c.m.body.type === 'none' ? undefined : truncate(c.m.body, 200, 5),
      status: call.status,
      loginCall: c.isLogin || undefined,
      afterAction: c.tc.action ? `${c.tc.action.type} ${c.tc.action.label ?? ''}`.trim() : null,
      answer,
    });
  });
  return [
    `Task: ${capture.task}`,
    `Inputs found (name = example): ${match.inputs.map((i) => `${i.name} = ${JSON.stringify(i.value)}`).join(', ') || 'none'}`,
    'Calls in order (values already replaced by templates where code found a source):',
    ...lines,
    '',
    'Return JSON: {"steps":[{"callId":"...","name":"camelCase","intent":"one sentence"}], "inputs": {"oldName":"betterName"}, "description":"one sentence"}.',
    'Keep calls in time order. If the same list call was made for several pages, include every page call.',
  ].join('\n');
}
