import { z } from 'zod';

export const ErrorCodeSchema = z.enum([
  'INVALID_CONFIG',
  'INVALID_REPO_URL',
  'REPO_TOO_LARGE',
  'REPO_NOT_FOUND',
  'REPO_PRIVATE_OR_MISSING',
  'CLONE_TIMEOUT',
  'PARSE_TIMEOUT',
  'ALL_PROVIDERS_FAILED',
  'INVALID_LLM_OUTPUT',
  'RATE_LIMITED',
  'JOB_CANCELLED',
  'NOT_FOUND',
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const SymbolKindSchema = z.enum([
  'function',
  'method',
  'class',
  'interface',
  'type',
  'enum',
  'constant',
  'variable',
]);
export type SymbolKind = z.infer<typeof SymbolKindSchema>;

export const DomainSymbolSchema = z
  .object({
    id: z.string().min(1),
    fileId: z.string().min(1),
    name: z.string().min(1),
    qualifiedName: z.string().min(1),
    kind: SymbolKindSchema,
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    signature: z.string().nullable().optional(),
    parentSymbolId: z.string().min(1).nullable().optional(),
    exported: z.boolean().default(false),
  })
  .refine((s) => s.startLine <= s.endLine, {
    message: 'startLine must be <= endLine',
    path: ['endLine'],
  });
export type DomainSymbol = z.infer<typeof DomainSymbolSchema>;

export const EdgeKindSchema = z.enum([
  'imports',
  'calls',
  'extends',
  'implements',
  'tests',
  'routes_to',
]);
export type EdgeKind = z.infer<typeof EdgeKindSchema>;

export const EdgeNodeTypeSchema = z.enum(['file', 'symbol', 'external', 'entrypoint']);
export type EdgeNodeType = z.infer<typeof EdgeNodeTypeSchema>;

export const DomainEdgeSchema = z.object({
  id: z.string().min(1),
  repoId: z.string().min(1),
  srcType: EdgeNodeTypeSchema,
  srcId: z.string().min(1),
  dstType: EdgeNodeTypeSchema,
  dstId: z.string().min(1),
  kind: EdgeKindSchema,
  confidence: z.number().min(0).max(1),
  meta: z.record(z.string(), z.unknown()).default({}),
});
export type DomainEdge = z.infer<typeof DomainEdgeSchema>;

export const CitationSchema = z
  .object({
    path: z.string().min(1),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    sha: z.string().regex(/^[0-9a-f]{7,40}$/i, 'sha must be a 7-40 char hex commit SHA'),
    symbolName: z.string().min(1).optional(),
  })
  .refine((c) => c.startLine <= c.endLine, {
    message: 'Citation startLine must be <= endLine',
    path: ['endLine'],
  });
export type Citation = z.infer<typeof CitationSchema>;

export const TourStepSchema = z.object({
  order: z.number().int().positive(),
  filePath: z.string().min(1),
  title: z.string().min(1),
  whyItMatters: z.string().min(1),
  whatToNotice: z.array(z.string().min(1)).min(1).max(6),
  keyLines: z.array(CitationSchema).min(1),
  nextHint: z.string().min(1),
});
export type TourStep = z.infer<typeof TourStepSchema>;

export const FlowStepSchema = z.object({
  order: z.number().int().positive(),
  symbolName: z.string().min(1),
  filePath: z.string().min(1),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  confidence: z.number().min(0).max(1),
  truncated: z.boolean().default(false),
});
export type FlowStep = z.infer<typeof FlowStepSchema>;

export const FlowSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  entrypoint: CitationSchema,
  steps: z.array(FlowStepSchema).min(1),
  narration: z.string().min(1),
  mermaidSequence: z.string().min(1),
  approximate: z.boolean().default(false),
});
export type Flow = z.infer<typeof FlowSchema>;

export const ClaimSchema = z
  .object({
    type: z.enum(['code', 'general']).default('code'),
    text: z.string().min(1),
    citations: z.array(CitationSchema).default([]),
  })
  .refine((c) => c.type === 'general' || c.citations.length > 0, {
    message: 'Code claims must include at least one citation',
    path: ['citations'],
  });
export type Claim = z.infer<typeof ClaimSchema>;
