export type RuntimeOutcome = 'not_started' | 'settled' | 'unknown';
export interface RuntimeUsageProof {
  source: 'gateway_usage' | 'gateway_broker_receipts' | 'broker_receipts';
  requestKey: string;
  receiptSha256: string;
  settled: true;
  usageComplete: true;
}
export interface RuntimeAttemptOutcome { attemptId?: string; outcome: RuntimeOutcome; usageProof?: RuntimeUsageProof }

export class RuntimeExecutionError extends Error {
  readonly attemptId?: string;
  readonly outcome?: RuntimeOutcome;
  readonly usageProof?: RuntimeUsageProof;
  constructor(message: string, readonly incurredCostUsd: number, readonly modelUsed: string,
    readonly inputTokens = 0, readonly outputTokens = 0, readonly cacheReadTokens = 0,
    attempt?: RuntimeAttemptOutcome) {
    super(message);
    this.name = 'RuntimeExecutionError';
    this.attemptId = attempt?.attemptId;
    this.outcome = attempt?.outcome;
    this.usageProof = attempt?.usageProof;
  }
}
