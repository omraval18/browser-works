// Postgres schema (Drizzle). No table stores a plain secret.
import { pgTable, text, integer, jsonb, timestamp, boolean, bigserial, primaryKey, index } from 'drizzle-orm/pg-core';

export const recipes = pgTable('recipes', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  site: text('site').notNull(),
  /** active | needs_rerecord */
  status: text('status').notNull().default('active'),
  statusReason: text('status_reason'),
  latestVersion: integer('latest_version').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const recipeVersions = pgTable(
  'recipe_versions',
  {
    recipeId: text('recipe_id').notNull(),
    version: integer('version').notNull(),
    body: jsonb('body').notNull(),
    /** draft | proven | failed */
    proof: text('proof').notNull().default('draft'),
    proofReport: jsonb('proof_report'),
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.recipeId, t.version] })],
);

export const captures = pgTable('captures', {
  id: text('id').primaryKey(),
  task: text('task').notNull(),
  site: text('site').notNull(),
  driver: text('driver').notNull(),
  /** Redacted capture. */
  body: jsonb('body').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const credentials = pgTable('credentials', {
  id: text('id').primaryKey(),
  site: text('site').notNull(),
  username: text('username').notNull(),
  loginUrl: text('login_url').notNull(),
  /** AES-256-GCM ciphertext. Only set when the owner explicitly saves the secret. */
  secretEnc: text('secret_enc'),
  loginFlow: jsonb('login_flow'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Encrypted browser session state (cookies, storage) per login. */
export const sessions = pgTable('sessions', {
  credentialId: text('credential_id').primaryKey(),
  stateEnc: text('state_enc').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const runs = pgTable('runs', {
  id: text('id').primaryKey(),
  recipeId: text('recipe_id').notNull(),
  recipeVersion: integer('recipe_version').notNull(),
  credentialId: text('credential_id'),
  /** queued | running | waiting_human | succeeded | failed | partial | blocked */
  status: text('status').notNull().default('queued'),
  trigger: text('trigger').notNull().default('api'),
  viewerTokenHash: text('viewer_token_hash').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
});

export const runItems = pgTable(
  'run_items',
  {
    id: text('id').primaryKey(),
    runId: text('run_id').notNull(),
    idx: integer('idx').notNull(),
    input: jsonb('input').notNull(),
    /** queued | running | waiting_human | succeeded | failed | blocked | skipped */
    status: text('status').notNull().default('queued'),
    output: jsonb('output'),
    error: text('error'),
    errorClass: text('error_class'),
    attempts: integer('attempts').notNull().default(0),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [index('run_items_run').on(t.runId)],
);

export const runLogs = pgTable(
  'run_logs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    runId: text('run_id').notNull(),
    itemId: text('item_id'),
    ts: timestamp('ts', { withTimezone: true }).notNull().defaultNow(),
    level: text('level').notNull(),
    msg: text('msg').notNull(),
    /** Redacted. */
    data: jsonb('data'),
  },
  (t) => [index('run_logs_run').on(t.runId)],
);

export const humanSteps = pgTable('human_steps', {
  id: text('id').primaryKey(),
  runId: text('run_id').notNull(),
  itemId: text('item_id'),
  kind: text('kind').notNull(),
  label: text('label').notNull(),
  /** open | done | cancelled | expired */
  status: text('status').notNull().default('open'),
  openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
  closedAt: timestamp('closed_at', { withTimezone: true }),
});

/** Duplicate guard for writes. Stored before the call. */
export const idempotencyKeys = pgTable('idempotency_keys', {
  key: text('key').primaryKey(),
  recipeId: text('recipe_id').notNull(),
  itemId: text('item_id'),
  /** pending | done */
  status: text('status').notNull(),
  /** Redacted answer. */
  answer: jsonb('answer'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

// In-process engine tables.
export const jobs = pgTable(
  'jobs',
  {
    id: text('id').primaryKey(),
    kind: text('kind').notNull(),
    payload: jsonb('payload').notNull(),
    concurrencyKey: text('concurrency_key'),
    /** queued | running | done | failed */
    status: text('status').notNull().default('queued'),
    runAt: timestamp('run_at', { withTimezone: true }).notNull().defaultNow(),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(3),
    lastError: text('last_error'),
    lockedAt: timestamp('locked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('jobs_status_run_at').on(t.status, t.runAt)],
);

export const events = pgTable('events', {
  key: text('key').primaryKey(),
  payload: jsonb('payload'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const schedules = pgTable('schedules', {
  id: text('id').primaryKey(),
  recipeId: text('recipe_id').notNull(),
  cron: text('cron').notNull(),
  items: jsonb('items').notNull(),
  credentialId: text('credential_id'),
  enabled: boolean('enabled').notNull().default(true),
  nextRunAt: timestamp('next_run_at', { withTimezone: true }).notNull(),
  lastRunAt: timestamp('last_run_at', { withTimezone: true }),
});
