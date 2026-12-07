// Field matcher (no AI). For each value in a kept call, find where it comes from:
// a typed input, an earlier answer, the session, or a constant.
// The output is templates like {{input.email}} or {{steps.<callId>.answer.items[0].id}}.
import type { Capture, CapturedCall } from '../capture/types.ts';
import { PLACEHOLDER_RE } from '../redact/redact.ts';
import type { TimelineCall } from './timeline.ts';

export type SourceKind = 'input' | 'response' | 'session' | 'secret' | 'constant';

export interface Slot {
  callId: string;
  location: string; // "query.page", "body.email", "path.2", "header.x-csrf-token"
  value: unknown;
  source: SourceKind;
  template: unknown;
  trivial: boolean;
}

export interface InputDef {
  name: string;
  value: unknown;
  fields: string[];
  type: 'string' | 'number' | 'date' | 'boolean';
}

export interface MatchedCall {
  callId: string;
  urlTemplate: string;
  body: { type: 'none' } | { type: 'json'; value: unknown } | { type: 'form'; value: [string, string][] } | { type: 'text'; value: string };
  sessionHeaders: Record<string, string>; // header name -> session key
  slots: Slot[];
  usesSecret: boolean;
}

export interface MatchResult {
  inputs: InputDef[];
  calls: MatchedCall[];
  stats: { slots: number; linked: number; constants: number; trivialConstants: number; bySource: Record<SourceKind, number>; linkedPct: number };
}

const GENERIC_FIELDS = new Set(['q', 'search', 'query', 'value', 'filter', 'term', 'keyword']);
const TRIVIAL_KEYS = /^(page|limit|offset|size|pagesize|per_?page|sort|order|dir|format|lang|locale)$/i;

/** Map a header (or body key) to a session key name, for example x-csrf-token -> csrf. */
export function sessionKeyFor(placeholderType: string, headerName: string): string {
  if (placeholderType === 'csrf') return 'csrf';
  if (/^authorization$/i.test(headerName)) return 'bearer';
  return headerName.replace(/^x-/i, '').replace(/[^a-zA-Z0-9]+(.)/g, (_m, c: string) => c.toUpperCase());
}

export function collectInputs(capture: Capture): InputDef[] {
  const byValue = new Map<string, InputDef>();
  for (const a of capture.actions) {
    if ((a.type !== 'fill' && a.type !== 'select') || a.sensitive || a.value === undefined || a.value === '') continue;
    const key = a.value;
    const field = a.field ?? 'value';
    const existing = byValue.get(key);
    if (existing) {
      if (!existing.fields.includes(field)) existing.fields.push(field);
      if (GENERIC_FIELDS.has(existing.name) && !GENERIC_FIELDS.has(field)) existing.name = field;
    } else {
      byValue.set(key, { name: field, value: a.value, fields: [field], type: /^\d{4}-\d{2}-\d{2}$/.test(a.value) ? 'date' : 'string' });
    }
  }
  // Unique names.
  const seen = new Map<string, number>();
  for (const d of byValue.values()) {
    const n = seen.get(d.name) ?? 0;
    seen.set(d.name, n + 1);
    if (n > 0) d.name = `${d.name}${n + 1}`;
  }
  return [...byValue.values()];
}

/** Leaves of a JSON value with their paths. */
export function leaves(v: unknown, base = ''): { path: string; key: string; value: unknown }[] {
  const out: { path: string; key: string; value: unknown }[] = [];
  const walk = (x: unknown, p: string, key: string) => {
    if (Array.isArray(x)) x.forEach((y, i) => walk(y, `${p}[${i}]`, key));
    else if (x && typeof x === 'object') for (const [k, y] of Object.entries(x)) walk(y, p ? `${p}.${k}` : k, k);
    else out.push({ path: p, key, value: x });
  };
  walk(v, base, '');
  return out;
}

function distinctive(value: unknown, key: string): boolean {
  if (typeof value === 'number') return /id$/i.test(key) || Math.abs(value) >= 1000;
  if (typeof value === 'string') return value.length >= 4 && !PLACEHOLDER_RE.test(value);
  return false;
}

function isTrivial(location: string, value: unknown): boolean {
  const key = location.split('.').pop() ?? '';
  if (TRIVIAL_KEYS.test(key)) return true;
  if (typeof value === 'boolean' || value === null || value === '' || value === undefined) return true;
  if (typeof value === 'number' && Math.abs(value) < 10) return true;
  if (typeof value === 'string' && /^\d{1,2}$/.test(value)) return true;
  return false;
}

export function matchFields(capture: Capture, kept: TimelineCall[]): MatchResult {
  const inputs = collectInputs(capture);
  const calls: MatchedCall[] = [];
  const prior: CapturedCall[] = [];
  const stats: MatchResult['stats'] = {
    slots: 0,
    linked: 0,
    constants: 0,
    trivialConstants: 0,
    bySource: { input: 0, response: 0, session: 0, secret: 0, constant: 0 },
    linkedPct: 0,
  };

  const sourceOf = (callId: string, location: string, value: unknown): Slot => {
    const key = location.split('.').pop() ?? '';
    const mk = (source: SourceKind, template: unknown): Slot => ({ callId, location, value, source, template, trivial: isTrivial(location, value) });
    if (typeof value === 'string') {
      const ph = PLACEHOLDER_RE.exec(value);
      if (ph) {
        const t = ph[1];
        if (t === 'password' || t === 'secret' || t === 'otp') return mk('secret', value);
        return mk('session', `{{session.${t === 'csrf' ? 'csrf' : sessionKeyFor(t, key)}}}`);
      }
    }
    // 1. typed input (exact)
    for (const inp of inputs) {
      if (value === inp.value || (typeof value === 'number' && String(value) === inp.value)) return mk('input', `{{input.${inp.name}}}`);
    }
    // 1b. typed input inside a longer string
    if (typeof value === 'string') {
      for (const inp of inputs) {
        const iv = String(inp.value);
        if (iv.length >= 3 && value.includes(iv)) return mk('input', value.split(iv).join(`{{input.${inp.name}}}`));
      }
    }
    // 2. earlier answer, most recent first
    if (distinctive(value, location.startsWith('path.') ? 'id' : key)) {
      for (let i = prior.length - 1; i >= 0; i--) {
        const p = prior[i];
        if (p.responseBody.type !== 'json') continue;
        const hit = leaves(p.responseBody.value).find((l) => l.value === value || (typeof l.value === 'number' && String(l.value) === value));
        if (hit) return mk('response', `{{steps.${p.id}.answer.${hit.path}}}`);
      }
    }
    return mk('constant', value);
  };

  for (const { call } of kept) {
    const slots: Slot[] = [];
    const u = new URL(call.url);
    // Path segments
    const segs = u.pathname.split('/');
    const tplSegs = segs.map((seg, i) => {
      if (!seg) return seg;
      const decoded = decodeURIComponent(seg);
      const val: unknown = /^\d+$/.test(decoded) ? Number(decoded) : decoded;
      const s = sourceOf(call.id, `path.${i}`, val);
      if (s.source === 'constant') return seg;
      slots.push(s);
      return String(s.template);
    });
    // Query
    const q: string[] = [];
    for (const [k, v] of u.searchParams) {
      const s = sourceOf(call.id, `query.${k}`, v);
      slots.push(s);
      q.push(`${k}=${s.source === 'constant' ? encodeURIComponent(v) : String(s.template)}`);
    }
    const urlTemplate = `${u.origin}${tplSegs.join('/')}${q.length ? '?' + q.join('&') : ''}`;
    // Body
    let body: MatchedCall['body'] = { type: 'none' };
    let usesSecret = false;
    const rb = call.requestBody;
    if (rb.type === 'json') {
      const tpl = mapLeaves(rb.value, '', (path, v) => {
        const s = sourceOf(call.id, `body.${path}`, v);
        slots.push(s);
        if (s.source === 'secret') usesSecret = true;
        return s.template;
      });
      body = { type: 'json', value: tpl };
    } else if (rb.type === 'form') {
      body = {
        type: 'form',
        value: rb.value.map(([k, v]) => {
          const s = sourceOf(call.id, `body.${k}`, v);
          slots.push(s);
          if (s.source === 'secret') usesSecret = true;
          return [k, String(s.template)] as [string, string];
        }),
      };
    } else if (rb.type === 'text') body = { type: 'text', value: rb.value };
    // Session headers
    const sessionHeaders: Record<string, string> = {};
    for (const [name, v] of Object.entries(call.requestHeaders)) {
      const ph = PLACEHOLDER_RE.exec(v);
      if (!ph || ph[1] === 'cookie') continue;
      const keyName = sessionKeyFor(ph[1], name);
      sessionHeaders[name] = keyName;
      slots.push({ callId: call.id, location: `header.${name}`, value: v, source: 'session', template: `{{session.${keyName}}}`, trivial: false });
    }
    for (const s of slots) {
      stats.slots++;
      stats.bySource[s.source]++;
      if (s.source === 'constant') {
        stats.constants++;
        if (s.trivial) stats.trivialConstants++;
      } else stats.linked++;
    }
    calls.push({ callId: call.id, urlTemplate, body, sessionHeaders, slots, usesSecret });
    prior.push(call);
  }
  const denom = stats.slots - stats.trivialConstants;
  stats.linkedPct = denom > 0 ? Math.round((stats.linked / denom) * 1000) / 10 : 100;
  return { inputs, calls, stats };
}

function mapLeaves(v: unknown, path: string, fn: (path: string, v: unknown) => unknown): unknown {
  if (Array.isArray(v)) return v.map((x, i) => mapLeaves(x, `${path}[${i}]`, fn));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = mapLeaves(x, path ? `${path}.${k}` : k, fn);
    return out;
  }
  return fn(path, v);
}
