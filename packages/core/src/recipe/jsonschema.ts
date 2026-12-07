// Infer a JSON schema from a captured answer, and check answers against it.
// The schema is structural: types and required keys. Extra keys are allowed.
// Null values add no constraint, because one sample cannot tell the real type.
import { Ajv } from 'ajv';

export type JsonSchema = Record<string, unknown>;

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

export function inferSchema(v: unknown): JsonSchema {
  const t = typeOf(v);
  if (t === 'null' || t === 'undefined') return {};
  if (t === 'array') {
    const arr = v as unknown[];
    if (arr.length === 0) return { type: 'array' };
    return { type: 'array', items: mergeSchemas(arr.map(inferSchema)) };
  }
  if (t === 'object') {
    const props: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      props[k] = inferSchema(x);
      if (x !== null && x !== undefined) required.push(k);
    }
    return { type: 'object', properties: props, required };
  }
  if (t === 'integer') return { type: 'number' }; // ints and floats are both fine
  if (typeof v === 'string' && /^\[REDACTED:/.test(v)) return { type: 'string' };
  return { type: t };
}

/** Merge item schemas: a key is required only if all items have it. */
export function mergeSchemas(list: JsonSchema[]): JsonSchema {
  if (list.length === 0) return {};
  const types = new Set(list.map((s) => s.type).filter(Boolean));
  if (types.size !== 1) return {};
  const type = [...types][0];
  if (type === 'object') {
    const keys = new Set(list.flatMap((s) => Object.keys((s.properties as object) ?? {})));
    const props: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const k of keys) {
      const sub = list.map((s) => (s.properties as Record<string, JsonSchema>)?.[k]).filter(Boolean) as JsonSchema[];
      props[k] = mergeSchemas(sub);
      if (list.every((s) => ((s.required as string[]) ?? []).includes(k))) required.push(k);
    }
    return { type: 'object', properties: props, required };
  }
  if (type === 'array') {
    const items = list.map((s) => s.items).filter(Boolean) as JsonSchema[];
    return items.length ? { type: 'array', items: mergeSchemas(items) } : { type: 'array' };
  }
  return { type };
}

const ajv = new Ajv({ allErrors: false, strict: false });
const cache = new Map<string, ReturnType<typeof ajv.compile>>();

export function validate(schema: JsonSchema, value: unknown): { ok: true } | { ok: false; error: string } {
  const key = JSON.stringify(schema);
  let fn = cache.get(key);
  if (!fn) {
    fn = ajv.compile(schema);
    cache.set(key, fn);
  }
  if (fn(value)) return { ok: true };
  const e = fn.errors?.[0];
  return { ok: false, error: `${e?.instancePath || '/'} ${e?.message ?? 'invalid'}` };
}
