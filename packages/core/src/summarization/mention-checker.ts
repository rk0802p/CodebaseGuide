export interface RepoMentionCorpus {
  filePaths: readonly string[];
  symbolNames: readonly string[];
  symbolQualifiedNames?: readonly string[];
  moduleNames?: readonly string[];
  repoName?: string;
}

export interface RepoMentionIndex {
  exactPaths: Set<string>;
  lowerPaths: Set<string>;
  exactSymbols: Set<string>;
  lowerSymbols: Set<string>;
  exactModules: Set<string>;
  lowerModules: Set<string>;
  repoNameLower: string | null;
}

export interface MentionCheckResult {
  valid: string[];
  invalid: string[];
  passed: boolean;
}

export interface MentionAuditReport {
  totalSummaries: number;
  passingSummaries: number;
  passRate: number;
  totalMentions: number;
  validMentions: number;
  invalidMentions: Array<{ targetId: string; invalid: string[] }>;
}

function normalizePathLike(p: string): string {
  return p.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Builds a fast lookup index of all real file paths, symbol names, qualified names,
 * and module names in a repository.
 */
export function buildRepoMentionIndex(corpus: RepoMentionCorpus): RepoMentionIndex {
  const exactPaths = new Set<string>();
  const lowerPaths = new Set<string>();
  for (const fp of corpus.filePaths) {
    const norm = normalizePathLike(fp);
    if (norm.length > 0) {
      exactPaths.add(norm);
      lowerPaths.add(norm.toLowerCase());
    }
  }

  const exactSymbols = new Set<string>();
  const lowerSymbols = new Set<string>();
  for (const sym of corpus.symbolNames) {
    const trimmed = sym.trim();
    if (trimmed.length > 0) {
      exactSymbols.add(trimmed);
      lowerSymbols.add(trimmed.toLowerCase());
    }
  }
  for (const qname of corpus.symbolQualifiedNames ?? []) {
    const trimmed = qname.trim();
    if (trimmed.length > 0) {
      exactSymbols.add(trimmed);
      lowerSymbols.add(trimmed.toLowerCase());
      const lastDot = trimmed.lastIndexOf('.');
      if (lastDot !== -1 && lastDot < trimmed.length - 1) {
        const shortName = trimmed.slice(lastDot + 1);
        exactSymbols.add(shortName);
        lowerSymbols.add(shortName.toLowerCase());
      }
    }
  }

  const exactModules = new Set<string>();
  const lowerModules = new Set<string>();
  for (const mod of corpus.moduleNames ?? []) {
    const trimmed = mod.trim();
    if (trimmed.length > 0) {
      exactModules.add(trimmed);
      lowerModules.add(trimmed.toLowerCase());
    }
  }

  return {
    exactPaths,
    lowerPaths,
    exactSymbols,
    lowerSymbols,
    exactModules,
    lowerModules,
    repoNameLower: corpus.repoName ? corpus.repoName.trim().toLowerCase() : null,
  };
}

/**
 * Checks whether a single mention string corresponds to a real file path, symbol,
 * qualified symbol, module name, or repository name in the index.
 */
export function isMentionInRepo(mention: string, index: RepoMentionIndex): boolean {
  const trimmed = mention.trim();
  if (trimmed.length === 0) {
    return false;
  }

  if (index.exactSymbols.has(trimmed) || index.lowerSymbols.has(trimmed.toLowerCase())) {
    return true;
  }
  if (index.exactModules.has(trimmed) || index.lowerModules.has(trimmed.toLowerCase())) {
    return true;
  }
  if (index.repoNameLower && trimmed.toLowerCase() === index.repoNameLower) {
    return true;
  }

  const normPath = normalizePathLike(trimmed);
  if (index.exactPaths.has(normPath) || index.lowerPaths.has(normPath.toLowerCase())) {
    return true;
  }

  // Handle TS-ESM .js -> .ts/.tsx relative mention variants
  const withoutJs = normPath.replace(/\.(mjs|cjs|js)$/i, '');
  if (withoutJs !== normPath) {
    for (const candidateExt of ['.ts', '.tsx', '.jsx', '.js']) {
      const candidate = `${withoutJs}${candidateExt}`.toLowerCase();
      for (const existing of index.lowerPaths) {
        if (existing === candidate || existing.endsWith(`/${candidate}`)) {
          return true;
        }
      }
    }
  }

  // Qualified-name tail check (e.g. "ClassName.methodName" -> check "methodName" if qualified not exact)
  const dotIdx = trimmed.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < trimmed.length - 1) {
    const tail = trimmed.slice(dotIdx + 1).toLowerCase();
    if (index.lowerSymbols.has(tail)) {
      return true;
    }
  }

  return false;
}

/**
 * Validates all `mentions[]` in a summary against `RepoMentionIndex`, separating
 * verified mentions from fabricated/unmatched ones.
 */
export function checkSummaryMentions(
  mentions: readonly string[],
  index: RepoMentionIndex,
): MentionCheckResult {
  const valid: string[] = [];
  const invalid: string[] = [];

  for (const mention of mentions) {
    if (isMentionInRepo(mention, index)) {
      valid.push(mention);
    } else {
      invalid.push(mention);
    }
  }

  return {
    valid,
    invalid,
    passed: invalid.length === 0,
  };
}

/**
 * Audits a batch of summaries for mention accuracy and computes pass rate.
 */
export function auditSummaryMentions(
  items: readonly { targetId: string; mentions: readonly string[] }[],
  index: RepoMentionIndex,
): MentionAuditReport {
  let passingSummaries = 0;
  let totalMentions = 0;
  let validMentions = 0;
  const invalidMentions: Array<{ targetId: string; invalid: string[] }> = [];

  for (const item of items) {
    const res = checkSummaryMentions(item.mentions, index);
    totalMentions += item.mentions.length;
    validMentions += res.valid.length;
    if (res.passed) {
      passingSummaries++;
    } else {
      invalidMentions.push({ targetId: item.targetId, invalid: res.invalid });
    }
  }

  const totalSummaries = items.length;
  return {
    totalSummaries,
    passingSummaries,
    passRate: totalSummaries > 0 ? Number((passingSummaries / totalSummaries).toFixed(4)) : 1,
    totalMentions,
    validMentions,
    invalidMentions,
  };
}
