import { posix } from 'node:path';

/**
 * Supported MVP language classifications (`other` for non-MVP or unrecognized files).
 */
export type DetectedLanguage = 'typescript' | 'tsx' | 'javascript' | 'jsx' | 'python' | 'other';

const EXTENSION_MAP: Record<string, DetectedLanguage> = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'jsx',
  '.py': 'python',
  '.pyw': 'python',
};

const TEST_DIR_SEGMENTS = new Set(['__tests__', 'test', 'tests', 'spec']);
const JS_TS_TEST_FILE_PATTERN = /\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/;
const PY_TEST_FILE_PATTERN = /^(?:test_.+|.+_test|conftest)\.py$/;

function detectFromShebang(content: string): DetectedLanguage | undefined {
  if (!content.startsWith('#!')) {
    return undefined;
  }
  const newlineIndex = content.indexOf('\n');
  const firstLine = (newlineIndex === -1 ? content : content.slice(0, newlineIndex)).toLowerCase();

  if (/\bpython(?:\d+(?:\.\d+)*)?\b/.test(firstLine)) {
    return 'python';
  }
  if (/\b(?:ts-node|tsx)\b/.test(firstLine)) {
    return 'typescript';
  }
  if (/\b(?:node|nodejs|bun|deno)\b/.test(firstLine)) {
    return 'javascript';
  }
  return undefined;
}

/**
 * Detects the programming language of a repository file from its path extension
 * and, when unrecognized, its `#!` shebang line.
 *
 * @param relativePath - Forward-slash relative path of the file.
 * @param content - Optional file text used for shebang inspection.
 * @returns One of the MVP language identifiers or `'other'`.
 */
export function detectLanguage(relativePath: string, content = ''): DetectedLanguage {
  const normalized = relativePath.replaceAll('\\', '/').toLowerCase();
  const ext = posix.extname(normalized);

  const byExt = EXTENSION_MAP[ext];
  if (byExt !== undefined) {
    return byExt;
  }

  if (content.length > 0) {
    const byShebang = detectFromShebang(content);
    if (byShebang !== undefined) {
      return byShebang;
    }
  }

  return 'other';
}

/**
 * Flags whether a repository file is a test file based on directory and filename conventions.
 *
 * @param relativePath - Forward-slash relative path of the file.
 * @returns `true` if the path matches standard JS/TS or Python test conventions.
 */
export function isTestFile(relativePath: string): boolean {
  const normalized = relativePath.replaceAll('\\', '/').toLowerCase();
  const segments = normalized.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) {
    return false;
  }

  const fileName = segments[segments.length - 1] ?? '';
  const dirSegments = segments.slice(0, -1);

  for (const dir of dirSegments) {
    if (TEST_DIR_SEGMENTS.has(dir)) {
      return true;
    }
  }

  return JS_TS_TEST_FILE_PATTERN.test(fileName) || PY_TEST_FILE_PATTERN.test(fileName);
}
