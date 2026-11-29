export class RuntimeExecutionError extends Error {
  constructor(message: string, readonly incurredCostUsd: number, readonly modelUsed: string,
    readonly inputTokens = 0, readonly outputTokens = 0, readonly cacheReadTokens = 0) {
    super(message);
    this.name = 'RuntimeExecutionError';
  }
}
