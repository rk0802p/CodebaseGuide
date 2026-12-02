import { z } from 'zod';

export const EvalQuestionSchema = z.object({
  id: z.string().min(1),
  query: z.string().min(1),
  expectedFiles: z.array(z.string().min(1)).min(1),
  expectedSymbols: z.array(z.string().min(1)).optional(),
});

export type EvalQuestion = z.infer<typeof EvalQuestionSchema>;

export const EvalDatasetSchema = z.object({
  dataset: z.string().min(1),
  questions: z.array(EvalQuestionSchema).min(1),
});

export type EvalDataset = z.infer<typeof EvalDatasetSchema>;

export interface EvalRetrievedHit {
  filePath: string;
  symbolName?: string | null;
  text?: string;
}

export type EvalRetriever = (query: string, topK: number) => Promise<readonly EvalRetrievedHit[]>;

export interface EvalMetrics {
  questionCount: number;
  recallAt5: number;
  recallAt10: number;
  mrr: number;
}

export interface EvalQuestionResult {
  id: string;
  query: string;
  recallAt5: number;
  recallAt10: number;
  reciprocalRank: number;
  firstHitRank: number | null;
}

export interface EvalRunReport {
  dataset: string;
  metrics: EvalMetrics;
  perQuestion: EvalQuestionResult[];
}

export const EvalBaselineSchema = z.object({
  dataset: z.string().min(1),
  recordedAt: z.string().min(1),
  metrics: z.object({
    questionCount: z.number().int().positive(),
    recallAt5: z.number().min(0).max(1),
    recallAt10: z.number().min(0).max(1),
    mrr: z.number().min(0).max(1),
  }),
});

export type EvalBaseline = z.infer<typeof EvalBaselineSchema>;

function isHitRelevant(hit: EvalRetrievedHit, question: EvalQuestion): boolean {
  if (!question.expectedFiles.includes(hit.filePath)) {
    return false;
  }
  if (!question.expectedSymbols || question.expectedSymbols.length === 0) {
    return true;
  }
  return question.expectedSymbols.some(
    (sym) => hit.symbolName === sym || (hit.text ? hit.text.includes(sym) : false),
  );
}

function computeRecallAtK(
  hits: readonly EvalRetrievedHit[],
  question: EvalQuestion,
  k: number,
): number {
  const topHits = hits.slice(0, k);
  const matchedFiles = new Set<string>();
  for (const hit of topHits) {
    if (isHitRelevant(hit, question)) {
      matchedFiles.add(hit.filePath);
    }
  }
  return matchedFiles.size / question.expectedFiles.length;
}

/**
 * Runs a retrieval evaluation over a golden question set, computing recall@5,
 * recall@10, and Mean Reciprocal Rank (MRR).
 */
export async function evaluateRetrieval(options: {
  dataset: string;
  questions: readonly EvalQuestion[];
  retriever: EvalRetriever;
}): Promise<EvalRunReport> {
  if (options.questions.length === 0) {
    return {
      dataset: options.dataset,
      metrics: { questionCount: 0, recallAt5: 0, recallAt10: 0, mrr: 0 },
      perQuestion: [],
    };
  }

  const perQuestion: EvalQuestionResult[] = [];
  let sumRecall5 = 0;
  let sumRecall10 = 0;
  let sumRr = 0;

  for (const question of options.questions) {
    const hits = await options.retriever(question.query, 10);
    const recallAt5 = computeRecallAtK(hits, question, 5);
    const recallAt10 = computeRecallAtK(hits, question, 10);

    let firstHitRank: number | null = null;
    for (let i = 0; i < Math.min(10, hits.length); i++) {
      const hit = hits[i];
      if (hit && isHitRelevant(hit, question)) {
        firstHitRank = i + 1;
        break;
      }
    }
    const reciprocalRank = firstHitRank !== null ? 1 / firstHitRank : 0;

    sumRecall5 += recallAt5;
    sumRecall10 += recallAt10;
    sumRr += reciprocalRank;

    perQuestion.push({
      id: question.id,
      query: question.query,
      recallAt5,
      recallAt10,
      reciprocalRank,
      firstHitRank,
    });
  }

  const count = options.questions.length;
  return {
    dataset: options.dataset,
    metrics: {
      questionCount: count,
      recallAt5: Number((sumRecall5 / count).toFixed(4)),
      recallAt10: Number((sumRecall10 / count).toFixed(4)),
      mrr: Number((sumRr / count).toFixed(4)),
    },
    perQuestion,
  };
}

/**
 * Checks whether current metrics regressed beyond `maxDrop` (default 0.03 = 3 points)
 * compared to the stored baseline.
 */
export function checkEvalRegression(
  current: EvalMetrics,
  baseline: EvalMetrics,
  maxDrop = 0.03,
): { passed: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (current.recallAt5 < baseline.recallAt5 - maxDrop) {
    reasons.push(
      `recall@5 regressed: ${current.recallAt5.toFixed(4)} < ${(baseline.recallAt5 - maxDrop).toFixed(4)}`,
    );
  }
  if (current.recallAt10 < baseline.recallAt10 - maxDrop) {
    reasons.push(
      `recall@10 regressed: ${current.recallAt10.toFixed(4)} < ${(baseline.recallAt10 - maxDrop).toFixed(4)}`,
    );
  }
  if (current.mrr < baseline.mrr - maxDrop) {
    reasons.push(
      `mrr regressed: ${current.mrr.toFixed(4)} < ${(baseline.mrr - maxDrop).toFixed(4)}`,
    );
  }
  return { passed: reasons.length === 0, reasons };
}

/**
 * Formats an evaluation report as a human-readable ASCII summary table.
 */
export function formatEvalTable(reports: readonly EvalRunReport[]): string {
  const header = '| Dataset | Questions | Recall@5 | Recall@10 | MRR |\n|---|---:|---:|---:|---:|';
  const rows = reports.map(
    (r) =>
      `| ${r.dataset} | ${r.metrics.questionCount} | ${r.metrics.recallAt5.toFixed(3)} | ${r.metrics.recallAt10.toFixed(3)} | ${r.metrics.mrr.toFixed(3)} |`,
  );
  return [header, ...rows].join('\n');
}
