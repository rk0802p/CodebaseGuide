import { describe, expect, it } from 'vitest';
import { getGrammarLoadCount, loadGrammar } from './grammar-loader.js';
import { LanguageRegistry, parseFile } from './registry.js';

describe('parser infrastructure', () => {
  it('returns a typed skip for unsupported languages', async () => {
    const result = await parseFile({
      filePath: 'README.md',
      language: 'other',
      source: '# Hello world',
    });

    expect(result).toEqual({
      status: 'skipped',
      reason: 'unsupported_language',
      language: 'other',
    });
  });

  it('parses files with syntax errors into a flagged partial result', async () => {
    const registry = new LanguageRegistry([
      {
        language: 'ts',
        extractSymbols: (ctx) =>
          ctx.rootNode.descendantsOfType('function_declaration').map((node) => ({
            name: node.childForFieldName('name')?.text ?? 'anonymous',
            qualifiedName: node.childForFieldName('name')?.text ?? 'anonymous',
            kind: 'function',
            signature: node.text.split('\n')[0] ?? '',
            startLine: node.startPosition.row + 1,
            endLine: node.endPosition.row + 1,
            exported: true,
          })),
        extractImports: () => [],
        extractCalls: () => [],
      },
    ]);

    const result = await parseFile({
      filePath: 'broken.ts',
      language: 'ts',
      source: [
        'export function validOne() { return 1; }',
        'const broken = ;',
        'export function validTwo() { return 3; }',
      ].join('\n'),
      registry,
    });

    expect(result.status).toBe('partial');
    if (result.status !== 'partial') {
      throw new Error('Expected partial result');
    }
    expect(result.hasSyntaxErrors).toBe(true);
    expect(result.errorCount).toBeGreaterThanOrEqual(1);
    expect(result.symbols.map((s) => s.name)).toContain('validOne');
    expect(result.symbols.map((s) => s.name)).toContain('validTwo');
  });

  it('loads and caches each grammar once', async () => {
    const first = await loadGrammar('python');
    const second = await loadGrammar('python');
    expect(first).toBe(second);
    expect(getGrammarLoadCount('python')).toBe(1);

    await parseFile({
      filePath: 'a.js',
      language: 'js',
      source: 'export const a = 1;',
    });
    await parseFile({
      filePath: 'b.jsx',
      language: 'jsx',
      source: 'export const B = () => <div />;',
    });
    expect(getGrammarLoadCount('js')).toBe(1);
    expect(getGrammarLoadCount('jsx')).toBe(1);
  });
});
