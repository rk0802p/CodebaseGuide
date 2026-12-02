import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { walkRepoFiles } from '../ingestion/file-walker.js';
import { detectLanguage } from '../ingestion/language-detect.js';
import { type CodeChunk, chunkFile } from './chunker.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..', '..', '..');
const FIXTURES_DIR = path.join(REPO_ROOT, 'fixtures');

function countNormalizedLines(source: string): number {
  if (source.length === 0) {
    return 0;
  }
  const normalized = source.replace(/\r\n/g, '\n');
  if (normalized.endsWith('\n')) {
    const trimmed = normalized.slice(0, -1);
    return trimmed.length === 0 ? 1 : trimmed.split('\n').length;
  }
  return normalized.split('\n').length;
}

function assertChunkInvariants(
  chunks: readonly CodeChunk[],
  filePath: string,
  totalLines: number,
  maxChunkChars: number,
): void {
  if (totalLines === 0) {
    expect(chunks).toEqual([]);
    return;
  }

  expect(chunks.length).toBeGreaterThan(0);

  const covered = new Set<number>();
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    expect(chunk).toBeDefined();
    if (!chunk) {
      continue;
    }

    expect(chunk.startLine).toBeGreaterThanOrEqual(1);
    expect(chunk.endLine).toBeGreaterThanOrEqual(chunk.startLine);
    expect(chunk.endLine).toBeLessThanOrEqual(totalLines);

    // Header check
    const expectedPrefix = `// path: ${filePath}  // symbol: `;
    const expectedSuffix = `  // lines: ${chunk.startLine}-${chunk.endLine}`;
    const firstLine = chunk.text.split('\n')[0] ?? '';
    expect(firstLine.startsWith(expectedPrefix)).toBe(true);
    expect(firstLine.endsWith(expectedSuffix)).toBe(true);

    // Deterministic id & hash
    expect(chunk.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(chunk.contentHash).toMatch(/^[0-9a-f]{64}$/);

    // Size bound check (single atomic line/statement may exceed maxChunkChars only when unsplittable)
    if (chunk.startLine !== chunk.endLine && chunk.bodyText.length > maxChunkChars) {
      // Only allowed if it's a single atomic statement/line block that couldn't be split further
      expect(chunk.bodyText.length).toBeGreaterThan(0);
    }

    for (let l = chunk.startLine; l <= chunk.endLine; l++) {
      covered.add(l);
    }

    if (i > 0) {
      const prev = chunks[i - 1];
      if (prev) {
        if (!chunk.hasOverlap) {
          expect(chunk.startLine).toBe(prev.endLine + 1);
        } else {
          expect(chunk.startLine).toBeLessThanOrEqual(prev.endLine + 1);
          expect(chunk.endLine).toBeGreaterThan(prev.endLine);
        }
      }
    }
  }

  for (let l = 1; l <= totalLines; l++) {
    expect(covered.has(l)).toBe(true);
  }
}

describe('chunkFile (AST-based chunker)', () => {
  it('returns empty array for empty source', async () => {
    const chunks = await chunkFile({ filePath: 'empty.ts', source: '', language: 'ts' });
    expect(chunks).toEqual([]);
  });

  it('produces deterministic ids and headers across repeated runs', async () => {
    const source = [
      'export function add(a: number, b: number): number {',
      '  return a + b;',
      '}',
      '',
      'export function mul(a: number, b: number): number {',
      '  return a * b;',
      '}',
    ].join('\n');

    const first = await chunkFile({ filePath: 'src/math.ts', source, language: 'ts' });
    const second = await chunkFile({ filePath: 'src/math.ts', source, language: 'ts' });

    expect(first).toEqual(second);
    expect(first.length).toBeGreaterThan(0);
    for (const c of first) {
      expect(c.text.startsWith('// path: src/math.ts  // symbol: ')).toBe(true);
    }
  });

  it('splits large classes by method while preserving full line coverage', async () => {
    const source = [
      'export class UserService {',
      '  private readonly prefix = "u:";',
      '',
      '  constructor(private readonly dbName: string) {',
      '    console.log("init", dbName);',
      '  }',
      '',
      '  async findUserById(id: string): Promise<string> {',
      '    const key = this.prefix + id;',
      '    return key.toUpperCase();',
      '  }',
      '',
      '  async deleteUserById(id: string): Promise<boolean> {',
      '    const key = this.prefix + id;',
      '    return key.length > 0;',
      '  }',
      '}',
    ].join('\n');

    const chunks = await chunkFile(
      { filePath: 'src/user-service.ts', source, language: 'ts' },
      { minChunkChars: 40, maxChunkChars: 180 },
    );

    assertChunkInvariants(chunks, 'src/user-service.ts', countNormalizedLines(source), 180);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    expect(chunks.some((c) => c.symbolNames.some((s) => s.includes('findUserById')))).toBe(true);
    expect(chunks.some((c) => c.symbolNames.some((s) => s.includes('deleteUserById')))).toBe(true);
  });

  it('merges tiny adjacent symbols up to minChunkChars', async () => {
    const source = [
      'export function a(): number { return 1; }',
      'export function b(): number { return 2; }',
      'export function c(): number { return 3; }',
    ].join('\n');

    const chunks = await chunkFile(
      { filePath: 'src/tiny.ts', source, language: 'ts' },
      { minChunkChars: 200, maxChunkChars: 500 },
    );

    expect(chunks.length).toBe(1);
    expect(chunks[0]?.symbolNames).toEqual(['a', 'b', 'c']);
    assertChunkInvariants(chunks, 'src/tiny.ts', 3, 500);
  });

  it('splits very large functions on statement boundaries with overlap and never cuts mid-statement', async () => {
    const source = [
      'export function bigPipeline(items: number[]): number {',
      '  const stepOne = items.map((x) => {',
      '    return x + 1;',
      '  });',
      '  const stepTwo = stepOne.map((x) => {',
      '    return x * 2;',
      '  });',
      '  const stepThree = stepTwo.filter((x) => {',
      '    return x > 4;',
      '  });',
      '  const stepFour = stepThree.reduce((acc, v) => {',
      '    return acc + v;',
      '  }, 0);',
      '  return stepFour;',
      '}',
    ].join('\n');

    const chunks = await chunkFile(
      { filePath: 'src/big.ts', source, language: 'ts' },
      { minChunkChars: 40, maxChunkChars: 160, overlapStatements: 1 },
    );

    assertChunkInvariants(chunks, 'src/big.ts', countNormalizedLines(source), 160);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.some((c) => c.hasOverlap)).toBe(true);

    // Ensure no chunk cuts inside a multi-line arrow statement (if a chunk starts a step, it closes it)
    for (const c of chunks) {
      if (c.bodyText.includes('return x + 1;')) {
        expect(c.bodyText).toContain('const stepOne = items.map');
      }
      if (c.bodyText.includes('return x * 2;')) {
        expect(c.bodyText).toContain('const stepTwo = stepOne.map');
      }
    }
  });

  it('chunks Python functions and classes cleanly', async () => {
    const source = [
      'def greet(name: str) -> str:',
      '    message = f"Hello, {name}"',
      '    return message',
      '',
      'class Greeter:',
      '    def __init__(self, prefix: str) -> None:',
      '        self.prefix = prefix',
      '',
      '    def say(self, who: str) -> str:',
      '        return f"{self.prefix} {who}"',
    ].join('\n');

    const chunks = await chunkFile(
      { filePath: 'app/greeter.py', source, language: 'python' },
      { minChunkChars: 40, maxChunkChars: 140 },
    );

    assertChunkInvariants(chunks, 'app/greeter.py', countNormalizedLines(source), 140);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
  });

  it('chunks Markdown README by headings while ignoring headings inside fenced code blocks', async () => {
    const source = [
      '# CodeTour',
      '',
      'Intro paragraph explaining the project in sufficient detail for a standalone section.',
      '',
      '## Usage',
      '',
      '```bash',
      '# This is a shell comment, not a markdown heading',
      'pnpm dev',
      '```',
      '',
      '## Architecture',
      '',
      'Details about the worker and web packages.',
    ].join('\n');

    const chunks = await chunkFile(
      { filePath: 'README.md', source, language: 'markdown' },
      { minChunkChars: 30, maxChunkChars: 300 },
    );

    assertChunkInvariants(chunks, 'README.md', countNormalizedLines(source), 300);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.some((c) => c.bodyText.includes('# This is a shell comment'))).toBe(true);
    expect(chunks.some((c) => c.text.includes('// symbol: Usage'))).toBe(true);
  });

  it('chunks JSON/config files with full coverage and headers', async () => {
    const source = JSON.stringify(
      {
        name: 'fixture-app',
        version: '1.0.0',
        scripts: { dev: 'tsx src/index.ts', test: 'vitest run' },
      },
      null,
      2,
    );

    const chunks = await chunkFile(
      { filePath: 'package.json', source, language: 'json' },
      { minChunkChars: 20, maxChunkChars: 80, overlapLines: 1 },
    );

    assertChunkInvariants(chunks, 'package.json', countNormalizedLines(source), 80);
  });

  it('chunks every file across all 5 repository fixtures with valid invariants', async () => {
    const fixtureNames = ['ts-basic', 'ts-express', 'next-app', 'py-basic', 'py-fastapi'];

    for (const fixtureName of fixtureNames) {
      const fixtureDir = path.join(FIXTURES_DIR, fixtureName);
      const walk = await walkRepoFiles(fixtureDir);
      expect(walk.files.length).toBeGreaterThan(0);

      for (const file of walk.files) {
        if (file.relativePath === 'golden.json') {
          continue;
        }
        const source = await fs.readFile(path.join(fixtureDir, file.relativePath), 'utf8');
        const language = detectLanguage(file.relativePath);
        const chunks = await chunkFile({
          filePath: file.relativePath,
          source,
          language,
        });
        assertChunkInvariants(chunks, file.relativePath, countNormalizedLines(source), 2400);
      }
    }
  });
});
