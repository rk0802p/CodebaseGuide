import { describe, expect, it } from 'vitest';
import type { ParsedImport } from '../parsing/types.js';
import {
  type AmbiguousResolutionLog,
  ImportResolver,
  extractExternalPackageName,
  parseTsConfig,
  parseWorkspacePackage,
} from './import-resolver.js';

function makeImport(specifier: string, overrides: Partial<ParsedImport> = {}): ParsedImport {
  return {
    specifier,
    importedNames: [],
    typeOnly: false,
    kind: 'esm',
    line: 1,
    ...overrides,
  };
}

describe('import-resolver', () => {
  it('resolves relative TS/JS imports: exact, extension, index, and TS-ESM .js remap', () => {
    const resolver = new ImportResolver({
      repoFiles: [
        'src/index.ts',
        'src/types.ts',
        'src/components/Button.tsx',
        'src/utils/index.ts',
        'src/legacy.js',
      ],
    });

    expect(resolver.resolve('src/index.ts', 'ts', makeImport('./types.ts'))).toMatchObject({
      status: 'resolved',
      targetPath: 'src/types.ts',
      method: 'relative_exact',
      confidence: 1.0,
    });

    expect(resolver.resolve('src/index.ts', 'ts', makeImport('./types.js'))).toMatchObject({
      status: 'resolved',
      targetPath: 'src/types.ts',
      method: 'relative_ts_esm_remap',
    });

    expect(resolver.resolve('src/index.ts', 'ts', makeImport('./components/Button'))).toMatchObject(
      {
        status: 'resolved',
        targetPath: 'src/components/Button.tsx',
        method: 'relative_extension',
      },
    );

    expect(resolver.resolve('src/index.ts', 'ts', makeImport('./utils'))).toMatchObject({
      status: 'resolved',
      targetPath: 'src/utils/index.ts',
      method: 'relative_index',
    });

    expect(resolver.resolve('src/utils/index.ts', 'ts', makeImport('../legacy'))).toMatchObject({
      status: 'resolved',
      targetPath: 'src/legacy.js',
      method: 'relative_extension',
    });

    expect(resolver.resolve('src/index.ts', 'ts', makeImport('./missing'))).toMatchObject({
      status: 'unresolved',
      reason: 'relative_target_not_found',
    });

    expect(resolver.resolve('src/index.ts', 'ts', makeImport('../../outside'))).toMatchObject({
      status: 'unresolved',
      reason: 'relative_escapes_repo_root',
    });
  });

  it('resolves tsconfig paths and baseUrl using nearest tsconfig', () => {
    const rootTsConfig = parseTsConfig(
      `// root config
      {
        "compilerOptions": {
          "baseUrl": ".",
          "paths": {
            "@/*": ["src/*"],
            "@exact": ["src/exact-target.ts"],
          }
        }
      }`,
      'tsconfig.json',
    );
    const webTsConfig = parseTsConfig(
      `{
        "compilerOptions": {
          "baseUrl": "src",
          "paths": {
            "@/*": ["./*"]
          }
        }
      }`,
      'apps/web/tsconfig.json',
    );

    if (!rootTsConfig || !webTsConfig) {
      throw new Error('Expected tsconfig fixtures to parse');
    }

    const resolver = new ImportResolver({
      repoFiles: [
        'src/exact-target.ts',
        'src/lib/auth.ts',
        'src/shared/date.ts',
        'apps/web/src/components/Header.tsx',
        'apps/web/src/utils/format.ts',
      ],
      tsconfigs: [rootTsConfig, webTsConfig],
    });

    expect(resolver.resolve('src/index.ts', 'ts', makeImport('@exact'))).toMatchObject({
      status: 'resolved',
      targetPath: 'src/exact-target.ts',
      method: 'tsconfig_path',
    });

    expect(resolver.resolve('src/index.ts', 'ts', makeImport('@/lib/auth'))).toMatchObject({
      status: 'resolved',
      targetPath: 'src/lib/auth.ts',
      method: 'tsconfig_path',
    });

    // baseUrl fallback when paths don't match
    expect(resolver.resolve('src/index.ts', 'ts', makeImport('src/shared/date'))).toMatchObject({
      status: 'resolved',
      targetPath: 'src/shared/date.ts',
      method: 'tsconfig_baseurl',
    });

    // Nearest tsconfig (apps/web/tsconfig.json) wins for apps/web files
    expect(
      resolver.resolve('apps/web/src/app/page.tsx', 'tsx', makeImport('@/components/Header')),
    ).toMatchObject({
      status: 'resolved',
      targetPath: 'apps/web/src/components/Header.tsx',
      method: 'tsconfig_path',
    });

    expect(
      resolver.resolve('apps/web/src/app/page.tsx', 'tsx', makeImport('utils/format')),
    ).toMatchObject({
      status: 'resolved',
      targetPath: 'apps/web/src/utils/format.ts',
      method: 'tsconfig_baseurl',
    });
  });

  it('resolves workspace packages and marks npm/node packages as external', () => {
    const corePkg = parseWorkspacePackage(
      JSON.stringify({
        name: '@codetour/core',
        exports: {
          '.': './src/index.ts',
          './graph': { import: './src/graph/index.ts' },
        },
      }),
      'packages/core/package.json',
    );
    const uiPkg = parseWorkspacePackage(
      JSON.stringify({
        name: 'ui-kit',
        main: './src/main.tsx',
      }),
      'packages/ui-kit/package.json',
    );

    if (!corePkg || !uiPkg) {
      throw new Error('Expected workspace package fixtures to parse');
    }

    const resolver = new ImportResolver({
      repoFiles: [
        'packages/core/src/index.ts',
        'packages/core/src/graph/index.ts',
        'packages/ui-kit/src/main.tsx',
        'apps/web/src/page.tsx',
      ],
      workspacePackages: [corePkg, uiPkg],
    });

    expect(
      resolver.resolve('apps/web/src/page.tsx', 'tsx', makeImport('@codetour/core')),
    ).toMatchObject({
      status: 'resolved',
      targetPath: 'packages/core/src/index.ts',
      method: 'workspace_package',
    });

    expect(
      resolver.resolve('apps/web/src/page.tsx', 'tsx', makeImport('@codetour/core/graph')),
    ).toMatchObject({
      status: 'resolved',
      targetPath: 'packages/core/src/graph/index.ts',
      method: 'workspace_package',
    });

    expect(resolver.resolve('apps/web/src/page.tsx', 'tsx', makeImport('ui-kit'))).toMatchObject({
      status: 'resolved',
      targetPath: 'packages/ui-kit/src/main.tsx',
      method: 'workspace_package',
    });

    expect(
      resolver.resolve('apps/web/src/page.tsx', 'tsx', makeImport('@codetour/core/nonexistent')),
    ).toMatchObject({
      status: 'unresolved',
      reason: 'workspace_package_target_not_found',
    });

    // External packages
    expect(resolver.resolve('apps/web/src/page.tsx', 'tsx', makeImport('express'))).toEqual({
      status: 'external',
      specifier: 'express',
      packageName: 'express',
    });

    expect(resolver.resolve('apps/web/src/page.tsx', 'tsx', makeImport('@zod/core/v4'))).toEqual({
      status: 'external',
      specifier: '@zod/core/v4',
      packageName: '@zod/core',
    });

    expect(
      resolver.resolve('apps/web/src/page.tsx', 'tsx', makeImport('node:fs/promises')),
    ).toEqual({
      status: 'external',
      specifier: 'node:fs/promises',
      packageName: 'node:fs/promises',
    });

    expect(extractExternalPackageName('lodash/fp')).toBe('lodash');
  });

  it('resolves Python relative and absolute imports and marks stdlib/pip as external', () => {
    const resolver = new ImportResolver({
      repoFiles: [
        'pkg/__init__.py',
        'pkg/models.py',
        'pkg/runner.py',
        'pkg/sub/__init__.py',
        'pkg/sub/helper.py',
        'src/app/main.py',
      ],
    });

    // Relative sibling: from .models import User
    expect(
      resolver.resolve(
        'pkg/runner.py',
        'python',
        makeImport('.models', { kind: 'python', relativeLevel: 1 }),
      ),
    ).toMatchObject({
      status: 'resolved',
      targetPath: 'pkg/models.py',
      method: 'python_relative',
    });

    // Relative `from . import models`
    expect(
      resolver.resolve(
        'pkg/runner.py',
        'python',
        makeImport('.', { kind: 'python', relativeLevel: 1, importedNames: ['models'] }),
      ),
    ).toMatchObject({
      status: 'resolved',
      targetPath: 'pkg/models.py',
      method: 'python_relative',
    });

    // Parent relative: from ..models import User
    expect(
      resolver.resolve(
        'pkg/sub/helper.py',
        'python',
        makeImport('..models', { kind: 'python', relativeLevel: 2 }),
      ),
    ).toMatchObject({
      status: 'resolved',
      targetPath: 'pkg/models.py',
      method: 'python_relative',
    });

    // Escaping root
    expect(
      resolver.resolve(
        'pkg/runner.py',
        'python',
        makeImport('...other', { kind: 'python', relativeLevel: 3 }),
      ),
    ).toMatchObject({
      status: 'unresolved',
      reason: 'python_relative_escapes_repo_root',
    });

    // Absolute within repo root or src/ root
    expect(
      resolver.resolve('pkg/runner.py', 'python', makeImport('pkg.sub', { kind: 'python' })),
    ).toMatchObject({
      status: 'resolved',
      targetPath: 'pkg/sub/__init__.py',
      method: 'python_absolute',
    });

    expect(
      resolver.resolve('pkg/runner.py', 'python', makeImport('app.main', { kind: 'python' })),
    ).toMatchObject({
      status: 'resolved',
      targetPath: 'src/app/main.py',
      method: 'python_absolute',
    });

    // External stdlib / PyPI
    expect(
      resolver.resolve(
        'pkg/runner.py',
        'python',
        makeImport('fastapi.responses', { kind: 'python' }),
      ),
    ).toEqual({
      status: 'external',
      specifier: 'fastapi.responses',
      packageName: 'fastapi',
    });
  });

  it('picks documented priority and logs on ambiguous resolution', () => {
    const logs: AmbiguousResolutionLog[] = [];
    const resolver = new ImportResolver({
      repoFiles: ['src/index.ts', 'src/foo.ts', 'src/foo.js', 'src/foo/index.ts'],
      onAmbiguous: (log) => logs.push(log),
    });

    const result = resolver.resolve('src/index.ts', 'ts', makeImport('./foo'));
    expect(result).toEqual({
      status: 'resolved',
      specifier: './foo',
      targetPath: 'src/foo.ts',
      method: 'relative_extension',
      confidence: 1.0,
      ambiguous: true,
      candidates: ['src/foo.ts', 'src/foo.js', 'src/foo/index.ts'],
    });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toEqual({
      fromFile: 'src/index.ts',
      specifier: './foo',
      chosenPath: 'src/foo.ts',
      candidates: ['src/foo.ts', 'src/foo.js', 'src/foo/index.ts'],
      method: 'relative_extension',
    });
  });

  it('marks dynamic/unresolved parser imports as unresolved without guessing', () => {
    const resolver = new ImportResolver({ repoFiles: ['src/index.ts', 'src/a.ts'] });
    expect(
      resolver.resolve(
        'src/index.ts',
        'ts',
        makeImport('dynamicName', { kind: 'dynamic', unresolved: true }),
      ),
    ).toEqual({
      status: 'unresolved',
      specifier: 'dynamicName',
      reason: 'dynamic_or_empty_specifier',
    });
  });
});
