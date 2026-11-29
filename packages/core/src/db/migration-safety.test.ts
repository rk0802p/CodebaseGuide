import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { createDb, resetTestDatabase, runMigrations } from './client.js';
import { createRepo, getRepoById } from './repositories.js';

function getTestUrl(): string {
  const cfg = loadConfig();
  if (!cfg.testDatabaseUrl) {
    throw new Error('TEST_DATABASE_URL is required');
  }
  return cfg.testDatabaseUrl;
}

describe('migration safety and idempotency', () => {
  it('resets, migrates, and runs smoke queries twice cleanly from scratch', async () => {
    const testUrl = getTestUrl();

    for (let round = 0; round < 2; round += 1) {
      await resetTestDatabase(testUrl);
      // Re-running migrations on an already-migrated DB must be a safe no-op
      await runMigrations(testUrl);

      const client = createDb(testUrl);
      try {
        const repo = await createRepo(client.db, {
          url: `https://github.com/octocat/smoke-${round}`,
          owner: 'octocat',
          name: `smoke-${round}`,
          status: 'pending',
        });
        const found = await getRepoById(client.db, repo.id);
        expect(found?.id).toBe(repo.id);
      } finally {
        await client.close();
      }
    }
  });
});
