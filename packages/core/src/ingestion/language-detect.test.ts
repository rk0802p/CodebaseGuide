import { describe, expect, it } from 'vitest';
import { detectLanguage, isTestFile } from './language-detect.js';

describe('detectLanguage', () => {
  it('maps MVP extensions accurately and falls back to other', () => {
    expect(detectLanguage('src/index.ts')).toBe('typescript');
    expect(detectLanguage('src/mod.mts')).toBe('typescript');
    expect(detectLanguage('src/App.tsx')).toBe('tsx');
    expect(detectLanguage('lib/util.js')).toBe('javascript');
    expect(detectLanguage('lib/util.cjs')).toBe('javascript');
    expect(detectLanguage('components/Card.jsx')).toBe('jsx');
    expect(detectLanguage('app/main.py')).toBe('python');
    expect(detectLanguage('README.md')).toBe('other');
    expect(detectLanguage('go.mod')).toBe('other');
    expect(detectLanguage('src/main.rs')).toBe('other');
  });

  it('detects language from shebang on extensionless scripts', () => {
    expect(detectLanguage('bin/run', '#!/usr/bin/env python3\nprint("hi")\n')).toBe('python');
    expect(detectLanguage('bin/cli', '#!/usr/bin/env node\nconsole.log(1)\n')).toBe('javascript');
    expect(detectLanguage('bin/dev', '#!/usr/bin/env tsx\nconsole.log(1)\n')).toBe('typescript');
    expect(detectLanguage('bin/sh-script', '#!/bin/sh\necho hi\n')).toBe('other');
  });
});

describe('isTestFile', () => {
  it('flags JS/TS and Python test files by filename and directory conventions', () => {
    expect(isTestFile('src/auth.test.ts')).toBe(true);
    expect(isTestFile('src/auth.spec.tsx')).toBe(true);
    expect(isTestFile('src/util.test.mjs')).toBe(true);
    expect(isTestFile('packages/core/src/__tests__/helper.ts')).toBe(true);
    expect(isTestFile('tests/integration/api.py')).toBe(true);
    expect(isTestFile('app/test_login.py')).toBe(true);
    expect(isTestFile('app/login_test.py')).toBe(true);
    expect(isTestFile('app/conftest.py')).toBe(true);
  });

  it('does not flag regular source files as tests', () => {
    expect(isTestFile('src/index.ts')).toBe(false);
    expect(isTestFile('src/testing-utils.ts')).toBe(false);
    expect(isTestFile('app/latest.py')).toBe(false);
    expect(isTestFile('README.md')).toBe(false);
  });
});
