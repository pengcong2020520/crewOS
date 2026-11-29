export interface ShutdownResources {
  stopAccepting(): Promise<void> | void;
  flushStorage(): Promise<void> | void;
  releaseLeases(): Promise<void> | void;
}
export interface ShutdownResult { drained: boolean; pending: number }

export class GracefulLifecycle {
  private accepting = true;
  private active = new Set<Promise<unknown>>();
  private shuttingDown?: Promise<ShutdownResult>;

  constructor(private readonly resources: ShutdownResources, private readonly timeoutMs = 25_000) {}

  get isAccepting(): boolean { return this.accepting; }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (!this.accepting) throw new Error('SERVER_SHUTTING_DOWN');
    const promise = task();
    this.active.add(promise);
    try { return await promise; }
    finally { this.active.delete(promise); }
  }

  shutdown(): Promise<ShutdownResult> {
    if (this.shuttingDown) return this.shuttingDown;
    this.accepting = false;
    this.shuttingDown = this.doShutdown();
    return this.shuttingDown;
  }

  private async doShutdown(): Promise<ShutdownResult> {
    await this.resources.stopAccepting();
    let timer: NodeJS.Timeout | undefined;
    const drained = await Promise.race([
      Promise.allSettled([...this.active]).then(() => true),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), this.timeoutMs); }),
    ]);
    if (timer) clearTimeout(timer);
    try { await this.resources.releaseLeases(); }
    finally { await this.resources.flushStorage(); }
    return { drained, pending: this.active.size };
  }

  registerSignals(onResult: (result: ShutdownResult) => void): () => void {
    const handler = () => { void this.shutdown().then(onResult); };
    process.on('SIGINT', handler);
    process.on('SIGTERM', handler);
    return () => { process.off('SIGINT', handler); process.off('SIGTERM', handler); };
  }
}
