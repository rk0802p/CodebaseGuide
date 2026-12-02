import crypto from 'node:crypto';
import type Parser from 'web-tree-sitter';
import { withParsedTree } from '../parsing/grammar-loader.js';
import { parseFile } from '../parsing/registry.js';
import {
  type ParsedSymbol,
  type SupportedParseLanguage,
  normalizeParseLanguage,
} from '../parsing/types.js';

export const DEFAULT_MIN_CHUNK_CHARS = 200;
export const DEFAULT_MAX_CHUNK_CHARS = 2400;
export const DEFAULT_OVERLAP_STATEMENTS = 1;
export const DEFAULT_OVERLAP_LINES = 2;

export interface ChunkOptions {
  /** Minimum character count for a chunk before merging with an adjacent chunk. */
  minChunkChars?: number;
  /** Maximum character count for a chunk before splitting on statement/section boundaries. */
  maxChunkChars?: number;
  /** Number of overlapping statements when splitting an oversized function/block. */
  overlapStatements?: number;
  /** Number of overlapping lines when splitting an oversized non-code block. */
  overlapLines?: number;
}

export interface ChunkFileInput {
  filePath: string;
  source: string;
  language?: string;
  symbols?: readonly ParsedSymbol[];
}

export interface CodeChunk {
  /** Deterministic UUID derived from contentHash. */
  id: string;
  filePath: string;
  symbolQualifiedName: string | null;
  symbolNames: string[];
  startLine: number;
  endLine: number;
  bodyText: string;
  text: string;
  contentHash: string;
  hasOverlap: boolean;
}

interface LineRange {
  startLine: number;
  endLine: number;
}

interface RawSegment {
  startLine: number;
  endLine: number;
  symbolQualifiedName: string | null;
  symbolNames: string[];
  symbolLabel: string;
  hasOverlap: boolean;
  /** If this segment came from a parsed symbol, its original line key for statement lookup. */
  sourceSymbolKey?: string;
}

interface AstBoundaries {
  topLevelStatements: LineRange[];
  /** Map from `${startLine}:${endLine}` of a function/method/block node to its child statement ranges. */
  bodyStatementsByRange: Map<string, LineRange[]>;
}

const CONTAINER_KINDS = new Set(['class', 'interface', 'module', 'namespace']);
const STATEMENT_CONTAINER_NODE_TYPES = new Set([
  'statement_block',
  'block',
  'suite',
  'class_body',
  'program',
  'module',
]);

/**
 * Derives a deterministic UUID-shaped identifier from a SHA-256 content hash.
 */
export function deriveChunkId(contentHash: string): string {
  const hex = contentHash.slice(0, 32).padEnd(32, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Formats the canonical chunk header required for retrieval & citations.
 */
export function formatChunkHeader(
  filePath: string,
  symbolLabel: string,
  startLine: number,
  endLine: number,
): string {
  return `// path: ${filePath}  // symbol: ${symbolLabel}  // lines: ${startLine}-${endLine}`;
}

function splitNormalizedLines(source: string): string[] {
  if (source.length === 0) {
    return [];
  }
  const normalized = source.replace(/\r\n/g, '\n');
  if (normalized.endsWith('\n')) {
    const trimmed = normalized.slice(0, -1);
    return trimmed.length === 0 ? [''] : trimmed.split('\n');
  }
  return normalized.split('\n');
}

function sliceLines(lines: readonly string[], startLine: number, endLine: number): string {
  return lines.slice(startLine - 1, endLine).join('\n');
}

function segmentCharLength(lines: readonly string[], startLine: number, endLine: number): number {
  let len = 0;
  for (let i = startLine - 1; i <= endLine - 1; i++) {
    len += (lines[i] ?? '').length;
    if (i < endLine - 1) {
      len += 1;
    }
  }
  return len;
}

function finalizeChunk(filePath: string, lines: readonly string[], segment: RawSegment): CodeChunk {
  const bodyText = sliceLines(lines, segment.startLine, segment.endLine);
  const header = formatChunkHeader(
    filePath,
    segment.symbolLabel,
    segment.startLine,
    segment.endLine,
  );
  const text = `${header}\n${bodyText}`;
  const contentHash = crypto.createHash('sha256').update(text).digest('hex');
  return {
    id: deriveChunkId(contentHash),
    filePath,
    symbolQualifiedName: segment.symbolQualifiedName,
    symbolNames: [...segment.symbolNames],
    startLine: segment.startLine,
    endLine: segment.endLine,
    bodyText,
    text,
    contentHash,
    hasOverlap: segment.hasOverlap,
  };
}

function findBodyNode(node: Parser.SyntaxNode): Parser.SyntaxNode | null {
  for (const child of node.namedChildren) {
    if (
      child.type === 'statement_block' ||
      child.type === 'block' ||
      child.type === 'suite' ||
      child.type === 'class_body'
    ) {
      return child;
    }
  }
  // Handle arrow functions or exported declarations wrapping a function/class
  for (const child of node.namedChildren) {
    if (
      child.type === 'function_declaration' ||
      child.type === 'function_definition' ||
      child.type === 'class_declaration' ||
      child.type === 'class_definition' ||
      child.type === 'arrow_function' ||
      child.type === 'function_expression' ||
      child.type === 'lexical_declaration' ||
      child.type === 'variable_declaration' ||
      child.type === 'variable_declarator'
    ) {
      const nested = findBodyNode(child);
      if (nested) {
        return nested;
      }
    }
  }
  return null;
}

function extractStatementRanges(container: Parser.SyntaxNode): LineRange[] {
  const ranges: LineRange[] = [];
  for (const child of container.namedChildren) {
    const startLine = child.startPosition.row + 1;
    const endLine = child.endPosition.row + 1;
    if (endLine >= startLine) {
      ranges.push({ startLine, endLine });
    }
  }
  return normalizeDisjointRanges(ranges);
}

/**
 * Ensures statement ranges are sorted and non-overlapping so splitting never
 * produces inverted or duplicated ranges.
 */
function normalizeDisjointRanges(ranges: readonly LineRange[]): LineRange[] {
  if (ranges.length <= 1) {
    return [...ranges];
  }
  const sorted = [...ranges].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  const merged: LineRange[] = [];
  for (const r of sorted) {
    const prev = merged[merged.length - 1];
    if (!prev) {
      merged.push({ ...r });
    } else if (r.startLine <= prev.endLine) {
      prev.endLine = Math.max(prev.endLine, r.endLine);
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

async function extractAstBoundaries(
  language: SupportedParseLanguage,
  source: string,
): Promise<AstBoundaries> {
  const result = await withParsedTree(language, source, (rootNode) => {
    const topLevelStatements = extractStatementRanges(rootNode);
    const bodyStatementsByRange = new Map<string, LineRange[]>();

    const stack: Parser.SyntaxNode[] = [rootNode];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node) {
        continue;
      }
      if (!STATEMENT_CONTAINER_NODE_TYPES.has(node.type)) {
        const body = findBodyNode(node);
        if (body) {
          const key = `${node.startPosition.row + 1}:${node.endPosition.row + 1}`;
          if (!bodyStatementsByRange.has(key)) {
            bodyStatementsByRange.set(key, extractStatementRanges(body));
          }
        }
      }
      for (const child of node.namedChildren) {
        stack.push(child);
      }
    }

    return { topLevelStatements, bodyStatementsByRange };
  });

  return result.value;
}

function isNestedInside(child: ParsedSymbol, parent: ParsedSymbol): boolean {
  if (child === parent) {
    return false;
  }
  return (
    child.startLine >= parent.startLine &&
    child.endLine <= parent.endLine &&
    (child.startLine > parent.startLine || child.endLine < parent.endLine)
  );
}

/**
 * Builds an initial non-overlapping, gap-free list of segments covering [1..totalLines]
 * from parsed symbols, splitting large classes into their child methods while preserving
 * class header/footer lines.
 */
function buildCodeSegments(
  lines: readonly string[],
  symbols: readonly ParsedSymbol[],
  boundaries: AstBoundaries,
  maxChunkChars: number,
): RawSegment[] {
  const totalLines = lines.length;
  if (totalLines === 0) {
    return [];
  }

  // Clamp symbol bounds to valid line range [1..totalLines]
  const validSymbols = symbols
    .filter((s) => s.startLine >= 1 && s.endLine >= s.startLine && s.startLine <= totalLines)
    .map((s) => ({
      ...s,
      endLine: Math.min(s.endLine, totalLines),
    }))
    .sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine);

  // Identify top-level symbols (not strictly nested inside another symbol)
  const topLevelSymbols: ParsedSymbol[] = [];
  for (const sym of validSymbols) {
    const parent = topLevelSymbols.find((p) => isNestedInside(sym, p));
    if (!parent) {
      topLevelSymbols.push(sym);
    }
  }

  // Expand large container symbols (e.g. large classes) into their direct child symbols
  const selectedSymbols: Array<{
    symbol: ParsedSymbol;
    overrideStart?: number;
    overrideEnd?: number;
  }> = [];

  for (const top of topLevelSymbols) {
    const charLen = segmentCharLength(lines, top.startLine, top.endLine);
    const directChildren = validSymbols.filter(
      (c) =>
        isNestedInside(c, top) &&
        !validSymbols.some(
          (other) => other !== top && isNestedInside(other, top) && isNestedInside(c, other),
        ),
    );

    if (CONTAINER_KINDS.has(top.kind) && charLen > maxChunkChars && directChildren.length > 0) {
      // Split class by child methods; attach class header to first child and closing lines to last child
      const sortedChildren = [...directChildren].sort(
        (a, b) => a.startLine - b.startLine || b.endLine - a.endLine,
      );
      // Filter overlapping children (keep outermost)
      const disjointChildren: ParsedSymbol[] = [];
      for (const child of sortedChildren) {
        const prev = disjointChildren[disjointChildren.length - 1];
        if (!prev || child.startLine > prev.endLine) {
          disjointChildren.push(child);
        }
      }

      for (let i = 0; i < disjointChildren.length; i++) {
        const child = disjointChildren[i];
        if (!child) {
          continue;
        }
        const prev = i > 0 ? disjointChildren[i - 1] : undefined;
        const startLine = i === 0 ? top.startLine : prev ? prev.endLine + 1 : child.startLine;
        const endLine = i === disjointChildren.length - 1 ? top.endLine : child.endLine;
        selectedSymbols.push({
          symbol: child,
          overrideStart: Math.min(startLine, child.startLine),
          overrideEnd: Math.max(endLine, child.endLine),
        });
      }
    } else {
      selectedSymbols.push({ symbol: top });
    }
  }

  // Interleave selected symbols with non-symbol gaps so 1..totalLines is 100% covered
  const segments: RawSegment[] = [];
  let cursor = 1;

  for (const item of selectedSymbols) {
    const symStart = item.overrideStart ?? item.symbol.startLine;
    const symEnd = item.overrideEnd ?? item.symbol.endLine;

    if (symStart > cursor) {
      appendGapSegments(segments, cursor, symStart - 1, boundaries.topLevelStatements);
    }

    const actualStart = Math.max(cursor, symStart);
    if (actualStart <= symEnd) {
      segments.push({
        startLine: actualStart,
        endLine: symEnd,
        symbolQualifiedName: item.symbol.qualifiedName,
        symbolNames: [item.symbol.qualifiedName],
        symbolLabel: item.symbol.qualifiedName,
        hasOverlap: false,
        sourceSymbolKey: `${item.symbol.startLine}:${item.symbol.endLine}`,
      });
      cursor = symEnd + 1;
    }
  }

  if (cursor <= totalLines) {
    appendGapSegments(segments, cursor, totalLines, boundaries.topLevelStatements);
  }

  return segments;
}

/**
 * Appends gap segments between [startLine..endLine], aligning with top-level
 * statement boundaries so no multi-line top-level statement is cut in half.
 */
function appendGapSegments(
  segments: RawSegment[],
  startLine: number,
  endLine: number,
  topLevelStatements: readonly LineRange[],
): void {
  if (startLine > endLine) {
    return;
  }
  const overlappingStmts = topLevelStatements.filter(
    (s) => s.endLine >= startLine && s.startLine <= endLine,
  );
  if (overlappingStmts.length === 0) {
    segments.push({
      startLine,
      endLine,
      symbolQualifiedName: null,
      symbolNames: [],
      symbolLabel: '<module>',
      hasOverlap: false,
    });
    return;
  }

  let cursor = startLine;
  for (const stmt of overlappingStmts) {
    const clampedStart = Math.max(cursor, stmt.startLine);
    const clampedEnd = Math.min(endLine, stmt.endLine);
    if (clampedStart > cursor) {
      segments.push({
        startLine: cursor,
        endLine: clampedStart - 1,
        symbolQualifiedName: null,
        symbolNames: [],
        symbolLabel: '<module>',
        hasOverlap: false,
      });
    }
    if (clampedStart <= clampedEnd) {
      segments.push({
        startLine: clampedStart,
        endLine: clampedEnd,
        symbolQualifiedName: null,
        symbolNames: [],
        symbolLabel: '<module>',
        hasOverlap: false,
      });
      cursor = clampedEnd + 1;
    }
  }
  if (cursor <= endLine) {
    segments.push({
      startLine: cursor,
      endLine,
      symbolQualifiedName: null,
      symbolNames: [],
      symbolLabel: '<module>',
      hasOverlap: false,
    });
  }
}

/**
 * Splits any oversized segment on statement boundaries (or line boundaries with overlap
 * if no inner statement boundaries exist) while preserving full coverage.
 */
function splitOversizedSegment(
  lines: readonly string[],
  segment: RawSegment,
  boundaries: AstBoundaries,
  maxChunkChars: number,
  overlapStatements: number,
  overlapLines: number,
): RawSegment[] {
  if (segmentCharLength(lines, segment.startLine, segment.endLine) <= maxChunkChars) {
    return [segment];
  }

  // Look up inner statements for the symbol or top-level statements inside the gap
  const candidateStatements = segment.sourceSymbolKey
    ? boundaries.bodyStatementsByRange.get(segment.sourceSymbolKey)
    : boundaries.topLevelStatements.filter(
        (s) => s.startLine >= segment.startLine && s.endLine <= segment.endLine,
      );

  const stmts = (candidateStatements ?? []).filter(
    (s) => s.startLine >= segment.startLine && s.endLine <= segment.endLine,
  );

  if (stmts.length > 1) {
    // Build atomic units: header lines (if any) merged into stmt[0], footer lines merged into last stmt
    const units: LineRange[] = stmts.map((s, idx) => ({
      startLine:
        idx === 0
          ? segment.startLine
          : Math.max(
              segment.startLine,
              stmts[idx - 1] ? (stmts[idx - 1] as LineRange).endLine + 1 : s.startLine,
            ),
      endLine: idx === stmts.length - 1 ? segment.endLine : s.endLine,
    }));

    return splitUnitsWithOverlap(lines, segment, units, maxChunkChars, overlapStatements);
  }

  // Fallback: split by lines with overlapLines if a single block/non-code section exceeds maxChunkChars
  const lineUnits: LineRange[] = [];
  for (let l = segment.startLine; l <= segment.endLine; l++) {
    lineUnits.push({ startLine: l, endLine: l });
  }
  if (lineUnits.length <= 1) {
    return [segment];
  }
  return splitUnitsWithOverlap(lines, segment, lineUnits, maxChunkChars, overlapLines);
}

function splitUnitsWithOverlap(
  lines: readonly string[],
  segment: RawSegment,
  units: readonly LineRange[],
  maxChunkChars: number,
  overlapCount: number,
): RawSegment[] {
  const result: RawSegment[] = [];
  let startIdx = 0;

  while (startIdx < units.length) {
    const firstUnit = units[startIdx];
    if (!firstUnit) {
      break;
    }
    let endIdx = startIdx;

    while (endIdx + 1 < units.length) {
      const nextUnit = units[endIdx + 1];
      if (!nextUnit) {
        break;
      }
      const candidateLen = segmentCharLength(lines, firstUnit.startLine, nextUnit.endLine);
      if (candidateLen > maxChunkChars) {
        break;
      }
      endIdx++;
    }

    const lastUnit = units[endIdx] ?? firstUnit;
    result.push({
      startLine: firstUnit.startLine,
      endLine: lastUnit.endLine,
      symbolQualifiedName: segment.symbolQualifiedName,
      symbolNames: [...segment.symbolNames],
      symbolLabel: segment.symbolLabel,
      hasOverlap: result.length > 0 && overlapCount > 0 && startIdx <= endIdx,
    });

    if (endIdx >= units.length - 1) {
      break;
    }

    const stepOverlap = Math.min(Math.max(0, overlapCount), endIdx - startIdx);
    const nextStart = endIdx + 1 - stepOverlap;
    startIdx = Math.max(startIdx + 1, nextStart);
  }

  return result;
}

/**
 * Merges adjacent tiny segments (below minChunkChars) up to maxChunkChars.
 * Never merges across segments that have overlap boundaries.
 */
function mergeTinySegments(
  lines: readonly string[],
  segments: readonly RawSegment[],
  minChunkChars: number,
  maxChunkChars: number,
): RawSegment[] {
  if (segments.length <= 1) {
    return [...segments];
  }

  const merged: RawSegment[] = [];
  let i = 0;

  while (i < segments.length) {
    const first = segments[i];
    if (!first) {
      break;
    }
    let current: RawSegment = {
      ...first,
      symbolNames: [...first.symbolNames],
    };

    while (i + 1 < segments.length) {
      const next = segments[i + 1];
      if (!next || next.hasOverlap || current.hasOverlap) {
        break;
      }
      const currentLen = segmentCharLength(lines, current.startLine, current.endLine);
      const nextLen = segmentCharLength(lines, next.startLine, next.endLine);
      if (currentLen >= minChunkChars && nextLen >= minChunkChars) {
        break;
      }
      const combinedLen = segmentCharLength(lines, current.startLine, next.endLine);
      if (combinedLen > maxChunkChars) {
        break;
      }
      current = mergeTwoSegments(current, next);
      i++;
    }

    merged.push(current);
    i++;
  }

  // If the trailing segment is still tiny and can merge backward safely, do so
  if (merged.length >= 2) {
    const last = merged[merged.length - 1];
    const prev = merged[merged.length - 2];
    if (
      last &&
      prev &&
      !last.hasOverlap &&
      !prev.hasOverlap &&
      segmentCharLength(lines, last.startLine, last.endLine) < minChunkChars &&
      segmentCharLength(lines, prev.startLine, last.endLine) <= maxChunkChars
    ) {
      merged.splice(merged.length - 2, 2, mergeTwoSegments(prev, last));
    }
  }

  return merged;
}

function mergeTwoSegments(a: RawSegment, b: RawSegment): RawSegment {
  const symbolNames = Array.from(new Set([...a.symbolNames, ...b.symbolNames]));
  const symbolQualifiedName = a.symbolQualifiedName ?? b.symbolQualifiedName;
  let symbolLabel = '<module>';
  if (symbolNames.length > 0) {
    symbolLabel = symbolNames.join(', ');
  } else if (a.symbolLabel !== '<module>') {
    symbolLabel = a.symbolLabel;
  } else if (b.symbolLabel !== '<module>') {
    symbolLabel = b.symbolLabel;
  }

  return {
    startLine: a.startLine,
    endLine: b.endLine,
    symbolQualifiedName,
    symbolNames,
    symbolLabel,
    hasOverlap: a.hasOverlap,
  };
}

function isMarkdownFile(filePath: string, language?: string): boolean {
  if (language === 'markdown') {
    return true;
  }
  return /\.(md|mdx|markdown)$/i.test(filePath);
}

/**
 * Chunks Markdown files by heading sections outside fenced code blocks, then splits
 * oversized sections on paragraph/blank-line boundaries and merges tiny sections.
 */
function buildMarkdownSegments(lines: readonly string[]): RawSegment[] {
  const sections: RawSegment[] = [];
  let inFence = false;
  let fenceMarker = '';
  let sectionStart = 1;
  let sectionLabel = '<document>';

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const line = lines[i] ?? '';
    const trimmed = line.trimStart();

    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch?.[1]) {
      const marker = fenceMatch[1][0] ?? '`';
      if (!inFence) {
        inFence = true;
        fenceMarker = marker;
      } else if (marker === fenceMarker) {
        inFence = false;
        fenceMarker = '';
      }
      continue;
    }

    if (!inFence) {
      const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*$/);
      if (headingMatch?.[2] && lineNum > sectionStart) {
        sections.push({
          startLine: sectionStart,
          endLine: lineNum - 1,
          symbolQualifiedName: null,
          symbolNames: [],
          symbolLabel: sectionLabel,
          hasOverlap: false,
        });
        sectionStart = lineNum;
        sectionLabel = headingMatch[2].trim();
      } else if (headingMatch?.[2] && lineNum === sectionStart) {
        sectionLabel = headingMatch[2].trim();
      }
    }
  }

  if (sectionStart <= lines.length) {
    sections.push({
      startLine: sectionStart,
      endLine: lines.length,
      symbolQualifiedName: null,
      symbolNames: [],
      symbolLabel: sectionLabel,
      hasOverlap: false,
    });
  }

  return sections;
}

/**
 * Chunks generic non-code files (JSON, YAML, TOML, config, plain text) by blank-line
 * paragraphs or line boundaries.
 */
function buildPlainTextSegments(lines: readonly string[]): RawSegment[] {
  const segments: RawSegment[] = [];
  let blockStart = 1;

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const line = lines[i] ?? '';
    if (line.trim() === '' && lineNum > blockStart) {
      segments.push({
        startLine: blockStart,
        endLine: lineNum,
        symbolQualifiedName: null,
        symbolNames: [],
        symbolLabel: '<config>',
        hasOverlap: false,
      });
      blockStart = lineNum + 1;
    }
  }

  if (blockStart <= lines.length) {
    segments.push({
      startLine: blockStart,
      endLine: lines.length,
      symbolQualifiedName: null,
      symbolNames: [],
      symbolLabel: '<config>',
      hasOverlap: false,
    });
  }

  return segments;
}

/**
 * Splits a source file into deterministic, AST-aligned (for code) or section-aligned
 * (for docs/config) chunks with canonical headers and SHA-256 content hashes.
 */
export async function chunkFile(
  input: ChunkFileInput,
  options: ChunkOptions = {},
): Promise<CodeChunk[]> {
  const minChunkChars = options.minChunkChars ?? DEFAULT_MIN_CHUNK_CHARS;
  const maxChunkChars = options.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS;
  const overlapStatements = options.overlapStatements ?? DEFAULT_OVERLAP_STATEMENTS;
  const overlapLines = options.overlapLines ?? DEFAULT_OVERLAP_LINES;

  const lines = splitNormalizedLines(input.source);
  if (lines.length === 0) {
    return [];
  }

  const parseLang = input.language ? normalizeParseLanguage(input.language) : null;

  let rawSegments: RawSegment[];
  let boundaries: AstBoundaries = {
    topLevelStatements: [],
    bodyStatementsByRange: new Map(),
  };

  if (parseLang) {
    let symbols: readonly ParsedSymbol[];
    if (input.symbols) {
      symbols = input.symbols;
    } else {
      const parsed = await parseFile({
        filePath: input.filePath,
        language: parseLang,
        source: input.source,
      });
      symbols = parsed.status === 'ok' || parsed.status === 'partial' ? parsed.symbols : [];
    }

    boundaries = await extractAstBoundaries(parseLang, input.source);
    rawSegments = buildCodeSegments(lines, symbols, boundaries, maxChunkChars);
  } else if (isMarkdownFile(input.filePath, input.language)) {
    rawSegments = buildMarkdownSegments(lines);
  } else {
    rawSegments = buildPlainTextSegments(lines);
  }

  // Split any oversized segments on statement/line boundaries
  const splitSegments: RawSegment[] = [];
  for (const seg of rawSegments) {
    const parts = splitOversizedSegment(
      lines,
      seg,
      boundaries,
      maxChunkChars,
      overlapStatements,
      overlapLines,
    );
    splitSegments.push(...parts);
  }

  // Merge tiny adjacent segments up to minChunkChars (without exceeding maxChunkChars)
  const finalSegments = mergeTinySegments(lines, splitSegments, minChunkChars, maxChunkChars);

  return finalSegments.map((seg) => finalizeChunk(input.filePath, lines, seg));
}
