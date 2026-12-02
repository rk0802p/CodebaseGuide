import { describe, expect, it } from 'vitest';
import { InvalidRepoUrlError, MAX_REPO_URL_LENGTH, parseRepoUrl } from './repo-url.js';

describe('parseRepoUrl', () => {
  describe('accepted URLs', () => {
    const validCases: Array<{
      name: string;
      input: string;
      expected: { owner: string; repo: string; ref?: string; canonicalUrl: string };
    }> = [
      {
        name: 'standard https URL',
        input: 'https://github.com/vercel/next.js',
        expected: {
          owner: 'vercel',
          repo: 'next.js',
          canonicalUrl: 'https://github.com/vercel/next.js',
        },
      },
      {
        name: 'with .git suffix',
        input: 'https://github.com/facebook/react.git',
        expected: {
          owner: 'facebook',
          repo: 'react',
          canonicalUrl: 'https://github.com/facebook/react',
        },
      },
      {
        name: 'with trailing slash',
        input: 'https://github.com/expressjs/express/',
        expected: {
          owner: 'expressjs',
          repo: 'express',
          canonicalUrl: 'https://github.com/expressjs/express',
        },
      },
      {
        name: 'with .git and trailing slash',
        input: 'https://github.com/fastify/fastify.git/',
        expected: {
          owner: 'fastify',
          repo: 'fastify',
          canonicalUrl: 'https://github.com/fastify/fastify',
        },
      },
      {
        name: 'uppercase host and scheme normalized',
        input: 'HTTPS://GITHUB.COM/Owner-1/Repo_Name',
        expected: {
          owner: 'Owner-1',
          repo: 'Repo_Name',
          canonicalUrl: 'https://github.com/Owner-1/Repo_Name',
        },
      },
      {
        name: 'with /tree/branch',
        input: 'https://github.com/org/repo/tree/main',
        expected: {
          owner: 'org',
          repo: 'repo',
          ref: 'main',
          canonicalUrl: 'https://github.com/org/repo',
        },
      },
      {
        name: 'with nested /tree/feature/auth and trailing slash',
        input: 'https://github.com/org/repo/tree/feature/auth-v2/',
        expected: {
          owner: 'org',
          repo: 'repo',
          ref: 'feature/auth-v2',
          canonicalUrl: 'https://github.com/org/repo',
        },
      },
      {
        name: 'repo named .github',
        input: 'https://github.com/my-org/.github',
        expected: {
          owner: 'my-org',
          repo: '.github',
          canonicalUrl: 'https://github.com/my-org/.github',
        },
      },
      {
        name: 'leading and trailing whitespace trimmed',
        input: '  https://github.com/octocat/Hello-World  ',
        expected: {
          owner: 'octocat',
          repo: 'Hello-World',
          canonicalUrl: 'https://github.com/octocat/Hello-World',
        },
      },
    ];

    it.each(validCases)('accepts $name', ({ input, expected }) => {
      const parsed = parseRepoUrl(input);
      expect(parsed).toEqual(expected);
    });
  });

  describe('rejected URLs', () => {
    const invalidCases: Array<{ name: string; input: string }> = [
      { name: 'empty string', input: '' },
      { name: 'whitespace only', input: '   ' },
      { name: 'missing scheme', input: 'github.com/owner/repo' },
      { name: 'http scheme', input: 'http://github.com/owner/repo' },
      { name: 'file scheme', input: 'file:///etc/passwd' },
      { name: 'ssh scheme', input: 'ssh://git@github.com/owner/repo.git' },
      { name: 'scp-like git syntax', input: 'git@github.com:owner/repo.git' },
      { name: 'other host (gitlab)', input: 'https://gitlab.com/owner/repo' },
      {
        name: 'subdomain spoof (github.com.evil.com)',
        input: 'https://github.com.evil.com/owner/repo',
      },
      { name: 'subdomain prefix (evil.github.com)', input: 'https://evil.github.com/owner/repo' },
      { name: 'IPv4 address', input: 'https://127.0.0.1/owner/repo' },
      { name: 'IPv6 address', input: 'https://[::1]/owner/repo' },
      { name: 'localhost', input: 'https://localhost/owner/repo' },
      { name: '@ trick (github.com@evil.com)', input: 'https://github.com@evil.com/owner/repo' },
      { name: 'embedded user credentials', input: 'https://user:pass@github.com/owner/repo' },
      { name: 'empty user @ trick', input: 'https://@github.com/owner/repo' },
      { name: 'explicit non-standard port', input: 'https://github.com:8443/owner/repo' },
      { name: 'explicit default port 443', input: 'https://github.com:443/owner/repo' },
      { name: 'unicode lookalike Cyrillic i in host', input: 'https://g\u0456thub.com/owner/repo' },
      { name: 'unicode lookalike in owner', input: 'https://github.com/\u043ewner/repo' },
      { name: 'path traversal in repo', input: 'https://github.com/owner/../etc' },
      { name: 'path traversal in tree ref', input: 'https://github.com/owner/repo/tree/../../etc' },
      { name: 'percent-encoded traversal', input: 'https://github.com/owner/repo%2f..%2fetc' },
      { name: 'double slash in path', input: 'https://github.com/owner//repo' },
      { name: 'backslash in path', input: 'https://github.com/owner\\repo' },
      { name: 'query string', input: 'https://github.com/owner/repo?tab=readme' },
      { name: 'fragment', input: 'https://github.com/owner/repo#readme' },
      { name: 'missing repo segment', input: 'https://github.com/owner' },
      { name: 'non-tree subpath (/issues)', input: 'https://github.com/owner/repo/issues' },
      { name: 'empty /tree/ ref', input: 'https://github.com/owner/repo/tree/' },
      { name: '.git combined with /tree/', input: 'https://github.com/owner/repo.git/tree/main' },
      { name: 'repo named only .git', input: 'https://github.com/owner/.git' },
      { name: 'owner with leading hyphen', input: 'https://github.com/-owner/repo' },
      { name: 'owner with consecutive hyphens', input: 'https://github.com/own--er/repo' },
      { name: 'internal whitespace', input: 'https://github.com/owner/my repo' },
      {
        name: 'exceeds max URL length',
        input: `https://github.com/owner/${'a'.repeat(MAX_REPO_URL_LENGTH)}`,
      },
    ];

    it.each(invalidCases)('rejects $name', ({ input }) => {
      try {
        parseRepoUrl(input);
        expect.fail(`Expected parseRepoUrl(${JSON.stringify(input)}) to throw InvalidRepoUrlError`);
      } catch (err) {
        expect(err).toBeInstanceOf(InvalidRepoUrlError);
        expect((err as InvalidRepoUrlError).code).toBe('INVALID_REPO_URL');
      }
    });
  });
});
