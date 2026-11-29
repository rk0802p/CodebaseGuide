import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError } from '../errors.js';

const DEFAULT_PROMPTS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../prompts',
);

/**
 * Thrown when a prompt file cannot be loaded, lacks a `version` header,
 * or is missing required `{{variable}}` substitutions.
 */
export class PromptError extends AppError {}

export interface PromptTemplate {
  readonly name: string;
  readonly promptVersion: string;
  readonly body: string;
  render(variables: Record<string, string>): string;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/;
const PLACEHOLDER_RE = /\{\{([a-zA-Z0-9_]+)\}\}/g;

/**
 * Parses raw markdown prompt text with a `version` frontmatter header.
 *
 * @param name - Logical prompt name.
 * @param rawContent - Raw `.md` file contents.
 * @returns Parsed `PromptTemplate` with `promptVersion` and `render()`.
 * @throws {PromptError} When the `version` header is missing.
 */
export function parsePromptTemplate(name: string, rawContent: string): PromptTemplate {
  const match = rawContent.match(FRONTMATTER_RE);
  if (!match?.[1] || match[2] === undefined) {
    throw new PromptError(
      'PROMPT_INVALID_HEADER',
      `Prompt "${name}" must begin with a YAML frontmatter block containing "version"`,
    );
  }

  const versionMatch = match[1].match(/^version:\s*([^\s#]+)\s*$/m);
  const promptVersion = versionMatch?.[1]?.trim();
  if (!promptVersion) {
    throw new PromptError(
      'PROMPT_MISSING_VERSION',
      `Prompt "${name}" frontmatter is missing a "version" field`,
    );
  }

  const body = match[2];
  const requiredVars = new Set<string>();
  for (const m of body.matchAll(PLACEHOLDER_RE)) {
    if (m[1]) {
      requiredVars.add(m[1]);
    }
  }

  return {
    name,
    promptVersion,
    body,
    render(variables: Record<string, string>): string {
      for (const key of requiredVars) {
        if (variables[key] === undefined) {
          throw new PromptError(
            'PROMPT_MISSING_VARIABLE',
            `Prompt "${name}" (${promptVersion}) is missing required variable "{{${key}}}"`,
          );
        }
      }

      return body.replace(PLACEHOLDER_RE, (_full, key: string) => variables[key] ?? '');
    },
  };
}

/**
 * Loads a versioned prompt template from `packages/core/prompts/<name>.md`.
 *
 * @param name - Prompt file basename (without `.md`).
 * @param promptsDir - Optional override directory for tests.
 * @returns Loaded `PromptTemplate`.
 * @throws {PromptError} If the file does not exist or has an invalid header.
 */
export async function loadPrompt(
  name: string,
  promptsDir = DEFAULT_PROMPTS_DIR,
): Promise<PromptTemplate> {
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
    throw new PromptError('PROMPT_INVALID_NAME', `Invalid prompt name: "${name}"`);
  }
  const filePath = path.join(promptsDir, `${name}.md`);
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    throw new PromptError('PROMPT_NOT_FOUND', `Prompt "${name}" not found at ${filePath}`, {
      cause: err,
    });
  }
  return parsePromptTemplate(name, raw);
}
