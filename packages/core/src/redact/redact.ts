// Redaction. Every captured value passes through here before it is stored,
// logged, or shown to a model. Order: redact first, then truncate.
//
// Placeholders are typed, for example "[REDACTED:csrf]". The field matcher
// uses the type to link a value to a session source such as {{session.csrf}}.

export type RedactionType =
  | 'secret'
  | 'password'
  | 'token'
  | 'csrf'
  | 'session'
  | 'cookie'
  | 'authorization'
  | 'jwt'
  | 'otp'
  | 'key';

export const placeholder = (type: RedactionType) => `[REDACTED:${type}]`;
export const PLACEHOLDER_RE = /\[REDACTED:([a-z]+)\]/;

/** Keys whose values are always redacted (substring match, case-insensitive). */
export const SENSITIVE_KEY_RE = /password|passwd|pwd|pass|pw|token|access|refresh|secret|session|sid|csrf|xsrf|key|ticket|otp/i;

/** Map a sensitive key to a placeholder type. */
export function keyType(key: string): RedactionType {
  const k = key.toLowerCase();
  if (/csrf|xsrf/.test(k)) return 'csrf';
  if (/password|passwd|pwd|pass|pw/.test(k)) return 'password';
  if (/otp/.test(k)) return 'otp';
  if (/session|sid/.test(k)) return 'session';
  if (/key/.test(k)) return 'key';
  if (/secret/.test(k)) return 'secret';
  return 'token';
}

/** Header rules: name match decides the placeholder. Returns null if the header is not sensitive by name. */
export function headerType(name: string): RedactionType | null {
  const n = name.toLowerCase();
  if (n === 'cookie' || n === 'set-cookie') return 'cookie';
  if (n === 'authorization' || n === 'proxy-authorization') return 'authorization';
  if (n.startsWith('x-csrf') || n.startsWith('x-xsrf')) return 'csrf';
  if (n.includes('token')) return 'token';
  if (n.includes('auth')) return 'authorization';
  if (n.includes('session')) return 'session';
  if (n.includes('key')) return 'key';
  return null;
}

const JWT_RE = /\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
// Candidate token: 24+ chars of [A-Za-z0-9_-] (with a few other chars allowed, see isHighEntropy).
const TOKEN_CANDIDATE_RE = /[A-Za-z0-9_\-+/=]{24,}/g;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function shannon(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/**
 * A long high-entropy token: 24+ chars, mostly [A-Za-z0-9_-], mixed letters
 * and digits, high Shannon entropy. UUIDs, pure numbers and pure words are kept,
 * because they are ids or text, not secrets.
 */
export function isHighEntropy(s: string): boolean {
  if (s.length < 24) return false;
  if (UUID_RE.test(s)) return false;
  const core = s.replace(/[^A-Za-z0-9_-]/g, '');
  if (core.length / s.length < 0.9) return false;
  if (/^\d+$/.test(core)) return false;
  if (/^[a-z_-]+$/i.test(core)) return false; // words, slugs
  if (!/\d/.test(core) || !/[A-Za-z]/.test(core)) return false;
  return shannon(s) >= 3.5;
}

/** All encodings of a known secret that may appear in captured text. */
export function secretVariants(secret: string): string[] {
  const set = new Set<string>();
  const add = (v: string) => {
    if (v && v.length >= 1) set.add(v);
  };
  add(secret);
  add(encodeURIComponent(secret));
  // URLSearchParams form encoding: space -> '+', and ! ' ( ) ~ are encoded too.
  add(new URLSearchParams({ a: secret }).toString().slice(2));
  add(encodeURIComponent(secret).replace(/[!'()~]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()));
  add(encodeURIComponent(secret).replace(/%20/g, '+'));
  const json = JSON.stringify(secret).slice(1, -1);
  add(json);
  // JSON with non-ASCII escaped as \uXXXX.
  add(json.replace(/[\u007f-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')));
  // JSON-escaped, then URL-encoded (JSON inside a query or form field).
  add(encodeURIComponent(json));
  add(new URLSearchParams({ a: json }).toString().slice(2));
  add(Buffer.from(secret).toString('base64'));
  add(Buffer.from(secret).toString('base64url'));
  return [...set].sort((a, b) => b.length - a.length);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Build a regex for an encoded variant; percent escapes match in any hex case. */
function variantRe(v: string): string {
  return escapeRe(v).replace(/%([0-9A-Fa-f])([0-9A-Fa-f])/g, (_m, a: string, b: string) => `%[${a.toLowerCase()}${a.toUpperCase()}][${b.toLowerCase()}${b.toUpperCase()}]`);
}

export interface RedactorOptions {
  /** Known secret values (passwords, codes) of the login in use. Redacted by value in every encoding. */
  secrets?: Iterable<string>;
  /** Max length of a string after redaction. */
  maxString?: number;
}

export class Redactor {
  private secrets = new Set<string>();
  private secretRe: RegExp | null = null;
  readonly maxString: number;

  constructor(opts: RedactorOptions = {}) {
    for (const s of opts.secrets ?? []) this.addSecret(s);
    this.maxString = opts.maxString ?? 2000;
  }

  /** Register a secret value. It is kept in memory only. */
  addSecret(secret: string | undefined | null) {
    if (!secret || secret.length < 3) return; // too short to redact by value safely
    this.secrets.add(secret);
    const parts = [...this.secrets].flatMap(secretVariants);
    parts.sort((a, b) => b.length - a.length);
    this.secretRe = new RegExp(parts.map(variantRe).join('|'), 'g');
  }

  get secretCount() {
    return this.secrets.size;
  }

  /** Redact one string: known secrets, JWTs, high-entropy tokens. */
  string(s: string): string {
    let out = s;
    if (this.secretRe) out = out.replace(this.secretRe, placeholder('secret'));
    out = out.replace(JWT_RE, (m) => (looksLikeJwt(m) ? placeholder('jwt') : m));
    out = out.replace(TOKEN_CANDIDATE_RE, (m) => (isHighEntropy(m) ? placeholder('token') : m));
    return out;
  }

  /** Redact any JSON-like value. Keys matching SENSITIVE_KEY_RE get a typed placeholder. */
  value(v: unknown, parentKey?: string): unknown {
    if (parentKey !== undefined && SENSITIVE_KEY_RE.test(parentKey)) {
      if (v === null || v === undefined || v === '' || typeof v === 'boolean') return v;
      if (typeof v === 'object') return this.redactAllLeaves(v, keyType(parentKey));
      return placeholder(keyType(parentKey));
    }
    if (typeof v === 'string') return this.string(v);
    if (Array.isArray(v)) return v.map((x) => this.value(x));
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[this.string(k)] = this.value(x, k);
      return out;
    }
    return v;
  }

  private redactAllLeaves(v: unknown, type: RedactionType): unknown {
    if (Array.isArray(v)) return v.map((x) => this.redactAllLeaves(x, type));
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[k] = this.redactAllLeaves(x, type);
      return out;
    }
    if (v === null || v === undefined || typeof v === 'boolean') return v;
    return placeholder(type);
  }

  /** Redact headers. Values of sensitive header names are replaced; all others pass the string rules. */
  headers(h: Record<string, string | string[] | undefined>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [name, raw] of Object.entries(h)) {
      if (raw === undefined) continue;
      const value = Array.isArray(raw) ? raw.join(', ') : raw;
      const t = headerType(name);
      out[name.toLowerCase()] = t ? placeholder(t) : this.string(value);
    }
    return out;
  }

  /** Redact a URL: query values by key rules, then string rules on the rest. */
  url(u: string): string {
    let parsed: URL;
    try {
      parsed = new URL(u);
    } catch {
      return this.string(u);
    }
    // String rules on the raw URL first: catches encoded secrets in path or query.
    const pathRedacted = parsed.pathname.split('/').map((seg) => this.string(seg)).join('/');
    const params = new URLSearchParams(parsed.search);
    const outParams: [string, string][] = [];
    for (const [k, v] of params) {
      outParams.push([this.string(k), SENSITIVE_KEY_RE.test(k) && v !== '' ? placeholder(keyType(k)) : this.string(v)]);
    }
    const qs = outParams.map(([k, v]) => `${encodeURIComponent(k)}=${encodeQueryValue(v)}`).join('&');
    return `${parsed.origin}${pathRedacted}${qs ? '?' + qs : ''}`;
  }

  /**
   * Redact a request or response body given its content type.
   * Returns a structured body: JSON is parsed, forms become key/value pairs.
   */
  body(text: string | undefined | null, contentType = ''): CapturedBody {
    if (text === undefined || text === null || text === '') return { type: 'none' };
    // Value-based secrets first, on the raw text (catches every encoding).
    const raw = this.secretRe ? text.replace(this.secretRe, placeholder('secret')) : text;
    const ct = contentType.toLowerCase();
    if (ct.includes('json') || /^\s*[[{]/.test(raw)) {
      try {
        return { type: 'json', value: this.value(JSON.parse(raw)) };
      } catch {
        /* fall through */
      }
    }
    if (ct.includes('x-www-form-urlencoded')) {
      const pairs: [string, string][] = [];
      for (const [k, v] of new URLSearchParams(raw)) {
        pairs.push([this.string(k), SENSITIVE_KEY_RE.test(k) && v !== '' ? placeholder(keyType(k)) : this.string(v)]);
      }
      return { type: 'form', value: pairs };
    }
    if (ct.includes('html')) return { type: 'html', value: this.string(raw) };
    return { type: 'text', value: this.string(raw) };
  }
}

function encodeQueryValue(v: string): string {
  // Keep placeholders readable.
  return v.replace(/[^\w\-.~[\]:]/g, (c) => encodeURIComponent(c));
}

function looksLikeJwt(s: string): boolean {
  const [h] = s.split('.');
  try {
    const head = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
    return typeof head === 'object' && head !== null;
  } catch {
    // Three long base64url parts: treat as a token even without a JSON header.
    return s.split('.').every((p) => p.length >= 16);
  }
}

export type CapturedBody =
  | { type: 'none' }
  | { type: 'json'; value: unknown }
  | { type: 'form'; value: [string, string][] }
  | { type: 'text'; value: string }
  | { type: 'html'; value: string };

/** Truncate long strings and arrays. Call only on data that is already redacted. */
export function truncate(v: unknown, maxString = 2000, maxArray = 50): unknown {
  if (typeof v === 'string') return v.length > maxString ? v.slice(0, maxString) + `...[truncated ${v.length - maxString} chars]` : v;
  if (Array.isArray(v)) {
    const head = v.slice(0, maxArray).map((x) => truncate(x, maxString, maxArray));
    if (v.length > maxArray) head.push(`...[${v.length - maxArray} more items]`);
    return head;
  }
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = truncate(x, maxString, maxArray);
    return out;
  }
  return v;
}
