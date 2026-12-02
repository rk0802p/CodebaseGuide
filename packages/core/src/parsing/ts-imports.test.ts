import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LanguageRegistry, parseFile } from './registry.js';
import { extractTsImports } from './ts-imports.js';
import type { ParsedImport } from './types.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const FIXTURES_DIR = path.join(REPO_ROOT, 'fixtures');

interface GoldenFixture {
  files: Record<string, { language: string; imports: ParsedImport[] }>;
}

function createTsImportRegistry(): LanguageRegistry {
  const mkAdapter = (language: 'ts' | 'tsx' | 'js' | 'jsx') => ({
    language,
    extractSymbols: () => [],
    extractImports: extractTsImports,
    extractCalls: () => [],
  });
  return new LanguageRegistry([
    mkAdapter('ts'),
    mkAdapter('tsx'),
    mkAdapter('js'),
    mkAdapter('jsx'),
  ]);
}

describe('TS/JS import and export extraction', () => {
  it('matches golden imports on ts-basic, ts-express, and next-app', async () => {
    const registry = createTsImportRegistry();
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
        expect(res.imports).toEqual(spec.imports);
      }
    }
  });

  it('handles import type, side-effect, export *, require(), literal and unresolved dynamic import()', async () => {
    const registry = createTsImportRegistry();
    const source = [
      'import type { Config } from "./config.js";',
      'import "./polyfill.js";',
      'export * from "./reexported.js";',
      'const { readFile } = require("node:fs");',
      'async function load(name: string) {',
      '  const literal = await import("./literal.js");',
      '  const dynamic = await import(name);',
      '  return [literal, dynamic, readFile];',
      '}',
    ].join('\n');

    const res = await parseFile({
      filePath: 'imports.ts',
      language: 'ts',
      source,
      registry,
    });
    expect(res.status).toBe('ok');
    if (res.status !== 'ok') {
      throw new Error('Expected ok');
    }

    expect(res.imports).toEqual([
      {
        specifier: './config.js',
        importedNames: ['Config'],
        typeOnly: true,
        kind: 'esm',
        line: 1,
      },
      {
        specifier: './polyfill.js',
        importedNames: [],
        typeOnly: false,
        kind: 'esm',
        line: 2,
      },
      {
        specifier: './reexported.js',
        importedNames: [],
        typeOnly: false,
        kind: 'reexport',
        isStar: true,
        line: 3,
      },
      {
        specifier: 'node:fs',
        importedNames: ['readFile'],
        typeOnly: false,
        kind: 'cjs',
        line: 4,
      },
      {
        specifier: './literal.js',
        importedNames: [],
        typeOnly: false,
        kind: 'dynamic',
        line: 6,
      },
      {
        specifier: 'name',
        importedNames: [],
        typeOnly: false,
        kind: 'dynamic',
        unresolved: true,
        line: 7,
      },
    ]);
  });
});
