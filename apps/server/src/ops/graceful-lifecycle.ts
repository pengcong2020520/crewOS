export interface ShutdownResources {
  stopAccepting(): Promise<void> | void;
  flushStorage(drained: boolean): Promise<void> | void;
  releaseLeases(): Promise<void> | void;
}
export interface ShutdownResult { drained: boolean; pending: number }

export class GracefulLifecycle {
  private accepting = true;
  private active = new Set<Promise<unknown>>();
  private shuttingDown?: Promise<ShutdownResult>;

  constructor(private readonly resources: ShutdownResources, private readonly timeoutMs = 25_000) {}

  get isAccepting(): boolean { return this.accepting; }
  get activeCount(): number { return this.active.size; }

  track<T>(promise: Promise<T>): Promise<T> {
    this.active.add(promise);
    void promise.then(() => this.active.delete(promise), () => this.active.delete(promise));
    return promise;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (!this.accepting) throw new Error('SERVER_SHUTTING_DOWN');
    return this.track(task());
  }

  shutdown(): Promise<ShutdownResult> {
    if (this.shuttingDown) return this.shuttingDown;
    this.accepting = false;
    this.shuttingDown = this.doShutdown();
    return this.shuttingDown;
  }

  private async doShutdown(): Promise<ShutdownResult> {
    await this.resources.stopAccepting();
    const deadline = Date.now() + this.timeoutMs;
    const drained = await this.drainUntil(deadline);
    try { await this.resources.releaseLeases(); }
    finally { await this.resources.flushStorage(drained); }
    return { drained, pending: this.active.size };
  }

  async whenIdle(): Promise<void> { await this.drainUntil(Number.POSITIVE_INFINITY); }

  private async drainUntil(deadline: number): Promise<boolean> {
    while (this.active.size) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      let timer: NodeJS.Timeout | undefined;
      const completed = await Promise.race([
        Promise.allSettled([...this.active]).then(() => true),
        new Promise<false>((resolve) => { if (Number.isFinite(remaining)) timer = setTimeout(() => resolve(false), remaining); }),
      ]);
      if (timer) clearTimeout(timer);
      if (!completed) return false;
    }
    return true;
  }

  registerSignals(onResult: (result: ShutdownResult) => void): () => void {
    const handler = () => { void this.shutdown().then(onResult, (error) => {
      console.error('CrewOS shutdown failed:', error);
      process.exitCode = 1;
    }); };
    process.on('SIGINT', handler);
    process.on('SIGTERM', handler);
    return () => { process.off('SIGINT', handler); process.off('SIGTERM', handler); };
  }
}
