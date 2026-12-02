import { and, eq } from 'drizzle-orm';
import type { DatabaseClient } from '../db/client.js';
import { type InsertEdgeInput, insertEdges } from '../db/repositories.js';
import { edges } from '../db/schema.js';
import type { EdgeKind } from '../domain/schemas.js';
import type { ResolvedCallEdge } from './call-resolver.js';

export type GraphDbHandle = DatabaseClient['db'];

export interface PersistEdgesResult {
  deleted: number;
  inserted: number;
}

export function toCallEdgeInputs(
  repoId: string,
  resolvedCalls: readonly ResolvedCallEdge[],
): InsertEdgeInput[] {
  return resolvedCalls.map((call) => ({
    repoId,
    srcType: call.srcType,
    srcId: call.srcId,
    dstType: call.dstType,
    dstId: call.dstId,
    kind: 'calls',
    confidence: call.confidence,
    meta: {
      method: call.method,
      line: call.line,
      callee: call.callee,
      callKind: call.callKind,
      ambiguous: call.ambiguous,
      candidateCount: call.candidateCount,
    },
  }));
}

/**
 * Replaces all edges of a specific `kind` for `repoId` inside a transaction,
 * making graph edge persistence idempotent across re-runs.
 */
export async function persistRepoEdgesByKind(
  db: GraphDbHandle,
  repoId: string,
  kind: EdgeKind,
  items: readonly InsertEdgeInput[],
): Promise<PersistEdgesResult> {
  return db.transaction(async (tx) => {
    const deletedRows = await tx
      .delete(edges)
      .where(and(eq(edges.repoId, repoId), eq(edges.kind, kind)))
      .returning({ id: edges.id });

    const insertedRows = await insertEdges(tx as unknown as GraphDbHandle, items);
    return {
      deleted: deletedRows.length,
      inserted: insertedRows.length,
    };
  });
}

export async function persistCallEdges(
  db: GraphDbHandle,
  repoId: string,
  resolvedCalls: readonly ResolvedCallEdge[],
): Promise<PersistEdgesResult> {
  const inputs = toCallEdgeInputs(repoId, resolvedCalls);
  return persistRepoEdgesByKind(db, repoId, 'calls', inputs);
}
