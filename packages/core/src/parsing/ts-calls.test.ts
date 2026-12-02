import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LanguageRegistry, parseFile } from './registry.js';
import { extractTsCalls } from './ts-calls.js';
import type { ParsedCall } from './types.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const FIXTURES_DIR = path.join(REPO_ROOT, 'fixtures');

interface GoldenFixture {
  files: Record<string, { language: string; calls: ParsedCall[] }>;
}

function createTsCallRegistry(): LanguageRegistry {
  const mkAdapter = (language: 'ts' | 'tsx' | 'js' | 'jsx') => ({
    language,
    extractSymbols: () => [],
    extractImports: () => [],
    extractCalls: extractTsCalls,
  });
  return new LanguageRegistry([
    mkAdapter('ts'),
    mkAdapter('tsx'),
    mkAdapter('js'),
    mkAdapter('jsx'),
  ]);
}

describe('TS/JS call site extraction', () => {
  it('matches golden calls on ts-basic, ts-express, and next-app', async () => {
    const registry = createTsCallRegistry();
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
        expect(res.calls).toEqual(spec.calls);
      }
    }
  });

  it('extracts plain, member, chained, new, tagged template, JSX, and callback-enclosed calls', async () => {
    const registry = createTsCallRegistry();
    const source = [
      'export function processItems(items: string[]) {',
      '  const svc = new Service();',
      '  const query = sql`SELECT 1`;',
      '  helper(query);',
      '  svc.fetch().then((res) => transform(res));',
      '  return <ResultView data={svc} />;',
      '}',
    ].join('\n');

    const res = await parseFile({
      filePath: 'calls.tsx',
      language: 'tsx',
      source,
      registry,
    });
    expect(res.status).toBe('ok');
    if (res.status !== 'ok') {
      throw new Error('Expected ok');
    }

    expect(res.calls).toEqual([
      {
        callee: 'Service',
        enclosingQualifiedName: 'processItems',
        line: 2,
        callKind: 'new',
      },
      {
        callee: 'sql',
        enclosingQualifiedName: 'processItems',
        line: 3,
        callKind: 'tagged_template',
      },
      {
        callee: 'helper',
        enclosingQualifiedName: 'processItems',
        line: 4,
        callKind: 'call',
      },
      {
        callee: 'then',
        enclosingQualifiedName: 'processItems',
        line: 5,
        callKind: 'member',
      },
      {
        callee: 'svc.fetch',
        enclosingQualifiedName: 'processItems',
        line: 5,
        callKind: 'member',
      },
      {
        callee: 'transform',
        enclosingQualifiedName: 'processItems',
        line: 5,
        callKind: 'call',
      },
      {
        callee: 'ResultView',
        enclosingQualifiedName: 'processItems',
        line: 6,
        callKind: 'jsx',
      },
    ]);
  });
});
