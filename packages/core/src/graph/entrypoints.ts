import { posix as path } from 'node:path';
import type { InsertEdgeInput } from '../db/repositories.js';
import type { SupportedParseLanguage } from '../parsing/types.js';
import type { SymbolNodeInput } from './call-resolver.js';

export type EntrypointType =
  | 'next_page'
  | 'next_route'
  | 'http_route'
  | 'package_bin'
  | 'package_main'
  | 'python_main'
  | 'python_console_script'
  | 'cli_command';

export interface EntrypointRecord {
  id: string;
  type: EntrypointType;
  label: string;
  fileId: string;
  filePath: string;
  symbolId?: string;
  line?: number;
}

export interface EntrypointFileInput {
  fileId: string;
  path: string;
  language: SupportedParseLanguage | 'other';
  source: string;
  isTest: boolean;
  symbols: SymbolNodeInput[];
}

export interface DetectEntrypointsResult {
  entrypoints: EntrypointRecord[];
  edges: InsertEdgeInput[];
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

function nextRoutePathFromAppSegments(segments: string[]): string {
  const clean = segments.filter((s) => !s.startsWith('(') && !s.startsWith('@'));
  return clean.length === 0 ? '/' : `/${clean.join('/')}`;
}

function detectNextJsEntrypoints(file: EntrypointFileInput): EntrypointRecord[] {
  const norm = normalizePath(file.path);
  const results: EntrypointRecord[] = [];

  // App Router: (src/)?app/**/page.{tsx,jsx,ts,js} or route.{ts,js}
  const appMatch = norm.match(/^(?:.*\/)?app\/(?:(.+)\/)?(page|route)\.(tsx|jsx|ts|js)$/);
  if (appMatch) {
    const sub = appMatch[1] ? appMatch[1].split('/') : [];
    const kind = appMatch[2];
    const route = nextRoutePathFromAppSegments(sub);
    if (kind === 'page') {
      const sym = file.symbols.find((s) => s.exported);
      results.push({
        id: `ep:next_page:${route}:${norm}`,
        type: 'next_page',
        label: `PAGE ${route}`,
        fileId: file.fileId,
        filePath: norm,
        ...(sym ? { symbolId: sym.symbolId } : {}),
      });
    } else if (kind === 'route') {
      const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
      const matchedHandlers = file.symbols.filter(
        (s) => s.exported && methods.includes(s.name.toUpperCase()),
      );
      if (matchedHandlers.length > 0) {
        for (const h of matchedHandlers) {
          const method = h.name.toUpperCase();
          results.push({
            id: `ep:next_route:${method}:${route}:${norm}`,
            type: 'next_route',
            label: `${method} ${route}`,
            fileId: file.fileId,
            filePath: norm,
            symbolId: h.symbolId,
          });
        }
      } else {
        results.push({
          id: `ep:next_route:HANDLER:${route}:${norm}`,
          type: 'next_route',
          label: `ROUTE ${route}`,
          fileId: file.fileId,
          filePath: norm,
        });
      }
    }
    return results;
  }

  // Pages Router: (src/)?pages/**/*.{tsx,jsx,ts,js}
  const pagesMatch = norm.match(/^(?:.*\/)?pages\/(.+)\.(tsx|jsx|ts|js)$/);
  if (pagesMatch?.[1]) {
    const rel = pagesMatch[1];
    const base = path.basename(rel);
    if (base.startsWith('_')) {
      return results;
    }
    const cleanRel = rel.replace(/\/index$/, '').replace(/^index$/, '');
    const route = cleanRel === '' ? '/' : `/${cleanRel}`;
    const isApi = rel === 'api' || rel.startsWith('api/');
    const type: EntrypointType = isApi ? 'next_route' : 'next_page';
    const label = isApi ? `API ${route}` : `PAGE ${route}`;
    results.push({
      id: `ep:${type}:${route}:${norm}`,
      type,
      label,
      fileId: file.fileId,
      filePath: norm,
    });
  }

  return results;
}

function detectExpressLikeRoutes(file: EntrypointFileInput): EntrypointRecord[] {
  const norm = normalizePath(file.path);
  const results: EntrypointRecord[] = [];
  const lines = file.source.split(/\r?\n/);

  // Match app.get('/path', handler) / router.post('/path', ...) / fastify.get('/path', ...)
  const routeRegex =
    /\b(?:app|router|server|fastify)\.(get|post|put|patch|delete|options|head|all)\(\s*['"`]([^'"`]+)['"`](?:\s*,\s*([A-Za-z_$][A-Za-z0-9_$]*))?/g;

  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i] ?? '';
    for (const match of lineText.matchAll(routeRegex)) {
      const method = (match[1] ?? 'GET').toUpperCase();
      const routePath = match[2] ?? '/';
      const handlerName = match[3];
      const sym = handlerName ? file.symbols.find((s) => s.name === handlerName) : undefined;
      results.push({
        id: `ep:http_route:${method}:${routePath}:${norm}:${i + 1}`,
        type: 'http_route',
        label: `${method} ${routePath}`,
        fileId: file.fileId,
        filePath: norm,
        line: i + 1,
        ...(sym ? { symbolId: sym.symbolId } : {}),
      });
    }
  }

  return results;
}

function detectFastApiFlaskRoutes(file: EntrypointFileInput): EntrypointRecord[] {
  const norm = normalizePath(file.path);
  const results: EntrypointRecord[] = [];
  const lines = file.source.split(/\r?\n/);

  const fastapiDec =
    /^\s*@(?:app|router|bp|blueprint)\.(get|post|put|patch|delete|options|head)\(\s*['"]([^'"]+)['"]/;
  const flaskRouteDec =
    /^\s*@(?:app|bp|blueprint)\.route\(\s*['"]([^'"]+)['"](?:.*methods\s*=\s*\[([^\]]+)\])?/;

  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i] ?? '';
    const fastMatch = lineText.match(fastapiDec);
    if (fastMatch) {
      const method = (fastMatch[1] ?? 'GET').toUpperCase();
      const routePath = fastMatch[2] ?? '/';
      const nextFn = findNextPythonDef(lines, i + 1, file.symbols);
      results.push({
        id: `ep:http_route:${method}:${routePath}:${norm}:${i + 1}`,
        type: 'http_route',
        label: `${method} ${routePath}`,
        fileId: file.fileId,
        filePath: norm,
        line: i + 1,
        ...(nextFn ? { symbolId: nextFn.symbolId } : {}),
      });
      continue;
    }

    const flaskMatch = lineText.match(flaskRouteDec);
    if (flaskMatch) {
      const routePath = flaskMatch[1] ?? '/';
      const rawMethods = flaskMatch[2];
      const methods = rawMethods
        ? rawMethods
            .split(',')
            .map((m) => m.replace(/['"\s]/g, '').toUpperCase())
            .filter(Boolean)
        : ['GET'];
      const nextFn = findNextPythonDef(lines, i + 1, file.symbols);
      for (const method of methods) {
        results.push({
          id: `ep:http_route:${method}:${routePath}:${norm}:${i + 1}`,
          type: 'http_route',
          label: `${method} ${routePath}`,
          fileId: file.fileId,
          filePath: norm,
          line: i + 1,
          ...(nextFn ? { symbolId: nextFn.symbolId } : {}),
        });
      }
    }
  }

  return results;
}

function findNextPythonDef(
  lines: string[],
  startIdx: number,
  symbols: SymbolNodeInput[],
): SymbolNodeInput | undefined {
  for (let j = startIdx; j < Math.min(lines.length, startIdx + 6); j++) {
    const defMatch = (lines[j] ?? '').match(/^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
    if (defMatch?.[1]) {
      return symbols.find((s) => s.name === defMatch[1]);
    }
  }
  return undefined;
}

function detectPythonMainAndCli(file: EntrypointFileInput): EntrypointRecord[] {
  const norm = normalizePath(file.path);
  const results: EntrypointRecord[] = [];
  const lines = file.source.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i] ?? '';
    if (/^\s*if\s+__name__\s*==\s*['"]__main__['"]\s*:/.test(lineText)) {
      results.push({
        id: `ep:python_main:${norm}:${i + 1}`,
        type: 'python_main',
        label: '__main__',
        fileId: file.fileId,
        filePath: norm,
        line: i + 1,
      });
    } else if (/^\s*@click\.command\b/.test(lineText)) {
      const nextFn = findNextPythonDef(lines, i + 1, file.symbols);
      results.push({
        id: `ep:cli_command:click:${norm}:${i + 1}`,
        type: 'cli_command',
        label: `CLI ${nextFn?.name ?? path.basename(norm)}`,
        fileId: file.fileId,
        filePath: norm,
        line: i + 1,
        ...(nextFn ? { symbolId: nextFn.symbolId } : {}),
      });
    } else if (/\bargparse\.ArgumentParser\s*\(/.test(lineText)) {
      results.push({
        id: `ep:cli_command:argparse:${norm}:${i + 1}`,
        type: 'cli_command',
        label: `CLI ${path.basename(norm)}`,
        fileId: file.fileId,
        filePath: norm,
        line: i + 1,
      });
    }
  }

  return results;
}

function detectJsCliCommands(file: EntrypointFileInput): EntrypointRecord[] {
  const norm = normalizePath(file.path);
  const results: EntrypointRecord[] = [];
  const lines = file.source.split(/\r?\n/);
  const cmdRegex = /\.command\(\s*['"`]([^'"`\s]+)['"`]/g;

  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i] ?? '';
    for (const match of lineText.matchAll(cmdRegex)) {
      const cmdName = match[1];
      if (!cmdName) continue;
      results.push({
        id: `ep:cli_command:${cmdName}:${norm}:${i + 1}`,
        type: 'cli_command',
        label: `CLI ${cmdName}`,
        fileId: file.fileId,
        filePath: norm,
        line: i + 1,
      });
    }
  }
  return results;
}

function detectPackageJsonEntrypoints(
  pkgFile: EntrypointFileInput,
  fileByPath: Map<string, EntrypointFileInput>,
): EntrypointRecord[] {
  const norm = normalizePath(pkgFile.path);
  const pkgDir = path.dirname(norm) === '.' ? '' : path.dirname(norm);
  const results: EntrypointRecord[] = [];

  try {
    const parsed = JSON.parse(pkgFile.source) as {
      name?: unknown;
      main?: unknown;
      bin?: unknown;
    };
    const pkgName = typeof parsed.name === 'string' ? parsed.name : 'package';

    const resolveTarget = (rel: string): EntrypointFileInput | undefined => {
      const joined = normalizePath(path.join(pkgDir, rel));
      return fileByPath.get(joined);
    };

    if (typeof parsed.main === 'string' && parsed.main.trim().length > 0) {
      const target = resolveTarget(parsed.main.trim());
      if (target) {
        results.push({
          id: `ep:package_main:${pkgName}:${target.path}`,
          type: 'package_main',
          label: `MAIN ${pkgName}`,
          fileId: target.fileId,
          filePath: normalizePath(target.path),
        });
      }
    }

    if (typeof parsed.bin === 'string' && parsed.bin.trim().length > 0) {
      const target = resolveTarget(parsed.bin.trim());
      if (target) {
        results.push({
          id: `ep:package_bin:${pkgName}:${target.path}`,
          type: 'package_bin',
          label: `BIN ${pkgName}`,
          fileId: target.fileId,
          filePath: normalizePath(target.path),
        });
      }
    } else if (parsed.bin && typeof parsed.bin === 'object' && !Array.isArray(parsed.bin)) {
      for (const [binName, binTarget] of Object.entries(parsed.bin)) {
        if (typeof binTarget !== 'string') continue;
        const target = resolveTarget(binTarget.trim());
        if (target) {
          results.push({
            id: `ep:package_bin:${binName}:${target.path}`,
            type: 'package_bin',
            label: `BIN ${binName}`,
            fileId: target.fileId,
            filePath: normalizePath(target.path),
          });
        }
      }
    }
  } catch {
    // Ignore malformed package.json
  }

  return results;
}

export function detectEntrypoints(
  repoId: string,
  files: EntrypointFileInput[],
): DetectEntrypointsResult {
  const sortedFiles = [...files].sort((a, b) =>
    normalizePath(a.path).localeCompare(normalizePath(b.path)),
  );
  const fileByPath = new Map<string, EntrypointFileInput>();
  for (const f of sortedFiles) {
    fileByPath.set(normalizePath(f.path), f);
  }

  const entrypoints: EntrypointRecord[] = [];
  const seenIds = new Set<string>();

  const pushUnique = (ep: EntrypointRecord): void => {
    if (seenIds.has(ep.id)) return;
    seenIds.add(ep.id);
    entrypoints.push(ep);
  };

  for (const file of sortedFiles) {
    if (file.isTest) {
      continue;
    }
    const norm = normalizePath(file.path);

    if (path.basename(norm) === 'package.json') {
      for (const ep of detectPackageJsonEntrypoints(file, fileByPath)) {
        pushUnique(ep);
      }
      continue;
    }

    if (file.language === 'python') {
      for (const ep of detectFastApiFlaskRoutes(file)) {
        pushUnique(ep);
      }
      for (const ep of detectPythonMainAndCli(file)) {
        pushUnique(ep);
      }
    } else if (
      file.language === 'ts' ||
      file.language === 'tsx' ||
      file.language === 'js' ||
      file.language === 'jsx'
    ) {
      for (const ep of detectNextJsEntrypoints(file)) {
        pushUnique(ep);
      }
      for (const ep of detectExpressLikeRoutes(file)) {
        pushUnique(ep);
      }
      for (const ep of detectJsCliCommands(file)) {
        pushUnique(ep);
      }
    }
  }

  const edges: InsertEdgeInput[] = entrypoints.map((ep) => ({
    repoId,
    srcType: 'entrypoint',
    srcId: ep.id,
    dstType: ep.symbolId ? 'symbol' : 'file',
    dstId: ep.symbolId ?? ep.fileId,
    kind: 'routes_to',
    confidence: ep.type === 'cli_command' ? 0.9 : 1.0,
    meta: {
      type: ep.type,
      label: ep.label,
      filePath: ep.filePath,
      ...(ep.line !== undefined ? { line: ep.line } : {}),
    },
  }));

  return { entrypoints, edges };
}
