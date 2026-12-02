import { posix as path } from 'node:path';
import type { ParsedImport, SupportedParseLanguage } from '../parsing/types.js';

export type ImportResolutionMethod =
  | 'relative_exact'
  | 'relative_ts_esm_remap'
  | 'relative_extension'
  | 'relative_index'
  | 'tsconfig_path'
  | 'tsconfig_baseurl'
  | 'workspace_package'
  | 'python_relative'
  | 'python_absolute';

export interface AmbiguousResolutionLog {
  fromFile: string;
  specifier: string;
  chosenPath: string;
  candidates: string[];
  method: ImportResolutionMethod;
}

export type ImportResolutionResult =
  | {
      status: 'resolved';
      specifier: string;
      targetPath: string;
      method: ImportResolutionMethod;
      confidence: number;
      ambiguous: boolean;
      candidates?: string[];
    }
  | {
      status: 'external';
      specifier: string;
      packageName: string;
    }
  | {
      status: 'unresolved';
      specifier: string;
      reason: string;
    };

export interface TsConfigSpec {
  dir: string;
  baseUrl?: string;
  paths?: Record<string, string[]>;
}

export interface WorkspacePackageSpec {
  name: string;
  dir: string;
  main?: string;
  exports?: Record<string, string>;
}

export interface ImportResolverOptions {
  repoFiles: Iterable<string>;
  tsconfigs?: TsConfigSpec[];
  workspacePackages?: WorkspacePackageSpec[];
  pythonRoots?: string[];
  onAmbiguous?: (log: AmbiguousResolutionLog) => void;
}

const TS_JS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];

const TS_ESM_REMAP: Record<string, string[]> = {
  '.js': ['.ts', '.tsx', '.js'],
  '.jsx': ['.tsx', '.ts', '.jsx'],
  '.mjs': ['.mts', '.mjs'],
  '.cjs': ['.cts', '.cjs'],
};

function normalizePosix(p: string): string {
  const cleaned = p.replace(/\\/g, '/').replace(/^\.\//, '');
  if (cleaned === '' || cleaned === '.') {
    return '';
  }
  return path.normalize(cleaned).replace(/^\.\//, '');
}

function stripJsonComments(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) {
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  // Remove trailing commas before } or ]
  return out.replace(/,\s*([}\]])/g, '$1');
}

export function parseTsConfig(rawContent: string, tsconfigPath: string): TsConfigSpec | null {
  try {
    const parsed = JSON.parse(stripJsonComments(rawContent)) as {
      compilerOptions?: {
        baseUrl?: unknown;
        paths?: unknown;
      };
    };
    const dir = normalizePosix(path.dirname(normalizePosix(tsconfigPath)));
    const spec: TsConfigSpec = { dir: dir === '.' ? '' : dir };
    const opts = parsed.compilerOptions;
    if (opts && typeof opts.baseUrl === 'string' && opts.baseUrl.length > 0) {
      spec.baseUrl = opts.baseUrl;
    }
    if (opts?.paths && typeof opts.paths === 'object' && !Array.isArray(opts.paths)) {
      const pathsMap: Record<string, string[]> = {};
      for (const [key, val] of Object.entries(opts.paths)) {
        if (Array.isArray(val)) {
          const targets = val.filter((v): v is string => typeof v === 'string');
          if (targets.length > 0) {
            pathsMap[key] = targets;
          }
        }
      }
      if (Object.keys(pathsMap).length > 0) {
        spec.paths = pathsMap;
      }
    }
    return spec;
  } catch {
    return null;
  }
}

export function parseWorkspacePackage(
  rawContent: string,
  packageJsonPath: string,
): WorkspacePackageSpec | null {
  try {
    const parsed = JSON.parse(rawContent) as {
      name?: unknown;
      main?: unknown;
      module?: unknown;
      exports?: unknown;
    };
    if (typeof parsed.name !== 'string' || parsed.name.trim().length === 0) {
      return null;
    }
    const dir = normalizePosix(path.dirname(normalizePosix(packageJsonPath)));
    const spec: WorkspacePackageSpec = {
      name: parsed.name.trim(),
      dir: dir === '.' ? '' : dir,
    };
    if (typeof parsed.module === 'string' && parsed.module.length > 0) {
      spec.main = parsed.module;
    } else if (typeof parsed.main === 'string' && parsed.main.length > 0) {
      spec.main = parsed.main;
    }
    if (parsed.exports && typeof parsed.exports === 'object' && !Array.isArray(parsed.exports)) {
      const exportsMap: Record<string, string> = {};
      for (const [key, val] of Object.entries(parsed.exports)) {
        if (typeof val === 'string') {
          exportsMap[key] = val;
        } else if (val && typeof val === 'object' && !Array.isArray(val)) {
          const record = val as Record<string, unknown>;
          const preferred = record.import ?? record.default ?? record.require ?? record.types;
          if (typeof preferred === 'string') {
            exportsMap[key] = preferred;
          }
        }
      }
      if (Object.keys(exportsMap).length > 0) {
        spec.exports = exportsMap;
      }
    }
    return spec;
  } catch {
    return null;
  }
}

export function extractExternalPackageName(specifier: string): string {
  if (specifier.startsWith('node:')) {
    return specifier;
  }
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  const first = specifier.split('/')[0];
  return first ?? specifier;
}

export class ImportResolver {
  private readonly fileSet: Set<string>;
  private readonly tsconfigs: TsConfigSpec[];
  private readonly workspacePackages: WorkspacePackageSpec[];
  private readonly pythonRoots: string[];
  private readonly onAmbiguous: ((log: AmbiguousResolutionLog) => void) | undefined;

  constructor(options: ImportResolverOptions) {
    this.fileSet = new Set<string>();
    for (const f of options.repoFiles) {
      this.fileSet.add(normalizePosix(f));
    }
    // Sort tsconfigs by dir length descending so most specific tsconfig matches first
    this.tsconfigs = [...(options.tsconfigs ?? [])].sort(
      (a, b) => normalizePosix(b.dir).length - normalizePosix(a.dir).length,
    );
    // Sort workspace packages by name length descending so longest prefix matches first
    this.workspacePackages = [...(options.workspacePackages ?? [])].sort(
      (a, b) => b.name.length - a.name.length,
    );
    this.pythonRoots = (options.pythonRoots ?? ['', 'src']).map((r) => normalizePosix(r));
    this.onAmbiguous = options.onAmbiguous;
  }

  resolve(
    fromFile: string,
    language: SupportedParseLanguage,
    imp: ParsedImport,
  ): ImportResolutionResult {
    const normalizedFrom = normalizePosix(fromFile);
    if (imp.unresolved || imp.specifier.trim().length === 0) {
      return {
        status: 'unresolved',
        specifier: imp.specifier,
        reason: 'dynamic_or_empty_specifier',
      };
    }

    if (language === 'python') {
      return this.resolvePython(normalizedFrom, imp);
    }
    return this.resolveTsJs(normalizedFrom, imp.specifier);
  }

  private pickCandidate(
    fromFile: string,
    specifier: string,
    orderedCandidates: Array<{ path: string; method: ImportResolutionMethod }>,
  ): ImportResolutionResult | null {
    const matches: Array<{ path: string; method: ImportResolutionMethod }> = [];
    const seen = new Set<string>();

    for (const candidate of orderedCandidates) {
      const norm = normalizePosix(candidate.path);
      if (seen.has(norm)) {
        continue;
      }
      seen.add(norm);
      if (this.fileSet.has(norm)) {
        matches.push({ path: norm, method: candidate.method });
      }
    }

    const first = matches[0];
    if (!first) {
      return null;
    }

    const ambiguous = matches.length > 1;
    const candidatePaths = matches.map((m) => m.path);
    if (ambiguous && this.onAmbiguous) {
      this.onAmbiguous({
        fromFile,
        specifier,
        chosenPath: first.path,
        candidates: candidatePaths,
        method: first.method,
      });
    }

    return {
      status: 'resolved',
      specifier,
      targetPath: first.path,
      method: first.method,
      confidence: 1.0,
      ambiguous,
      ...(ambiguous ? { candidates: candidatePaths } : {}),
    };
  }

  private buildTsJsCandidates(
    basePosixPath: string,
    exactMethod: ImportResolutionMethod,
    extMethod: ImportResolutionMethod,
    indexMethod: ImportResolutionMethod,
  ): Array<{ path: string; method: ImportResolutionMethod }> {
    const candidates: Array<{ path: string; method: ImportResolutionMethod }> = [];
    const ext = path.extname(basePosixPath);

    if (ext.length > 0) {
      candidates.push({ path: basePosixPath, method: exactMethod });
      const remaps = TS_ESM_REMAP[ext];
      if (remaps) {
        const stem = basePosixPath.slice(0, -ext.length);
        for (const altExt of remaps) {
          if (altExt !== ext) {
            candidates.push({ path: `${stem}${altExt}`, method: 'relative_ts_esm_remap' });
          }
        }
      }
      return candidates;
    }

    for (const tryExt of TS_JS_EXTENSIONS) {
      candidates.push({ path: `${basePosixPath}${tryExt}`, method: extMethod });
    }
    for (const tryExt of TS_JS_EXTENSIONS) {
      if (tryExt === '.json') {
        continue;
      }
      candidates.push({ path: path.join(basePosixPath, `index${tryExt}`), method: indexMethod });
    }
    return candidates;
  }

  private resolveTsJs(fromFile: string, specifier: string): ImportResolutionResult {
    // 1. Relative imports
    if (
      specifier.startsWith('./') ||
      specifier.startsWith('../') ||
      specifier === '.' ||
      specifier === '..'
    ) {
      const fromDir = path.dirname(fromFile);
      const joined = path.normalize(path.join(fromDir === '.' ? '' : fromDir, specifier));
      if (joined.startsWith('..')) {
        return {
          status: 'unresolved',
          specifier,
          reason: 'relative_escapes_repo_root',
        };
      }
      const candidates = this.buildTsJsCandidates(
        joined,
        'relative_exact',
        'relative_extension',
        'relative_index',
      );
      const picked = this.pickCandidate(fromFile, specifier, candidates);
      if (picked) {
        return picked;
      }
      return {
        status: 'unresolved',
        specifier,
        reason: 'relative_target_not_found',
      };
    }

    // 2. tsconfig paths & baseUrl
    const tsconfig = this.findNearestTsConfig(fromFile);
    if (tsconfig) {
      if (tsconfig.paths) {
        const pathMatch = this.resolveTsConfigPaths(fromFile, specifier, tsconfig);
        if (pathMatch) {
          return pathMatch;
        }
      }
      if (tsconfig.baseUrl) {
        const baseDir = normalizePosix(path.join(tsconfig.dir, tsconfig.baseUrl));
        const targetBase = normalizePosix(path.join(baseDir, specifier));
        const candidates = this.buildTsJsCandidates(
          targetBase,
          'tsconfig_baseurl',
          'tsconfig_baseurl',
          'tsconfig_baseurl',
        );
        const picked = this.pickCandidate(fromFile, specifier, candidates);
        if (picked) {
          return picked;
        }
      }
    }

    // 3. Workspace packages
    const wsPkg = this.workspacePackages.find(
      (pkg) => specifier === pkg.name || specifier.startsWith(`${pkg.name}/`),
    );
    if (wsPkg) {
      const subpath = specifier === wsPkg.name ? '' : specifier.slice(wsPkg.name.length + 1);
      const wsResult = this.resolveWorkspacePackage(fromFile, specifier, wsPkg, subpath);
      if (wsResult) {
        return wsResult;
      }
      return {
        status: 'unresolved',
        specifier,
        reason: 'workspace_package_target_not_found',
      };
    }

    // 4. External npm / node built-in package
    return {
      status: 'external',
      specifier,
      packageName: extractExternalPackageName(specifier),
    };
  }

  private findNearestTsConfig(fromFile: string): TsConfigSpec | undefined {
    return this.tsconfigs.find((tc) => {
      const dir = normalizePosix(tc.dir);
      return dir === '' || fromFile === dir || fromFile.startsWith(`${dir}/`);
    });
  }

  private resolveTsConfigPaths(
    fromFile: string,
    specifier: string,
    tsconfig: TsConfigSpec,
  ): ImportResolutionResult | null {
    const pathsMap = tsconfig.paths;
    if (!pathsMap) {
      return null;
    }

    // Sort patterns: exact match first (no *), then longest prefix before *
    const patterns = Object.keys(pathsMap).sort((a, b) => {
      const aStar = a.indexOf('*');
      const bStar = b.indexOf('*');
      if (aStar === -1 && bStar !== -1) return -1;
      if (aStar !== -1 && bStar === -1) return 1;
      if (aStar === -1 && bStar === -1) return b.length - a.length;
      return bStar - aStar;
    });

    const baseRoot = tsconfig.baseUrl
      ? normalizePosix(path.join(tsconfig.dir, tsconfig.baseUrl))
      : normalizePosix(tsconfig.dir);

    for (const pattern of patterns) {
      const starIdx = pattern.indexOf('*');
      let wildcardMatch: string | null = null;
      if (starIdx === -1) {
        if (specifier !== pattern) continue;
        wildcardMatch = '';
      } else {
        const prefix = pattern.slice(0, starIdx);
        const suffix = pattern.slice(starIdx + 1);
        if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
        if (specifier.length < prefix.length + suffix.length) continue;
        wildcardMatch = specifier.slice(prefix.length, specifier.length - suffix.length);
      }

      const targets = pathsMap[pattern] ?? [];
      const allCandidates: Array<{ path: string; method: ImportResolutionMethod }> = [];
      for (const targetPattern of targets) {
        const substituted =
          wildcardMatch !== null && targetPattern.includes('*')
            ? targetPattern.replace('*', wildcardMatch)
            : targetPattern;
        const resolvedBase = normalizePosix(path.join(baseRoot, substituted));
        allCandidates.push(
          ...this.buildTsJsCandidates(
            resolvedBase,
            'tsconfig_path',
            'tsconfig_path',
            'tsconfig_path',
          ),
        );
      }
      const picked = this.pickCandidate(fromFile, specifier, allCandidates);
      if (picked) {
        return picked;
      }
    }
    return null;
  }

  private resolveWorkspacePackage(
    fromFile: string,
    specifier: string,
    pkg: WorkspacePackageSpec,
    subpath: string,
  ): ImportResolutionResult | null {
    const candidates: Array<{ path: string; method: ImportResolutionMethod }> = [];

    if (subpath === '') {
      const exportTarget = pkg.exports?.['.'];
      if (exportTarget) {
        candidates.push(
          ...this.buildTsJsCandidates(
            normalizePosix(path.join(pkg.dir, exportTarget)),
            'workspace_package',
            'workspace_package',
            'workspace_package',
          ),
        );
      }
      if (pkg.main) {
        candidates.push(
          ...this.buildTsJsCandidates(
            normalizePosix(path.join(pkg.dir, pkg.main)),
            'workspace_package',
            'workspace_package',
            'workspace_package',
          ),
        );
      }
      for (const fallback of ['src/index', 'index']) {
        candidates.push(
          ...this.buildTsJsCandidates(
            normalizePosix(path.join(pkg.dir, fallback)),
            'workspace_package',
            'workspace_package',
            'workspace_package',
          ),
        );
      }
    } else {
      const exportTarget = pkg.exports?.[`./${subpath}`];
      if (exportTarget) {
        candidates.push(
          ...this.buildTsJsCandidates(
            normalizePosix(path.join(pkg.dir, exportTarget)),
            'workspace_package',
            'workspace_package',
            'workspace_package',
          ),
        );
      }
      candidates.push(
        ...this.buildTsJsCandidates(
          normalizePosix(path.join(pkg.dir, subpath)),
          'workspace_package',
          'workspace_package',
          'workspace_package',
        ),
      );
      candidates.push(
        ...this.buildTsJsCandidates(
          normalizePosix(path.join(pkg.dir, 'src', subpath)),
          'workspace_package',
          'workspace_package',
          'workspace_package',
        ),
      );
    }

    return this.pickCandidate(fromFile, specifier, candidates);
  }

  private resolvePython(fromFile: string, imp: ParsedImport): ImportResolutionResult {
    const specifier = imp.specifier.trim();
    const leadingDots = specifier.match(/^\.+/)?.[0].length ?? 0;
    const relativeLevel = imp.relativeLevel ?? leadingDots;

    if (relativeLevel > 0) {
      const rest = specifier.slice(leadingDots);
      let baseDir = path.dirname(fromFile);
      if (baseDir === '.') {
        baseDir = '';
      }
      for (let i = 1; i < relativeLevel; i++) {
        if (baseDir === '') {
          return {
            status: 'unresolved',
            specifier,
            reason: 'python_relative_escapes_repo_root',
          };
        }
        const parent = path.dirname(baseDir);
        baseDir = parent === '.' ? '' : parent;
      }

      const candidates: Array<{ path: string; method: ImportResolutionMethod }> = [];
      if (rest.length > 0) {
        const modRelPath = rest.replace(/\./g, '/');
        const fullBase = baseDir === '' ? modRelPath : path.join(baseDir, modRelPath);
        candidates.push(
          { path: `${fullBase}.py`, method: 'python_relative' },
          { path: path.join(fullBase, '__init__.py'), method: 'python_relative' },
        );
      } else {
        // e.g. `from . import models` -> check single submodule or package __init__.py
        for (const importedName of imp.importedNames) {
          const subBase = baseDir === '' ? importedName : path.join(baseDir, importedName);
          candidates.push(
            { path: `${subBase}.py`, method: 'python_relative' },
            { path: path.join(subBase, '__init__.py'), method: 'python_relative' },
          );
        }
        candidates.push({
          path: baseDir === '' ? '__init__.py' : path.join(baseDir, '__init__.py'),
          method: 'python_relative',
        });
      }

      const picked = this.pickCandidate(fromFile, specifier, candidates);
      if (picked) {
        return picked;
      }
      return {
        status: 'unresolved',
        specifier,
        reason: 'python_relative_target_not_found',
      };
    }

    // Absolute Python import: check against pythonRoots
    const modRelPath = specifier.replace(/\./g, '/');
    const candidates: Array<{ path: string; method: ImportResolutionMethod }> = [];
    for (const root of this.pythonRoots) {
      const base = root === '' ? modRelPath : path.join(root, modRelPath);
      candidates.push(
        { path: `${base}.py`, method: 'python_absolute' },
        { path: path.join(base, '__init__.py'), method: 'python_absolute' },
      );
    }

    const picked = this.pickCandidate(fromFile, specifier, candidates);
    if (picked) {
      return picked;
    }

    // Otherwise treat as external (stdlib or PyPI package)
    const topPkg = specifier.split('.')[0] ?? specifier;
    return {
      status: 'external',
      specifier,
      packageName: topPkg,
    };
  }
}
