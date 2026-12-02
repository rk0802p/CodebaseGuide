import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LanguageRegistry, parseFile } from './registry.js';
import { extractTsSymbols } from './ts-symbols.js';
import type { ParsedSymbol } from './types.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const FIXTURES_DIR = path.join(REPO_ROOT, 'fixtures');

interface GoldenFile {
  language: string;
  symbols: ParsedSymbol[];
}

interface GoldenFixture {
  files: Record<string, GoldenFile>;
}

function createTsSymbolRegistry(): LanguageRegistry {
  const mkAdapter = (language: 'ts' | 'tsx' | 'js' | 'jsx') => ({
    language,
    extractSymbols: extractTsSymbols,
    extractImports: () => [],
    extractCalls: () => [],
  });
  return new LanguageRegistry([
    mkAdapter('ts'),
    mkAdapter('tsx'),
    mkAdapter('js'),
    mkAdapter('jsx'),
  ]);
}

describe('TS/JS symbol extraction', () => {
  it('matches golden symbols on ts-basic, ts-express, and next-app', async () => {
    const registry = createTsSymbolRegistry();
    for (const fixtureName of ['ts-basic', 'ts-express', 'next-app']) {
      const fixtureDir = path.join(FIXTURES_DIR, fixtureName);
      const golden = JSON.parse(
        fs.readFileSync(path.join(fixtureDir, 'golden.json'), 'utf8'),
      ) as GoldenFixture;

      for (const [relPath, spec] of Object.entries(golden.files)) {
        const source = fs.readFileSync(path.join(fixtureDir, relPath), 'utf8');
        const res = await parseFile({
          filePath: relPath,
          language: spec.language,
          source,
          registry,
        });
        expect(res.status).toBe('ok');
        if (res.status !== 'ok') {
          throw new Error(`Expected ok for ${relPath}`);
        }
        expect(res.symbols).toEqual(spec.symbols);
      }
    }
  });

  it('handles default exports, overloads, nested functions, class expressions, decorators, and TSX', async () => {
    const registry = createTsSymbolRegistry();
    const source = [
      'function overloaded(a: string): string;',
      'function overloaded(a: number): number;',
      'function overloaded(a: string | number) {',
      '  function nestedHelper() { return a; }',
      '  return nestedHelper();',
      '}',
      '',
      'const AnonClass = class {',
      '  run() { return 1; }',
      '};',
      '',
      'function sealed(target: unknown) { return target; }',
      '',
      '@sealed',
      'export default class DecoratedService {',
      "  greet() { return 'hi'; }",
      '}',
    ].join('\n');

    const res = await parseFile({
      filePath: 'edge.ts',
      language: 'ts',
      source,
      registry,
    });
    expect(res.status).toBe('ok');
    if (res.status !== 'ok') {
      throw new Error('Expected ok');
    }

    const names = res.symbols.map((s) => `${s.qualifiedName}:${s.kind}`);
    expect(names).toContain('overloaded:function');
    expect(names).toContain('overloaded.nestedHelper:function');
    expect(names).toContain('AnonClass:class');
    expect(names).toContain('AnonClass.run:method');
    expect(names).toContain('DecoratedService:class');
    expect(names).toContain('DecoratedService.greet:method');

    const decorated = res.symbols.find((s) => s.name === 'DecoratedService');
    expect(decorated?.exported).toBe(true);
    const nested = res.symbols.find((s) => s.name === 'nestedHelper');
    expect(nested?.parentQualifiedName).toBe('overloaded');

    const tsxRes = await parseFile({
      filePath: 'Comp.tsx',
      language: 'tsx',
      source: 'export const Card = ({ title }: { title: string }) => <div>{title}</div>;',
      registry,
    });
    expect(tsxRes.status).toBe('ok');
    if (tsxRes.status === 'ok') {
      expect(tsxRes.symbols[0]).toMatchObject({
        name: 'Card',
        kind: 'function',
        exported: true,
      });
    }
  });
});
