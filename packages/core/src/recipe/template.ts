// Templates: {{input.email}}, {{steps.find.answer.items[0].id}}, {{session.csrf}}.
// "a || b" picks the first value that is not undefined, null or "".
// Literals: numbers, "strings", true, false, null.
// session.* and secret.* are never resolved here: session values resolve
// inside the page, and secrets resolve only in the secure fill path.
import type { Condition } from './schema.ts';

const TPL_RE = /\{\{\s*([^}]+?)\s*\}\}/g;
const WHOLE_RE = /^\{\{\s*([^}]+?)\s*\}\}$/;

export interface TemplateScope {
  input: Record<string, unknown>;
  steps: Record<string, { answer: unknown; status?: number; skipped?: boolean }>;
  run?: Record<string, unknown>;
  item?: Record<string, unknown>;
}

export class TemplateError extends Error {}

/** Parse "a.b[0].c" into ['a','b',0,'c']. */
export function parsePath(path: string): (string | number)[] {
  const out: (string | number)[] = [];
  const re = /([^.[\]]+)|\[(\d+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(path))) out.push(m[2] !== undefined ? Number(m[2]) : m[1]);
  return out;
}

export function getPath(obj: unknown, path: (string | number)[]): unknown {
  let cur: unknown = obj;
  for (const p of path) {
    if (cur === null || cur === undefined) return undefined;
    if (p === 'length' && (Array.isArray(cur) || typeof cur === 'string')) {
      cur = (cur as unknown[]).length;
      continue;
    }
    cur = (cur as Record<string | number, unknown>)[p];
  }
  return cur;
}

function literal(expr: string): { ok: boolean; value?: unknown } {
  if (/^-?\d+(\.\d+)?$/.test(expr)) return { ok: true, value: Number(expr) };
  if (/^"(.*)"$/.test(expr)) return { ok: true, value: JSON.parse(expr) };
  if (expr === 'true') return { ok: true, value: true };
  if (expr === 'false') return { ok: true, value: false };
  if (expr === 'null') return { ok: true, value: null };
  return { ok: false };
}

/** Evaluate one expression inside {{ }}. */
export function evalExpr(expr: string, scope: TemplateScope): unknown {
  for (const part of expr.split('||').map((s) => s.trim())) {
    const lit = literal(part);
    let v: unknown;
    if (lit.ok) v = lit.value;
    else {
      const path = parsePath(part);
      const root = path[0];
      if (root === 'session' || root === 'secret') throw new TemplateError(`${root}.* cannot be resolved outside the page`);
      if (root !== 'input' && root !== 'steps' && root !== 'run' && root !== 'item') throw new TemplateError(`unknown template root: ${String(root)}`);
      v = getPath(scope, path);
    }
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

/**
 * Render a template string. A string that is one whole template keeps the
 * value's type (number, object). Session/secret templates are left as markers
 * when keepSession is true, so the page can fill them in.
 */
export function render(tpl: string, scope: TemplateScope, opts: { keepSession?: boolean; strict?: boolean } = {}): unknown {
  const whole = WHOLE_RE.exec(tpl);
  if (whole) {
    if (opts.keepSession && /^(session)\./.test(whole[1])) return sessionMarker(whole[1]);
    const v = evalExpr(whole[1], scope);
    if (v === undefined && opts.strict !== false) throw new TemplateError(`template ${tpl} resolved to nothing`);
    return v;
  }
  return tpl.replace(TPL_RE, (_m, expr: string) => {
    if (opts.keepSession && /^session\./.test(expr)) return sessionMarker(expr);
    const v = evalExpr(expr, scope);
    if (v === undefined && opts.strict !== false) throw new TemplateError(`template {{${expr}}} resolved to nothing`);
    return v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  });
}

/** Render every string in a JSON value. */
export function renderDeep(v: unknown, scope: TemplateScope, opts: { keepSession?: boolean } = {}): unknown {
  if (typeof v === 'string') return render(v, scope, opts);
  if (Array.isArray(v)) return v.map((x) => renderDeep(x, scope, opts));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = renderDeep(x, scope, opts);
    return out;
  }
  return v;
}

/** URL render: values from templates are URL-encoded inside the query. */
export function renderUrl(tpl: string, scope: TemplateScope): string {
  const [base, query] = splitQuery(tpl);
  const b = String(render(base, scope));
  if (!query) return b;
  const parts = query.split('&').map((pair) => {
    const i = pair.indexOf('=');
    const k = i < 0 ? pair : pair.slice(0, i);
    const vt = i < 0 ? '' : pair.slice(i + 1);
    const v = render(vt, scope, { strict: false });
    if (v === undefined || v === '') return null; // optional param with no value: drop it
    return `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`;
  });
  const q = parts.filter(Boolean).join('&');
  return q ? `${b}?${q}` : b;
}

function splitQuery(tpl: string): [string, string] {
  // Split at the first "?" that is not inside {{ }}.
  let depth = 0;
  for (let i = 0; i < tpl.length; i++) {
    if (tpl.startsWith('{{', i)) depth++;
    if (tpl.startsWith('}}', i)) depth--;
    if (tpl[i] === '?' && depth === 0) return [tpl.slice(0, i), tpl.slice(i + 1)];
  }
  return [tpl, ''];
}

export const SESSION_MARK = '\u0000bw-session:';
export const sessionMarker = (expr: string) => `${SESSION_MARK}${expr.replace(/^session\./, '')}\u0000`;

/** List template expressions used in a value. */
export function templateRefs(v: unknown): string[] {
  const out: string[] = [];
  const walk = (x: unknown) => {
    if (typeof x === 'string') for (const m of x.matchAll(TPL_RE)) out.push(m[1]);
    else if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === 'object') Object.values(x).forEach(walk);
  };
  walk(v);
  return out;
}

/** Evaluate a condition. For "some", also return the matching item. */
export function evalCondition(c: Condition, scope: TemplateScope): { ok: boolean; match?: unknown } {
  if (c.op === 'some') {
    const list = render(c.left, scope, { strict: false });
    if (!Array.isArray(list) || !c.where) return { ok: false };
    const want = render(c.where.equals, scope, { strict: false });
    const norm = (x: unknown) => (typeof x === 'string' ? x.trim().toLowerCase() : x);
    const match = list.find((it) => norm(getPath(it, parsePath(c.where!.path))) === norm(want));
    return match === undefined ? { ok: false } : { ok: true, match };
  }
  return { ok: evalSimple(c, scope) };
}

function evalSimple(c: Condition, scope: TemplateScope): boolean {
  const v = render(c.left, scope, { strict: false });
  switch (c.op) {
    case 'exists':
      return v !== undefined && v !== null;
    case 'notExists':
      return v === undefined || v === null;
    case 'eq':
      return v === c.right;
    case 'ne':
      return v !== c.right;
    case 'gt':
      return Number(v) > Number(c.right);
    case 'lt':
      return Number(v) < Number(c.right);
    case 'nonEmpty':
      return Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== '';
    case 'empty':
      return Array.isArray(v) ? v.length === 0 : v === undefined || v === null || v === '';
    default:
      return false;
  }
}
