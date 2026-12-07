// Recipe format, defined with zod. A recipe is a JSON list of code steps.
// Recipes never contain secrets: logins are referenced by id, and session
// values are templates like {{session.csrf}} that resolve inside the page.
import { z } from 'zod';

export const RECIPE_SCHEMA_VERSION = 1;

export const Locator = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('role'), role: z.string(), name: z.string().optional(), exact: z.boolean().optional() }),
  z.object({ kind: z.literal('label'), text: z.string(), exact: z.boolean().optional() }),
  z.object({ kind: z.literal('placeholder'), text: z.string() }),
  z.object({ kind: z.literal('testid'), id: z.string() }),
  z.object({ kind: z.literal('text'), text: z.string() }),
  z.object({ kind: z.literal('css'), selector: z.string() }),
]);
export type Locator = z.infer<typeof Locator>;

export const Condition = z.object({
  left: z.string().describe('a template, for example {{steps.find.answer.items[0].id}}'),
  op: z.enum(['exists', 'notExists', 'eq', 'ne', 'gt', 'lt', 'nonEmpty', 'empty', 'some']),
  right: z.unknown().optional(),
  /** For op "some": an item of the left array whose field equals a template value. */
  where: z.object({ path: z.string(), equals: z.string() }).optional(),
});
export type Condition = z.infer<typeof Condition>;

export const Body = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }),
  z.object({ type: z.literal('json'), value: z.unknown() }),
  z.object({ type: z.literal('form'), value: z.array(z.tuple([z.string(), z.string()])) }),
  z.object({ type: z.literal('text'), value: z.string() }),
]);
export type Body = z.infer<typeof Body>;

export const RequestStep = z.object({
  id: z.string().regex(/^[a-zA-Z][\w]*$/),
  kind: z.literal('request'),
  intent: z.string(),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  url: z.string().describe('URL template'),
  /** Exact origin the call was captured from. Session headers go only to this origin. */
  origin: z.string(),
  body: Body.default({ type: 'none' }),
  headersFrom: z.enum(['session', 'none']).default('session'),
  expect: z.object({
    status: z.array(z.number().int()).min(1),
    schema: z.record(z.string(), z.unknown()).optional(),
  }),
  /** True for every non-GET step. Sensitive steps are never healed and never re-run blindly. */
  sensitive: z.boolean(),
  skipIf: Condition.optional(),
  /** Template for the duplicate-guard key. Stored before the call. */
  idempotencyKey: z.string().optional(),
  /** Step to re-run after a write to read back its result (used after a UI fallback). */
  verifyWith: z.string().optional(),
  paginate: z
    .object({
      param: z.string(),
      itemsPath: z.string(),
      totalPagesPath: z.string().optional(),
      maxPages: z.number().int().positive().default(50),
    })
    .optional(),
  /** Key in recipe.ui.fallbacks to use when this step fails with a schema change. */
  fallback: z.string().optional(),
});
export type RequestStep = z.infer<typeof RequestStep>;

export const UiStep = z.object({
  id: z.string(),
  kind: z.literal('ui'),
  intent: z.string(),
  action: z.enum(['goto', 'click', 'fill', 'press', 'select', 'check', 'waitFor']),
  locators: z.array(Locator).default([]),
  value: z.string().optional().describe('template'),
  url: z.string().optional(),
  key: z.string().optional(),
  sensitive: z.boolean().default(false),
});
export type UiStep = z.infer<typeof UiStep>;

export const HumanKind = z.enum(['captcha', 'secret_input', 'login_assist', 'otp']);
export type HumanKind = z.infer<typeof HumanKind>;

export const HumanStep = z.object({
  id: z.string(),
  kind: z.literal('human'),
  intent: z.string(),
  human: HumanKind,
  /** For secret_input and otp: where the value goes, and the label shown to the person. */
  field: z.object({ locators: z.array(Locator).min(1), label: z.string() }).optional(),
  /** Optional: click this after the value is typed (for example "Sign in"). */
  submit: z.array(Locator).optional(),
  timeoutSec: z.number().int().positive().default(900),
});
export type HumanStep = z.infer<typeof HumanStep>;

export const Step = z.discriminatedUnion('kind', [RequestStep, UiStep, HumanStep]);
export type Step = z.infer<typeof Step>;

export const SessionSource = z.discriminatedUnion('from', [
  z.object({ from: z.literal('meta'), name: z.string() }),
  z.object({ from: z.literal('cookie'), name: z.string() }),
  z.object({ from: z.literal('localStorage'), key: z.string() }),
  z.object({ from: z.literal('sessionStorage'), key: z.string() }),
]);
export type SessionSource = z.infer<typeof SessionSource>;

export const Checkpoint = z.object({
  match: z.object({ urlIncludes: z.string().optional(), textIncludes: z.string().optional() }),
  human: HumanKind,
  field: z.object({ locators: z.array(Locator).min(1), label: z.string() }).optional(),
  submit: z.array(Locator).optional(),
  label: z.string().optional(),
});
export type Checkpoint = z.infer<typeof Checkpoint>;

export const InputSpec = z.object({
  name: z.string().regex(/^[a-zA-Z][\w]*$/),
  type: z.enum(['string', 'number', 'date', 'boolean']).default('string'),
  example: z.unknown().optional(),
  description: z.string().optional(),
});

export const Recipe = z.object({
  schemaVersion: z.literal(RECIPE_SCHEMA_VERSION),
  name: z.string(),
  description: z.string().optional(),
  site: z.string().describe('origin, for example https://crm.example.com'),
  /** Login (credential) id, for example "cred_x". Never a secret. */
  login: z.string().nullable(),
  startUrl: z.string(),
  inputs: z.array(InputSpec),
  steps: z.array(Step).min(1),
  outputs: z.record(z.string(), z.string()),
  ui: z.object({ fallbacks: z.record(z.string(), z.array(z.union([UiStep, HumanStep]))) }).default({ fallbacks: {} }),
  session: z
    .object({
      headers: z.record(z.string(), z.string()).default({}),
      sources: z.record(z.string(), SessionSource).default({}),
    })
    .default({ headers: {}, sources: {} }),
  checkpoints: z.array(Checkpoint).default([]),
  /** Per-site request budget. The runner spaces calls to stay under it. */
  rateLimit: z.object({ rps: z.number().positive(), burst: z.number().int().positive().default(1) }).optional(),
  meta: z.record(z.string(), z.unknown()).default({}),
});
export type Recipe = z.infer<typeof Recipe>;
export type RecipeInput = z.input<typeof Recipe>;

export function parseRecipe(v: unknown): Recipe {
  return Recipe.parse(v);
}

/** Every write needs a duplicate guard: a skipIf read-check or an idempotency key. */
export function checkRecipeRules(r: Recipe): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const s of r.steps) {
    if (ids.has(s.id)) problems.push(`duplicate step id ${s.id}`);
    ids.add(s.id);
    if (s.kind === 'request') {
      if (s.method !== 'GET' && !s.sensitive) problems.push(`step ${s.id}: non-GET steps must be sensitive`);
      if (s.method !== 'GET' && !s.skipIf && !s.idempotencyKey) problems.push(`step ${s.id}: write has no duplicate guard`);
      if (new URL(s.origin).origin !== s.origin) problems.push(`step ${s.id}: origin must be an exact origin`);
    }
  }
  const text = JSON.stringify(r);
  if (/\[REDACTED:(password|secret|otp)\]/.test(text)) problems.push('recipe contains a redacted secret placeholder; use a login flow');
  return problems;
}
