export type RuntimeOutcome = 'not_started' | 'settled' | 'unknown';
export interface RuntimeAttemptOutcome { attemptId?: string; outcome: RuntimeOutcome }

export class RuntimeExecutionError extends Error {
  readonly attemptId?: string;
  readonly outcome?: RuntimeOutcome;
  constructor(message: string, readonly incurredCostUsd: number, readonly modelUsed: string,
    readonly inputTokens = 0, readonly outputTokens = 0, readonly cacheReadTokens = 0,
    attempt?: RuntimeAttemptOutcome) {
    super(message);
    this.name = 'RuntimeExecutionError';
    this.attemptId = attempt?.attemptId;
    this.outcome = attempt?.outcome;
  }
}
