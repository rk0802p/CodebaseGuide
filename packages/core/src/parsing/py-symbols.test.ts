import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { extractPySymbols } from './py-symbols.js';
import { LanguageRegistry, parseFile } from './registry.js';
import type { ParsedSymbol } from './types.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const FIXTURES_DIR = path.join(REPO_ROOT, 'fixtures');

interface GoldenFixture {
  files: Record<string, { language: string; symbols: ParsedSymbol[] }>;
}

function createPySymbolRegistry(): LanguageRegistry {
  return new LanguageRegistry([
    {
      language: 'python',
      extractSymbols: extractPySymbols,
      extractImports: () => [],
      extractCalls: () => [],
    },
  ]);
}

describe('Python symbol extraction', () => {
  it('matches golden symbols on py-basic and py-fastapi', async () => {
    const registry = createPySymbolRegistry();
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
        expect(res.symbols).toEqual(spec.symbols);
      }
    }
  });

  it('handles nested defs, @staticmethod/@property, and ignores lambdas', async () => {
    const registry = createPySymbolRegistry();
    const source = [
      'mapper = lambda x: x + 1',
      '',
      'class Box:',
      '    @staticmethod',
      '    def empty():',
      '        """Return empty box."""',
      '        return None',
      '',
      '    @property',
      '    def size(self):',
      '        def compute():',
      '            return 0',
      '        return compute()',
    ].join('\n');

    const res = await parseFile({
      filePath: 'edge.py',
      language: 'python',
      source,
      registry,
    });
    expect(res.status).toBe('ok');
    if (res.status !== 'ok') {
      throw new Error('Expected ok');
    }

    const qnames = res.symbols.map((s) => `${s.qualifiedName}:${s.kind}`);
    expect(qnames).not.toContain('mapper:constant');
    expect(qnames).toContain('Box:class');
    expect(qnames).toContain('Box.empty:method');
    expect(qnames).toContain('Box.size:method');
    expect(qnames).toContain('Box.size.compute:function');

    const emptyMethod = res.symbols.find((s) => s.qualifiedName === 'Box.empty');
    expect(emptyMethod?.docHint).toBe('Return empty box.');
  });
});
