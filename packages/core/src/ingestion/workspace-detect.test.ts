import { describe, expect, it } from 'vitest';
import type { WalkedFile } from './file-walker.js';
import { detectWorkspaces } from './workspace-detect.js';

function makeFile(relativePath: string, content: string): WalkedFile {
  return {
    relativePath,
    absolutePath: `/repo/${relativePath}`,
    sizeBytes: content.length,
    lineCount: content.split('\n').length,
    contentHash: '0'.repeat(64),
    content,
  };
}

describe('detectWorkspaces', () => {
  it('detects pnpm + turborepo monorepo with multiple packages and resolves names', () => {
    const files: WalkedFile[] = [
      makeFile('pnpm-workspace.yaml', "packages:\n  - 'apps/*'\n  - 'packages/*'\n"),
      makeFile('turbo.json', '{}'),
      makeFile('package.json', JSON.stringify({ name: 'monorepo-root' })),
      makeFile('apps/web/package.json', JSON.stringify({ name: '@acme/web' })),
      makeFile('packages/core/package.json', JSON.stringify({ name: '@acme/core' })),
    ];

    const result = detectWorkspaces(files);
    expect(result.isMonorepo).toBe(true);
    expect(result.orchestrators).toEqual(['pnpm', 'turborepo']);
    expect(result.packages).toEqual([
      { name: '@acme/web', rootPath: 'apps/web', ecosystem: 'node' },
      { name: '@acme/core', rootPath: 'packages/core', ecosystem: 'node' },
    ]);
  });

  it('detects npm/yarn workspaces and Python package roots', () => {
    const files: WalkedFile[] = [
      makeFile('package.json', JSON.stringify({ name: 'polyglot', workspaces: ['services/*'] })),
      makeFile('services/api/package.json', JSON.stringify({ name: 'api-service' })),
      makeFile('ml/pyproject.toml', '[project]\nname = "ml-worker"\nversion = "0.1.0"\n'),
    ];

    const result = detectWorkspaces(files);
    expect(result.isMonorepo).toBe(true);
    expect(result.orchestrators).toEqual(['npm-yarn', 'python']);
    expect(result.packages).toEqual([
      { name: 'ml-worker', rootPath: 'ml', ecosystem: 'python' },
      { name: 'api-service', rootPath: 'services/api', ecosystem: 'node' },
    ]);
  });

  it('returns a single root for a non-monorepo repository', () => {
    const files: WalkedFile[] = [
      makeFile('package.json', JSON.stringify({ name: 'single-app' })),
      makeFile('src/index.ts', 'export const ok = true;\n'),
    ];

    const result = detectWorkspaces(files);
    expect(result.isMonorepo).toBe(false);
    expect(result.orchestrators).toEqual([]);
    expect(result.packages).toEqual([{ name: 'single-app', rootPath: '.', ecosystem: 'node' }]);
  });
});
