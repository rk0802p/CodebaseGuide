import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type NodePgDatabase, drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import * as schema from './schema.js';

export type AppDatabase = NodePgDatabase<typeof schema>;

export interface DatabaseClient {
  readonly db: AppDatabase;
  readonly pool: pg.Pool;
  close: () => Promise<void>;
}

const DEFAULT_MIGRATIONS_FOLDER = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../drizzle',
);

/**
 * Creates a pooled PostgreSQL + Drizzle ORM database client.
 *
 * @param connectionString - PostgreSQL connection URL.
 * @returns An object containing `db`, `pool`, and a `close()` helper.
 */
export function createDb(connectionString: string): DatabaseClient {
  const pool = new pg.Pool({ connectionString });
  const db = drizzle(pool, { schema });
  return {
    db,
    pool,
    close: async () => {
      await pool.end();
    },
  };
}

/**
 * Applies pending Drizzle migrations to the target PostgreSQL database.
 *
 * @param connectionString - PostgreSQL connection URL.
 * @param migrationsFolder - Optional path to the Drizzle migrations directory.
 */
export async function runMigrations(
  connectionString: string,
  migrationsFolder = DEFAULT_MIGRATIONS_FOLDER,
): Promise<void> {
  const client = createDb(connectionString);
  try {
    await migrate(client.db, { migrationsFolder });
  } finally {
    await client.close();
  }
}

/**
 * Drops all user tables in `public` and the `drizzle` migration schema in the test
 * database, preserving installed extensions (e.g. `vector`), then re-applies migrations.
 *
 * @param testConnectionString - Connection URL for `codetour_test`.
 * @param migrationsFolder - Optional path to the Drizzle migrations directory.
 * @throws {Error} If the connection string does not target a test database.
 */
export async function resetTestDatabase(
  testConnectionString: string,
  migrationsFolder = DEFAULT_MIGRATIONS_FOLDER,
): Promise<void> {
  const parsed = new URL(testConnectionString);
  const dbName = parsed.pathname.replace(/^\//, '');
  if (!dbName.includes('test')) {
    throw new Error(`Refusing to reset non-test database "${dbName}"`);
  }

  const client = createDb(testConnectionString);
  try {
    const res = await client.pool.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public'`,
    );
    for (const row of res.rows) {
      const escaped = row.tablename.replace(/"/g, '""');
      await client.pool.query(`DROP TABLE IF EXISTS "public"."${escaped}" CASCADE`);
    }
    await client.pool.query('DROP SCHEMA IF EXISTS drizzle CASCADE');
    await migrate(client.db, { migrationsFolder });
  } finally {
    await client.close();
  }
}
