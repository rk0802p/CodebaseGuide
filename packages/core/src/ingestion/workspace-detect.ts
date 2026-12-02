import { posix } from 'node:path';
import { z } from 'zod';
import type { WalkedFile } from './file-walker.js';

/**
 * Ecosystem of a detected package root.
 */
export type PackageEcosystem = 'node' | 'python' | 'unknown';

/**
 * Detected workspace or package root inside a repository.
 */
export interface PackageRoot {
  /** Package name from manifest, or directory basename fallback. */
  name: string;
  /** Forward-slash relative directory path (`'.'` for repository root). */
  rootPath: string;
  /** Package ecosystem. */
  ecosystem: PackageEcosystem;
}

/**
 * Workspace/monorepo detection summary for a repository.
 */
export interface WorkspaceDetectionResult {
  /** `true` when multiple workspace/package roots or monorepo tooling are detected. */
  isMonorepo: boolean;
  /** Detected workspace orchestrators/configs. */
  orchestrators: Array<'pnpm' | 'npm-yarn' | 'turborepo' | 'nx' | 'python'>;
  /** Ordered, deduplicated list of package roots. */
  packages: PackageRoot[];
}

const PackageJsonSchema = z.object({
  name: z.string().min(1).optional(),
  workspaces: z
    .union([
      z.array(z.string()),
      z.object({
        packages: z.array(z.string()).optional(),
      }),
    ])
    .optional(),
});

function parsePnpmWorkspaceGlobs(yamlText: string): string[] {
  const globs: string[] = [];
  const lines = yamlText.split(/\r?\n/);
  let inPackages = false;

  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trimEnd();
    if (line.trim().length === 0) {
      continue;
    }
    if (/^packages\s*:/.test(line.trim())) {
      inPackages = true;
      continue;
    }
    if (inPackages) {
      if (!/^\s*-\s+/.test(rawLine)) {
        if (!rawLine.startsWith(' ') && !rawLine.startsWith('\t')) {
          inPackages = false;
        }
        continue;
      }
      const item = line
        .trim()
        .replace(/^-\s+/, '')
        .trim()
        .replace(/^['"]|['"]$/g, '')
        .replace(/\/+$/, '');
      if (item.length > 0) {
        globs.push(item);
      }
    }
  }

  return globs;
}

function globToRegex(glob: string): RegExp {
  const normalized = glob.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  const escaped = normalized
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE_STAR::')
    .replace(/\*/g, '[^/]+')
    .replace(/::DOUBLE_STAR::/g, '.+');
  return new RegExp(`^${escaped}$`);
}

function matchesWorkspaceGlobs(dirPath: string, globs: readonly string[]): boolean {
  let included = false;
  for (const glob of globs) {
    if (glob.startsWith('!')) {
      const negPattern = globToRegex(glob.slice(1));
      if (negPattern.test(dirPath)) {
        return false;
      }
    } else {
      const posPattern = globToRegex(glob);
      if (posPattern.test(dirPath)) {
        included = true;
      }
    }
  }
  return included;
}

function parsePyprojectName(tomlText: string): string | undefined {
  const projectSection = tomlText.match(/\[project\][\s\S]*?(?=\n\[|$)/);
  if (projectSection) {
    const match = projectSection[0].match(/^\s*name\s*=\s*["']([^"']+)["']/m);
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  const poetrySection = tomlText.match(/\[tool\.poetry\][\s\S]*?(?=\n\[|$)/);
  if (poetrySection) {
    const match = poetrySection[0].match(/^\s*name\s*=\s*["']([^"']+)["']/m);
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  return undefined;
}

function parseSetupPyName(pyText: string): string | undefined {
  const match = pyText.match(/\bname\s*=\s*["']([^"']+)["']/);
  return match?.[1]?.trim();
}

function safeParsePackageJson(content: string): z.infer<typeof PackageJsonSchema> | undefined {
  try {
    const raw: unknown = JSON.parse(content);
    const parsed = PackageJsonSchema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Detects monorepo workspaces (pnpm, npm/yarn, Nx, Turborepo) and Python package roots
 * from the set of kept repository files.
 *
 * @param files - Kept repository files from `walkRepoFiles`.
 * @returns Workspace orchestrators and sorted package roots (at least one root).
 */
export function detectWorkspaces(files: readonly WalkedFile[]): WorkspaceDetectionResult {
  const byPath = new Map<string, WalkedFile>();
  for (const file of files) {
    byPath.set(file.relativePath, file);
  }

  const orchestrators: WorkspaceDetectionResult['orchestrators'] = [];
  const workspaceGlobs: string[] = [];

  const pnpmWorkspace = byPath.get('pnpm-workspace.yaml');
  if (pnpmWorkspace) {
    orchestrators.push('pnpm');
    workspaceGlobs.push(...parsePnpmWorkspaceGlobs(pnpmWorkspace.content));
  }

  const rootPkgFile = byPath.get('package.json');
  const rootPkg = rootPkgFile ? safeParsePackageJson(rootPkgFile.content) : undefined;
  if (rootPkg?.workspaces) {
    orchestrators.push('npm-yarn');
    if (Array.isArray(rootPkg.workspaces)) {
      workspaceGlobs.push(...rootPkg.workspaces);
    } else if (rootPkg.workspaces.packages) {
      workspaceGlobs.push(...rootPkg.workspaces.packages);
    }
  }

  if (byPath.has('turbo.json')) {
    orchestrators.push('turborepo');
  }
  if (byPath.has('nx.json')) {
    orchestrators.push('nx');
  }

  const packagesByRoot = new Map<string, PackageRoot>();

  // Match JS/TS workspace packages
  if (workspaceGlobs.length > 0) {
    for (const file of files) {
      if (
        posix.basename(file.relativePath) !== 'package.json' ||
        file.relativePath === 'package.json'
      ) {
        continue;
      }
      const dirPath = posix.dirname(file.relativePath);
      if (matchesWorkspaceGlobs(dirPath, workspaceGlobs)) {
        const pkg = safeParsePackageJson(file.content);
        const name = pkg?.name ?? posix.basename(dirPath);
        packagesByRoot.set(dirPath, {
          name,
          rootPath: dirPath,
          ecosystem: 'node',
        });
      }
    }
  }

  // Detect Python package roots
  let foundPythonRoot = false;
  for (const file of files) {
    const base = posix.basename(file.relativePath);
    if (base !== 'pyproject.toml' && base !== 'setup.py') {
      continue;
    }
    foundPythonRoot = true;
    const dirPath = posix.dirname(file.relativePath);
    if (packagesByRoot.has(dirPath)) {
      continue;
    }
    const parsedName =
      base === 'pyproject.toml' ? parsePyprojectName(file.content) : parseSetupPyName(file.content);
    const fallbackName = dirPath === '.' ? 'root' : posix.basename(dirPath);
    packagesByRoot.set(dirPath, {
      name: parsedName ?? fallbackName,
      rootPath: dirPath,
      ecosystem: 'python',
    });
  }
  if (foundPythonRoot) {
    orchestrators.push('python');
  }

  // Fallback for non-monorepo repositories
  if (packagesByRoot.size === 0) {
    if (rootPkg) {
      packagesByRoot.set('.', {
        name: rootPkg.name ?? 'root',
        rootPath: '.',
        ecosystem: 'node',
      });
    } else {
      packagesByRoot.set('.', {
        name: 'root',
        rootPath: '.',
        ecosystem: 'unknown',
      });
    }
  }

  const packages = [...packagesByRoot.values()].sort((a, b) =>
    a.rootPath < b.rootPath ? -1 : a.rootPath > b.rootPath ? 1 : 0,
  );

  const isMonorepo =
    packages.length > 1 ||
    orchestrators.includes('pnpm') ||
    orchestrators.includes('npm-yarn') ||
    orchestrators.includes('turborepo') ||
    orchestrators.includes('nx');

  return {
    isMonorepo,
    orchestrators,
    packages,
  };
}
