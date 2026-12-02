import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { type DatabaseClient, createDb, resetTestDatabase } from '../db/client.js';
import { createRepo } from '../db/repositories.js';
import { modules as modulesTable } from '../db/schema.js';
import type { FileGraphEdgeInput } from './centrality.js';
import { type ClusteringFileInput, clusterFilesIntoModules, persistModules } from './clustering.js';

describe('clusterFilesIntoModules', () => {
  it('separates two clear subsystems deterministically and assigns every file to exactly one module', () => {
    const files: ClusteringFileInput[] = [
      { fileId: 'a1', path: 'src/auth/login.ts', centrality: 0.2 },
      { fileId: 'a2', path: 'src/auth/session.ts', centrality: 0.25 },
      { fileId: 'a3', path: 'src/auth/jwt.ts', centrality: 0.15 },
      { fileId: 'b1', path: 'src/billing/invoice.ts', centrality: 0.2 },
      { fileId: 'b2', path: 'src/billing/stripe.ts', centrality: 0.15 },
      { fileId: 'b3', path: 'src/billing/tax.ts', centrality: 0.05 },
    ];

    const edges: FileGraphEdgeInput[] = [
      { srcFileId: 'a1', dstFileId: 'a2', weight: 2 },
      { srcFileId: 'a2', dstFileId: 'a3', weight: 2 },
      { srcFileId: 'a1', dstFileId: 'a3', weight: 2 },
      { srcFileId: 'b1', dstFileId: 'b2', weight: 2 },
      { srcFileId: 'b2', dstFileId: 'b3', weight: 2 },
      { srcFileId: 'b1', dstFileId: 'b3', weight: 2 },
    ];

    const run1 = clusterFilesIntoModules(files, edges);
    const run2 = clusterFilesIntoModules([...files].reverse(), [...edges].reverse());

    expect(run1).toEqual(run2);
    expect(run1).toHaveLength(2);

    const memberSets = run1.map((m) => m.memberFileIds.sort());
    expect(memberSets).toContainEqual(['a1', 'a2', 'a3']);
    expect(memberSets).toContainEqual(['b1', 'b2', 'b3']);
    expect(run1.map((m) => m.name).sort()).toEqual(['module:src/auth', 'module:src/billing']);

    // Every file in exactly one module
    const allAssigned = run1.flatMap((m) => m.memberFileIds);
    expect(allAssigned).toHaveLength(files.length);
    expect(new Set(allAssigned).size).toBe(files.length);
  });

  it('enforces minClusterSize and maxClusterSize bounds', () => {
    const files: ClusteringFileInput[] = Array.from({ length: 7 }, (_, i) => ({
      fileId: `f${i}`,
      path: `src/big/file${i}.ts`,
      centrality: 0.1,
    }));

    const edges: FileGraphEdgeInput[] = [];
    for (let i = 0; i < 6; i++) {
      edges.push({ srcFileId: `f${i}`, dstFileId: `f${i + 1}`, weight: 1 });
    }

    const clusters = clusterFilesIntoModules(files, edges, {
      minClusterSize: 2,
      maxClusterSize: 4,
    });

    for (const c of clusters) {
      expect(c.memberFileIds.length).toBeGreaterThanOrEqual(2);
      expect(c.memberFileIds.length).toBeLessThanOrEqual(4);
    }

    const allAssigned = clusters.flatMap((m) => m.memberFileIds);
    expect(new Set(allAssigned).size).toBe(7);
  });
});

describe('persistModules', () => {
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

  it('persists module clusters idempotently to Postgres', async () => {
    const repo = await createRepo(dbClient.db, {
      url: 'https://github.com/example/modules',
      owner: 'example',
      name: 'modules',
      status: 'pending',
    });

    const clusters = clusterFilesIntoModules(
      [
        { fileId: 'f1', path: 'src/a/one.ts', centrality: 0.5 },
        { fileId: 'f2', path: 'src/a/two.ts', centrality: 0.5 },
      ],
      [{ srcFileId: 'f1', dstFileId: 'f2', weight: 1 }],
    );

    const inserted1 = await persistModules(dbClient.db, repo.id, clusters);
    expect(inserted1).toBe(clusters.length);

    const inserted2 = await persistModules(dbClient.db, repo.id, clusters);
    expect(inserted2).toBe(clusters.length);

    const rows = await dbClient.db
      .select()
      .from(modulesTable)
      .where(eq(modulesTable.repoId, repo.id));
    expect(rows).toHaveLength(clusters.length);
    expect(rows[0]?.name).toBe('module:src/a');
  });
});
