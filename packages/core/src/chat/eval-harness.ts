import { z } from 'zod';
import { type CitationVerificationCorpus, verifyCitation } from '../citations/verifier.js';
import type { VerifiedChatAnswer } from './schemas.js';

export const ChatEvalQuestionSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  expectedFiles: z.array(z.string().min(1)).min(1),
});
export type ChatEvalQuestion = z.infer<typeof ChatEvalQuestionSchema>;

export const ChatEvalDatasetSchema = z.object({
  repo: z.string().min(1),
  questions: z.array(ChatEvalQuestionSchema).min(1),
});
export type ChatEvalDataset = z.infer<typeof ChatEvalDatasetSchema>;

export interface ChatEvalQuestionResult {
  id: string;
  question: string;
  expectedFiles: string[];
  citedFiles: string[];
  totalCitations: number;
  validCitations: number;
  hallucinatedCitations: number;
  hasExpectedFile: boolean;
  fallbackUsed: boolean;
}

export interface ChatEvalMetrics {
  questionCount: number;
  totalCitations: number;
  citationValidityRate: number;
  answerHasExpectedFileRate: number;
  hallucinatedFileRate: number;
}

export interface ChatEvalReport {
  repo: string;
  metrics: ChatEvalMetrics;
  results: ChatEvalQuestionResult[];
}

export type ChatEvalAsker = (question: string) => Promise<VerifiedChatAnswer>;

/**
 * Evaluates shipped (post-verifier) chat answers against a golden Q&A dataset
 * and a `CitationVerificationCorpus`.
 */
export async function evaluateChat(
  dataset: ChatEvalDataset,
  corpus: CitationVerificationCorpus,
  ask: ChatEvalAsker,
): Promise<ChatEvalReport> {
  const parsed = ChatEvalDatasetSchema.parse(dataset);
  const results: ChatEvalQuestionResult[] = [];

  let totalCitations = 0;
  let totalValidCitations = 0;
  let totalHallucinated = 0;
  let expectedFileHits = 0;

  for (const q of parsed.questions) {
    const answer = await ask(q.question);
    const allCitations = answer.claims.flatMap((c) => c.citations);
    let qValid = 0;
    let qHallucinated = 0;
    const citedSet = new Set<string>();

    for (const cite of allCitations) {
      citedSet.add(cite.path);
      const check = verifyCitation(cite, corpus);
      if (check.valid) {
        qValid += 1;
      } else if (check.reasonCode === 'FILE_NOT_FOUND') {
        qHallucinated += 1;
      }
    }

    const citedFiles = Array.from(citedSet).sort();
    const expectedSet = new Set(q.expectedFiles);
    const hasExpectedFile = citedFiles.some((f) => expectedSet.has(f));

    totalCitations += allCitations.length;
    totalValidCitations += qValid;
    totalHallucinated += qHallucinated;
    if (hasExpectedFile) {
      expectedFileHits += 1;
    }

    results.push({
      id: q.id,
      question: q.question,
      expectedFiles: q.expectedFiles,
      citedFiles,
      totalCitations: allCitations.length,
      validCitations: qValid,
      hallucinatedCitations: qHallucinated,
      hasExpectedFile,
      fallbackUsed: answer.fallbackUsed,
    });
  }

  const questionCount = parsed.questions.length;
  const citationValidityRate = totalCitations === 0 ? 1 : totalValidCitations / totalCitations;
  const answerHasExpectedFileRate = questionCount === 0 ? 0 : expectedFileHits / questionCount;
  const hallucinatedFileRate = totalCitations === 0 ? 0 : totalHallucinated / totalCitations;

  return {
    repo: parsed.repo,
    metrics: {
      questionCount,
      totalCitations,
      citationValidityRate,
      answerHasExpectedFileRate,
      hallucinatedFileRate,
    },
    results,
  };
}

/**
 * Formats a `ChatEvalReport` into a human-readable summary table.
 */
export function formatChatEvalTable(report: ChatEvalReport): string {
  const m = report.metrics;
  const lines = [
    `Chat Evaluation Report (${report.repo})`,
    '------------------------------------------------------------',
    `Questions evaluated       : ${m.questionCount}`,
    `Total shipped citations   : ${m.totalCitations}`,
    `Citation validity rate    : ${(m.citationValidityRate * 100).toFixed(1)}%`,
    `Answer-has-expected-file  : ${(m.answerHasExpectedFileRate * 100).toFixed(1)}%`,
    `Hallucinated-file rate    : ${(m.hallucinatedFileRate * 100).toFixed(1)}%`,
    '------------------------------------------------------------',
  ];
  return lines.join('\n');
}
