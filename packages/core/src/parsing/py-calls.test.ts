import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { extractPyCalls } from './py-calls.js';
import { LanguageRegistry, parseFile } from './registry.js';
import type { ParsedCall } from './types.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const FIXTURES_DIR = path.join(REPO_ROOT, 'fixtures');

interface GoldenFixture {
  files: Record<string, { language: string; calls: ParsedCall[] }>;
}

function createPyCallRegistry(): LanguageRegistry {
  return new LanguageRegistry([
    {
      language: 'python',
      extractSymbols: () => [],
      extractImports: () => [],
      extractCalls: extractPyCalls,
    },
  ]);
}

describe('Python call site extraction', () => {
  it('matches golden calls on py-basic and py-fastapi', async () => {
    const registry = createPyCallRegistry();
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
        expect(res.calls).toEqual(spec.calls);
      }
    }
  });

  it('attributes calls inside comprehensions and lambdas to the enclosing named symbol', async () => {
    const registry = createPyCallRegistry();
    const source = [
      'def transform(items):',
      '    cleaned = [normalize(x) for x in items]',
      '    fn = lambda y: y.strip()',
      '    return fn(cleaned[0])',
    ].join('\n');

    const res = await parseFile({
      filePath: 'calls.py',
      language: 'python',
      source,
      registry,
    });
    expect(res.status).toBe('ok');
    if (res.status !== 'ok') {
      throw new Error('Expected ok');
    }

    expect(res.calls).toEqual([
      {
        callee: 'normalize',
        enclosingQualifiedName: 'transform',
        line: 2,
        callKind: 'call',
      },
      {
        callee: 'y.strip',
        enclosingQualifiedName: 'transform',
        line: 3,
        callKind: 'member',
      },
      {
        callee: 'fn',
        enclosingQualifiedName: 'transform',
        line: 4,
        callKind: 'call',
      },
    ]);
  });
});
