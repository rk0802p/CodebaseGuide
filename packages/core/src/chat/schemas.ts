import { z } from 'zod';
import { formatCitation } from '../citations/citation.js';
import { CitationSchema, type Claim, ClaimSchema } from '../domain/schemas.js';

/**
 * Structured chat answer validated against `ClaimSchema`:
 * every code claim MUST carry at least one citation; conceptual claims
 * must be explicitly marked `type: 'general'`.
 */
export const ChatAnswerSchema = z.object({
  claims: z.array(ClaimSchema),
  summary: z.string().min(1).max(2000).optional(),
  notFound: z.boolean().optional(),
});
export type ChatAnswer = z.infer<typeof ChatAnswerSchema>;

/**
 * Raw LLM JSON schema allowing string citations (e.g. `path:start-end@sha` or variants)
 * or structured `Citation` objects before normalization and deterministic verification.
 */
export const RawLlmClaimSchema = z
  .object({
    type: z.enum(['code', 'general']).default('code'),
    text: z.string().min(1).max(2000),
    citations: z.array(z.union([z.string().min(1), CitationSchema])).default([]),
  })
  .refine((c) => c.type === 'general' || c.citations.length > 0, {
    message: 'Code claims must include at least one citation',
    path: ['citations'],
  });
export type RawLlmClaim = z.infer<typeof RawLlmClaimSchema>;

export const RawLlmChatAnswerSchema = z.object({
  claims: z.array(RawLlmClaimSchema),
  summary: z.string().min(1).max(2000).optional(),
  notFound: z.boolean().optional(),
});
export type RawLlmChatAnswer = z.infer<typeof RawLlmChatAnswerSchema>;

export interface VerifiedChatAnswer extends ChatAnswer {
  readonly removedClaimsCount: number;
  readonly fallbackUsed: boolean;
}

/**
 * Renders a verified `ChatAnswer` into deterministic markdown on the app side.
 */
export function renderChatAnswer(answer: ChatAnswer): string {
  const lines: string[] = [];
  if (answer.summary) {
    lines.push(answer.summary, '');
  }
  for (const claim of answer.claims) {
    lines.push(renderClaimLine(claim));
  }
  return lines.join('\n').trim();
}

function renderClaimLine(claim: Claim): string {
  if (claim.citations.length === 0) {
    return `- ${claim.text}`;
  }
  const cited = claim.citations.map((c) => `\`${formatCitation(c)}\``).join(', ');
  return `- ${claim.text} [${cited}]`;
}
