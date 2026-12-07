// Database: Postgres (postgres.js) when DATABASE_URL is set, else PGlite
// (Postgres in WASM, in memory or in a folder). Both use the same Drizzle schema.
import { drizzle as drizzlePg } from 'drizzle-orm/postgres-js';
import { migrate as migratePg } from 'drizzle-orm/postgres-js/migrator';
import { drizzle as drizzleLite } from 'drizzle-orm/pglite';
import { migrate as migrateLite } from 'drizzle-orm/pglite/migrator';
import { sql } from 'drizzle-orm';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import * as schema from './schema.ts';

export type Db = PgDatabase<any, typeof schema>;
export { schema };

const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../drizzle');

export interface DbHandle {
  db: Db;
  kind: 'postgres' | 'pglite';
  close(): Promise<void>;
  /** All rows of all tables, as JSON text. Used by leak tests. */
  dump(): Promise<string>;
}

export async function openDb(opts: { url?: string; pgliteDir?: string; reset?: boolean } = {}): Promise<DbHandle> {
  const url = opts.url ?? process.env.DATABASE_URL;
  let handle: Omit<DbHandle, 'dump'>;
  if (url) {
    const client = postgres(url, { max: 10, onnotice: () => {} });
    const db = drizzlePg(client, { schema }) as unknown as Db;
    if (opts.reset) await db.execute(sql`drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;`);
    await migratePg(db as any, { migrationsFolder: MIGRATIONS });
    handle = { db, kind: 'postgres', close: () => client.end({ timeout: 2 }) };
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    const client = new PGlite(opts.pgliteDir);
    const db = drizzleLite(client, { schema }) as unknown as Db;
    await migrateLite(db as any, { migrationsFolder: MIGRATIONS });
    handle = { db, kind: 'pglite', close: () => client.close() };
  }
  return {
    ...handle,
    async dump() {
      const out: Record<string, unknown[]> = {};
      for (const [name, table] of Object.entries(schema)) {
        out[name] = await handle.db.select().from(table as any);
      }
      return JSON.stringify(out);
    },
  };
}
