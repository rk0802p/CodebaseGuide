import type { SummaryBudgetGuard } from './symbol-summarizer.js';

export interface JobBudgetConfig {
  maxCalls: number;
  maxTokens: number;
}

export interface JobBudgetSnapshot {
  callsUsed: number;
  tokensUsed: number;
  maxCalls: number;
  maxTokens: number;
  exhausted: boolean;
}

/**
 * Per-job LLM call and token budget guard. When either limit is reached,
 * `canSpend()` returns `false` so callers can degrade gracefully to template summaries.
 */
export class JobBudgetGuard implements SummaryBudgetGuard {
  public readonly maxCalls: number;
  public readonly maxTokens: number;
  private callsUsed = 0;
  private tokensUsed = 0;

  public constructor(config: JobBudgetConfig) {
    this.maxCalls = Math.max(0, config.maxCalls);
    this.maxTokens = Math.max(0, config.maxTokens);
  }

  public canSpend(estimatedTokens = 0): boolean {
    if (this.callsUsed >= this.maxCalls) {
      return false;
    }
    if (this.tokensUsed + Math.max(0, estimatedTokens) > this.maxTokens) {
      return false;
    }
    return true;
  }

  public recordUsage(tokensUsed: number): void {
    this.callsUsed += 1;
    this.tokensUsed += Math.max(0, tokensUsed);
  }

  public snapshot(): JobBudgetSnapshot {
    return {
      callsUsed: this.callsUsed,
      tokensUsed: this.tokensUsed,
      maxCalls: this.maxCalls,
      maxTokens: this.maxTokens,
      exhausted: this.callsUsed >= this.maxCalls || this.tokensUsed >= this.maxTokens,
    };
  }
}
