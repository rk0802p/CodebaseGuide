import { z } from 'zod';

export const SummaryTargetTypeSchema = z.enum(['symbol', 'file', 'module', 'system']);
export type SummaryTargetType = z.infer<typeof SummaryTargetTypeSchema>;

export const SymbolSummarySchema = z.object({
  summary: z.string().min(1).max(1200),
  inputs: z.array(z.string()).default([]),
  sideEffects: z.array(z.string()).default([]),
  mentions: z.array(z.string().min(1)),
});
export type SymbolSummary = z.infer<typeof SymbolSummarySchema>;

export const FileSummarySchema = z.object({
  purpose: z.string().min(1).max(1200),
  keyExports: z.array(z.string()).default([]),
  dependencies: z.array(z.string()).default([]),
  mentions: z.array(z.string().min(1)),
});
export type FileSummary = z.infer<typeof FileSummarySchema>;

export const ModuleSummarySchema = z.object({
  name: z
    .string()
    .min(1)
    .max(60)
    .refine((val) => val.trim().split(/\s+/).length <= 3, {
      message: 'Module name must be at most 3 words',
    }),
  summary: z.string().min(1).max(1500),
  responsibilities: z.array(z.string().min(1)).min(1).max(10),
  mentions: z.array(z.string().min(1)),
});
export type ModuleSummary = z.infer<typeof ModuleSummarySchema>;

export const SystemOverviewSchema = z.object({
  purpose: z.string().min(1).max(1500),
  architectureStyle: z.string().min(1).max(200),
  topModules: z
    .array(
      z.object({
        name: z.string().min(1),
        role: z.string().min(1),
      }),
    )
    .min(1),
  techStack: z.array(z.string().min(1)).min(1),
  mentions: z.array(z.string().min(1)),
});
export type SystemOverview = z.infer<typeof SystemOverviewSchema>;
