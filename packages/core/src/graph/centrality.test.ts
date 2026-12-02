import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from '../db/client.js';
import { createRepo, upsertFiles } from '../db/repositories.js';
import { files as filesTable } from '../db/schema.js';
import {
  type CentralityFileInput,
  type FileGraphEdgeInput,
  computeFileCentrality,
  persistFileCentrality,
} from './centrality.js';

describe('computeFileCentrality', () => {
  it('ranks hub highest on a hub-and-spoke graph, excludes tests/generated, and gives baseline to disconnected nodes', () => {
    const files: CentralityFileInput[] = [
      { fileId: 'hub', path: 'src/core.ts', isTest: false, isGenerated: false },
      { fileId: 's1', path: 'src/a.ts', isTest: false, isGenerated: false },
      { fileId: 's2', path: 'src/b.ts', isTest: false, isGenerated: false },
      { fileId: 's3', path: 'src/c.ts', isTest: false, isGenerated: false },
      { fileId: 'isolated', path: 'src/standalone.ts', isTest: false, isGenerated: false },
      { fileId: 'test1', path: 'tests/a.test.ts', isTest: true, isGenerated: false },
      { fileId: 'gen1', path: 'src/gen.pb.ts', isTest: false, isGenerated: true },
    ];

    const edges: FileGraphEdgeInput[] = [
      { srcFileId: 's1', dstFileId: 'hub', weight: 1 },
      { srcFileId: 's2', dstFileId: 'hub', weight: 1 },
      { srcFileId: 's3', dstFileId: 'hub', weight: 1 },
      { srcFileId: 'test1', dstFileId: 's1', weight: 1 },
      { srcFileId: 'gen1', dstFileId: 's2', weight: 1 },
    ];

    const scores = computeFileCentrality({ files, edges });

    const hubScore = scores.get('hub') ?? 0;
    const s1Score = scores.get('s1') ?? 0;
    const isolatedScore = scores.get('isolated') ?? 0;

    expect(hubScore).toBeGreaterThan(s1Score);
    expect(s1Score).toBeGreaterThan(0);
    expect(isolatedScore).toBeGreaterThan(0);
    expect(hubScore).toBeGreaterThan(isolatedScore);
    expect(scores.get('test1')).toBe(0);
    expect(scores.get('gen1')).toBe(0);

    // Determinism across reversed input order
    const reversedScores = computeFileCentrality({
      files: [...files].reverse(),
      edges: [...edges].reverse(),
    });
    for (const f of files) {
      expect(reversedScores.get(f.fileId)).toBeCloseTo(scores.get(f.fileId) ?? 0, 12);
    }
  });
});

describe('persistFileCentrality', () => {
  let dbClient: DatabaseClient;

  beforeAll(async () => {
    const dbUrl = loadConfig().testDatabaseUrl;
    if (!dbUrl) {
      throw new Error('TEST_DATABASE_URL must be set');
    }
    dbClient = createDb(dbUrl);
    await resetTestDatabase(dbUrl);
  });

  beforeEach(async () => {
    const dbUrl = loadConfig().testDatabaseUrl;
    if (!dbUrl) {
      throw new Error('TEST_DATABASE_URL must be set');
    }
    await resetTestDatabase(dbUrl);
  });

  afterAll(async () => {
    await dbClient.close();
  });

  it('persists centrality scores per file in Postgres', async () => {
    const repo = await createRepo(dbClient.db, {
      url: 'https://github.com/example/centrality',
      owner: 'example',
      name: 'centrality',
      status: 'pending',
    });

    const inserted = await upsertFiles(dbClient.db, repo.id, [
      {
        path: 'src/hub.ts',
        language: 'ts',
        sizeBytes: 100,
        lineCount: 5,
        contentHash: 'h1',
        isTest: false,
        isGenerated: false,
      },
      {
        path: 'src/leaf.ts',
        language: 'ts',
        sizeBytes: 100,
        lineCount: 5,
        contentHash: 'h2',
        isTest: false,
        isGenerated: false,
      },
    ]);

    const hub = inserted.find((f) => f.path === 'src/hub.ts');
    const leaf = inserted.find((f) => f.path === 'src/leaf.ts');
    if (!hub || !leaf) {
      throw new Error('Expected inserted files');
    }

    const scores = computeFileCentrality({
      files: inserted.map((f) => ({
        fileId: f.id,
        path: f.path,
        isTest: f.isTest,
        isGenerated: f.isGenerated,
      })),
      edges: [{ srcFileId: leaf.id, dstFileId: hub.id, weight: 1 }],
    });

    const updatedCount = await persistFileCentrality(dbClient.db, repo.id, scores);
    expect(updatedCount).toBe(2);

    const rows = await dbClient.db.select().from(filesTable).where(eq(filesTable.repoId, repo.id));
    const dbHub = rows.find((r) => r.id === hub.id);
    const dbLeaf = rows.find((r) => r.id === leaf.id);
    expect(dbHub?.centrality).toBeGreaterThan(dbLeaf?.centrality ?? 0);
  });
});
