import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { extractPyImports } from './py-imports.js';
import { LanguageRegistry, parseFile } from './registry.js';
import type { ParsedImport } from './types.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const FIXTURES_DIR = path.join(REPO_ROOT, 'fixtures');

interface GoldenFixture {
  files: Record<string, { language: string; imports: ParsedImport[] }>;
}

function createPyImportRegistry(): LanguageRegistry {
  return new LanguageRegistry([
    {
      language: 'python',
      extractSymbols: () => [],
      extractImports: extractPyImports,
      extractCalls: () => [],
    },
  ]);
}

describe('Python import extraction', () => {
  it('matches golden imports on py-basic and py-fastapi', async () => {
    const registry = createPyImportRegistry();
    for (const fixtureName of ['py-basic', 'py-fastapi']) {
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

  it('handles aliased, relative, star, and conditional Python imports', async () => {
    const registry = createPyImportRegistry();
    const source = [
      'import sys as system',
      'from . import helper',
      'from ..pkg import Widget as W',
      'from legacy import *',
      'if True:',
      '    import typing',
    ].join('\n');

    const res = await parseFile({
      filePath: 'imports.py',
      language: 'python',
      source,
      registry,
    });
    expect(res.status).toBe('ok');
    if (res.status !== 'ok') {
      throw new Error('Expected ok');
    }

    expect(res.imports).toEqual([
      {
        specifier: 'sys',
        importedNames: ['system'],
        typeOnly: false,
        kind: 'python',
        relativeLevel: 0,
        line: 1,
      },
      {
        specifier: '.',
        importedNames: ['helper'],
        typeOnly: false,
        kind: 'python',
        relativeLevel: 1,
        line: 2,
      },
      {
        specifier: '..pkg',
        importedNames: ['Widget'],
        typeOnly: false,
        kind: 'python',
        relativeLevel: 2,
        line: 3,
      },
      {
        specifier: 'legacy',
        importedNames: [],
        typeOnly: false,
        kind: 'python',
        relativeLevel: 0,
        isStar: true,
        unresolved: true,
        line: 4,
      },
      {
        specifier: 'typing',
        importedNames: ['typing'],
        typeOnly: false,
        kind: 'python',
        relativeLevel: 0,
        conditional: true,
        line: 6,
      },
    ]);
  });
});
