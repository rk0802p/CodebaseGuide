import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { createDb, resetTestDatabase } from './client.js';

function getTestUrl(): string {
  const cfg = loadConfig();
  if (!cfg.testDatabaseUrl) {
    throw new Error('TEST_DATABASE_URL is required for database integration tests');
  }
  return cfg.testDatabaseUrl;
}

describe('db client and test reset helper', () => {
  it('connects to codetour_test and confirms pgvector is loaded', async () => {
    const testUrl = getTestUrl();
    const client = createDb(testUrl);
    try {
      const ping = await client.pool.query<{ ok: number }>('SELECT 1 AS ok');
      expect(ping.rows[0]?.ok).toBe(1);

      const ext = await client.pool.query<{ extname: string }>(
        "SELECT extname FROM pg_extension WHERE extname = 'vector'",
      );
      expect(ext.rows[0]?.extname).toBe('vector');
    } finally {
      await client.close();
    }
  });

  it('resets codetour_test cleanly across repeated runs and refuses non-test DBs', async () => {
    const testUrl = getTestUrl();
    await expect(
      resetTestDatabase('postgresql://codetour:pass@localhost:5432/codetour_dev'),
    ).rejects.toThrow('Refusing to reset non-test database');

    const client = createDb(testUrl);
    try {
      await client.pool.query('CREATE TABLE IF NOT EXISTS public.__temp_reset_check (id int)');
    } finally {
      await client.close();
    }

    await resetTestDatabase(testUrl);
    await resetTestDatabase(testUrl);

    const verify = createDb(testUrl);
    try {
      const res = await verify.pool.query<{ tablename: string }>(
        "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = '__temp_reset_check'",
      );
      expect(res.rows).toHaveLength(0);
    } finally {
      await verify.close();
    }
  });
});
