import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { ParsedCall, ParsedImport, ParsedSymbol } from './types.js';

interface GoldenFixture {
  fixture: string;
  entrypoints: string[];
  files: Record<
    string,
    {
      language: string;
      symbols: ParsedSymbol[];
      imports: ParsedImport[];
      calls: ParsedCall[];
    }
  >;
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const FIXTURES_DIR = path.join(REPO_ROOT, 'fixtures');
const EXPECTED_FIXTURES = ['ts-basic', 'ts-express', 'next-app', 'py-basic', 'py-fastapi'] as const;

describe('fixture corpus golden sanity', () => {
  it('verifies all expected fixtures, files, entrypoints, and line ranges exist', () => {
    for (const fixtureName of EXPECTED_FIXTURES) {
      const fixtureDir = path.join(FIXTURES_DIR, fixtureName);
      const goldenPath = path.join(fixtureDir, 'golden.json');
      expect(fs.existsSync(goldenPath)).toBe(true);

      const golden = JSON.parse(fs.readFileSync(goldenPath, 'utf8')) as GoldenFixture;
      expect(golden.fixture).toBe(fixtureName);
      expect(golden.entrypoints.length).toBeGreaterThan(0);

      for (const entrypoint of golden.entrypoints) {
        expect(fs.existsSync(path.join(fixtureDir, entrypoint))).toBe(true);
        expect(golden.files[entrypoint]).toBeDefined();
      }

      for (const [relPath, fileSpec] of Object.entries(golden.files)) {
        const absPath = path.join(fixtureDir, relPath);
        expect(fs.existsSync(absPath)).toBe(true);
        const lineCount = fs.readFileSync(absPath, 'utf8').split(/\r?\n/).length;

        for (const sym of fileSpec.symbols) {
          expect(sym.startLine).toBeGreaterThanOrEqual(1);
          expect(sym.endLine).toBeGreaterThanOrEqual(sym.startLine);
          expect(sym.endLine).toBeLessThanOrEqual(lineCount);
        }
        for (const imp of fileSpec.imports) {
          expect(imp.line).toBeGreaterThanOrEqual(1);
          expect(imp.line).toBeLessThanOrEqual(lineCount);
        }
        for (const call of fileSpec.calls) {
          expect(call.line).toBeGreaterThanOrEqual(1);
          expect(call.line).toBeLessThanOrEqual(lineCount);
        }
      }
    }
  });
});
