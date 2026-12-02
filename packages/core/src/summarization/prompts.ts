import { loadPrompt } from '../llm/prompts.js';
import type { SummaryTargetType } from './schemas.js';

export const REPO_DATA_START_DELIMITER = '<<<REPO_DATA_START>>>';
export const REPO_DATA_END_DELIMITER = '<<<REPO_DATA_END>>>';

const PROMPT_NAME_BY_TARGET: Record<SummaryTargetType, string> = {
  symbol: 'summary-symbol',
  file: 'summary-file',
  module: 'summary-module',
  system: 'summary-system',
};

export interface RenderedSummaryPrompt {
  targetType: SummaryTargetType;
  promptName: string;
  promptVersion: string;
  rendered: string;
}

/**
 * Neutralizes any attempt inside untrusted repository text to close or spoof
 * the `<<<REPO_DATA_START>>>` / `<<<REPO_DATA_END>>>` delimiters.
 */
export function sanitizeRepoTextForPrompt(value: string): string {
  return value
    .replaceAll(REPO_DATA_START_DELIMITER, '[REPO_DATA_START]')
    .replaceAll(REPO_DATA_END_DELIMITER, '[REPO_DATA_END]');
}

/**
 * Loads and renders a versioned summarization prompt with sanitized repository variables
 * enclosed in delimited data blocks.
 */
export async function renderSummaryPrompt(
  targetType: SummaryTargetType,
  variables: Record<string, string>,
  promptsDir?: string,
): Promise<RenderedSummaryPrompt> {
  const promptName = PROMPT_NAME_BY_TARGET[targetType];
  const template = await loadPrompt(promptName, promptsDir);

  const sanitizedVars: Record<string, string> = {};
  for (const [key, val] of Object.entries(variables)) {
    sanitizedVars[key] = sanitizeRepoTextForPrompt(val);
  }

  return {
    targetType,
    promptName,
    promptVersion: template.promptVersion,
    rendered: template.render(sanitizedVars),
  };
}
