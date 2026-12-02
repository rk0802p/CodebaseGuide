import { describe, expect, it } from 'vitest';
import { isTestFile } from '../ingestion/language-detect.js';
import { ImportResolver } from './import-resolver.js';
import { type FileTestLinkInput, buildTestLinks } from './test-links.js';

describe('buildTestLinks', () => {
  it('links test files to imported files and symbols, ignoring test-helper imports', () => {
    const files: FileTestLinkInput[] = [
      {
        fileId: 'f-svc',
        path: 'src/user-service.ts',
        language: 'ts',
        isTest: isTestFile('src/user-service.ts'),
        imports: [],
        symbols: [
          {
            symbolId: 'sym:UserService',
            fileId: 'f-svc',
            filePath: 'src/user-service.ts',
            name: 'UserService',
            qualifiedName: 'UserService',
            kind: 'class',
            exported: true,
          },
          {
            symbolId: 'sym:formatUser',
            fileId: 'f-svc',
            filePath: 'src/user-service.ts',
            name: 'formatUser',
            qualifiedName: 'formatUser',
            kind: 'function',
            exported: true,
          },
        ],
      },
      {
        fileId: 'f-helper',
        path: 'tests/test-helpers.ts',
        language: 'ts',
        isTest: true,
        imports: [],
      },
      {
        fileId: 'f-test',
        path: 'tests/user-service.test.ts',
        language: 'ts',
        isTest: isTestFile('tests/user-service.test.ts'),
        imports: [
          {
            specifier: '../src/user-service',
            importedNames: ['UserService'],
            typeOnly: false,
            kind: 'esm',
            line: 1,
          },
          {
            specifier: './test-helpers',
            importedNames: ['makeUser'],
            typeOnly: false,
            kind: 'esm',
            line: 2,
          },
        ],
      },
    ];

    const resolver = new ImportResolver({ repoFiles: files.map((f) => f.path) });
    const edges = buildTestLinks('repo-test', files, resolver);

    expect(edges).toEqual([
      {
        repoId: 'repo-test',
        srcType: 'file',
        srcId: 'f-test',
        dstType: 'file',
        dstId: 'f-svc',
        kind: 'tests',
        confidence: 1.0,
        meta: {
          method: 'import',
          specifier: '../src/user-service',
          targetPath: 'src/user-service.ts',
        },
      },
      {
        repoId: 'repo-test',
        srcType: 'file',
        srcId: 'f-test',
        dstType: 'symbol',
        dstId: 'sym:UserService',
        kind: 'tests',
        confidence: 0.95,
        meta: {
          method: 'imported_symbol',
          specifier: '../src/user-service',
          symbolName: 'UserService',
        },
      },
    ]);
  });

  it('uses low-confidence naming heuristic fallback when test file has no resolved code imports', () => {
    const files: FileTestLinkInput[] = [
      {
        fileId: 'f-billing',
        path: 'src/billing.py',
        language: 'python',
        isTest: false,
        imports: [],
      },
      {
        fileId: 'f-auth',
        path: 'src/auth.ts',
        language: 'ts',
        isTest: false,
        imports: [],
      },
      {
        fileId: 'f-py-test',
        path: 'tests/test_billing.py',
        language: 'python',
        isTest: isTestFile('tests/test_billing.py'),
        imports: [
          {
            specifier: 'pytest',
            importedNames: [],
            typeOnly: false,
            kind: 'python',
            line: 1,
          },
        ],
      },
      {
        fileId: 'f-ts-spec',
        path: 'tests/auth.spec.ts',
        language: 'ts',
        isTest: isTestFile('tests/auth.spec.ts'),
        imports: [],
      },
    ];

    const resolver = new ImportResolver({ repoFiles: files.map((f) => f.path) });
    const edges = buildTestLinks('repo-fallback', files, resolver);

    expect(edges).toEqual([
      {
        repoId: 'repo-fallback',
        srcType: 'file',
        srcId: 'f-ts-spec',
        dstType: 'file',
        dstId: 'f-auth',
        kind: 'tests',
        confidence: 0.35,
        meta: {
          method: 'naming_heuristic',
          stem: 'auth',
          targetPath: 'src/auth.ts',
          candidateCount: 1,
        },
      },
      {
        repoId: 'repo-fallback',
        srcType: 'file',
        srcId: 'f-py-test',
        dstType: 'file',
        dstId: 'f-billing',
        kind: 'tests',
        confidence: 0.35,
        meta: {
          method: 'naming_heuristic',
          stem: 'billing',
          targetPath: 'src/billing.py',
          candidateCount: 1,
        },
      },
    ]);
  });
});
