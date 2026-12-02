import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { detectLanguage, isTestFile } from '../ingestion/language-detect.js';
import { parseFile } from '../parsing/registry.js';
import { type SupportedParseLanguage, normalizeParseLanguage } from '../parsing/types.js';
import type { SymbolNodeInput } from './call-resolver.js';
import { type EntrypointFileInput, detectEntrypoints } from './entrypoints.js';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..', '..');

async function loadFixtureEntrypointInputs(
  fixtureName: string,
  relPaths: string[],
): Promise<EntrypointFileInput[]> {
  const inputs: EntrypointFileInput[] = [];
  for (const relPath of relPaths) {
    const source = await readFile(join(REPO_ROOT, 'fixtures', fixtureName, relPath), 'utf8');
    const detected = detectLanguage(relPath, source);
    const lang = normalizeParseLanguage(detected) as SupportedParseLanguage;
    const parsed = await parseFile({ filePath: relPath, language: lang, source });
    const symbols: SymbolNodeInput[] =
      parsed.status === 'ok' || parsed.status === 'partial'
        ? parsed.symbols.map((s) => ({
            symbolId: `${relPath}::${s.qualifiedName}`,
            fileId: relPath,
            filePath: relPath,
            name: s.name,
            qualifiedName: s.qualifiedName,
            kind: s.kind,
            parentQualifiedName: s.parentQualifiedName,
            exported: s.exported,
          }))
        : [];
    inputs.push({
      fileId: relPath,
      path: relPath,
      language: lang,
      source,
      isTest: isTestFile(relPath),
      symbols,
    });
  }
  return inputs;
}

describe('detectEntrypoints', () => {
  it('detects golden entrypoints for ts-express, next-app, and py-fastapi, and none in ts-basic', async () => {
    // 1. ts-express
    const expressFiles = await loadFixtureEntrypointInputs('ts-express', [
      'src/app.ts',
      'src/routes/health.ts',
    ]);
    const expressRes = detectEntrypoints('repo-express', expressFiles);
    expect(
      expressRes.entrypoints.map((e) => ({ type: e.type, label: e.label, filePath: e.filePath })),
    ).toEqual([{ type: 'http_route', label: 'GET /health', filePath: 'src/app.ts' }]);
    expect(
      expressRes.edges.every((e) => e.kind === 'routes_to' && e.srcType === 'entrypoint'),
    ).toBe(true);

    // 2. next-app
    const nextFiles = await loadFixtureEntrypointInputs('next-app', [
      'src/app/page.tsx',
      'src/components/UserBadge.tsx',
    ]);
    const nextRes = detectEntrypointHelper(nextFiles, 'repo-next');
    expect(
      nextRes.entrypoints.map((e) => ({ type: e.type, label: e.label, filePath: e.filePath })),
    ).toEqual([{ type: 'next_page', label: 'PAGE /', filePath: 'src/app/page.tsx' }]);

    // 3. py-fastapi
    const fastapiFiles = await loadFixtureEntrypointInputs('py-fastapi', ['app/main.py']);
    const fastapiRes = detectEntrypoints('repo-fastapi', fastapiFiles);
    expect(
      fastapiRes.entrypoints.map((e) => ({ type: e.type, label: e.label, filePath: e.filePath })),
    ).toEqual([{ type: 'http_route', label: 'GET /items', filePath: 'app/main.py' }]);

    // 4. ts-basic -> zero false entrypoints
    const tsBasicFiles = await loadFixtureEntrypointInputs('ts-basic', [
      'src/index.ts',
      'src/types.ts',
      'src/user-service.ts',
    ]);
    const tsBasicRes = detectEntrypoints('repo-basic', tsBasicFiles);
    expect(tsBasicRes.entrypoints).toEqual([]);
    expect(tsBasicRes.edges).toEqual([]);
  });

  it('detects package.json bin/main, Python __main__, and CLI parsers', () => {
    const files: EntrypointFileInput[] = [
      {
        fileId: 'f-pkg',
        path: 'package.json',
        language: 'other',
        source: JSON.stringify({
          name: 'my-cli',
          main: './src/index.ts',
          bin: { mycli: './src/cli.ts' },
        }),
        isTest: false,
        symbols: [],
      },
      {
        fileId: 'f-idx',
        path: 'src/index.ts',
        language: 'ts',
        source: 'export const ok = true;',
        isTest: false,
        symbols: [],
      },
      {
        fileId: 'f-cli',
        path: 'src/cli.ts',
        language: 'ts',
        source: `program.command('ingest').action(() => {});`,
        isTest: false,
        symbols: [],
      },
      {
        fileId: 'f-py',
        path: 'scripts/run.py',
        language: 'python',
        source: `import click\n\n@click.command()\ndef sync():\n    pass\n\nif __name__ == "__main__":\n    sync()\n`,
        isTest: false,
        symbols: [
          {
            symbolId: 'scripts/run.py::sync',
            fileId: 'f-py',
            filePath: 'scripts/run.py',
            name: 'sync',
            qualifiedName: 'sync',
            kind: 'function',
            exported: true,
          },
        ],
      },
    ];

    const res = detectEntrypoints('repo-cli', files);
    expect(res.entrypoints.map((e) => ({ type: e.type, label: e.label }))).toEqual([
      { type: 'package_main', label: 'MAIN my-cli' },
      { type: 'package_bin', label: 'BIN mycli' },
      { type: 'cli_command', label: 'CLI sync' },
      { type: 'python_main', label: '__main__' },
      { type: 'cli_command', label: 'CLI ingest' },
    ]);
  });
});

function detectEntrypointHelper(files: EntrypointFileInput[], repoId: string) {
  return detectEntrypoints(repoId, files);
}
