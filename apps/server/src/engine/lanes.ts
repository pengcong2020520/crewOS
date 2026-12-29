export type LaneName = 'control' | 'standard' | 'heavy';
const capacities: Record<LaneName, number> = { control: 20, standard: 10, heavy: 3 };
interface Waiter { resolve(): void; reject(error: unknown): void; signal?: AbortSignal; onAbort?: () => void }

export class Lanes {
  private active: Record<LaneName, number> = { control: 0, standard: 0, heavy: 0 };
  private waiting: Record<LaneName, Waiter[]> = { control: [], standard: [], heavy: [] };
  private readonly listeners = new Set<() => void>();
  private readonly executing = new Set<string>();
  isExecuting(projectId: string): boolean { return this.executing.has(projectId); }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  private changed(): void {
    for (const listener of this.listeners) {
      try { listener(); } catch (error) { console.error('CrewOS lane listener failed:', error); }
    }
  }
  snapshot(): Record<LaneName, { active: number; waiting: number; capacity: number }> {
    return Object.fromEntries((Object.keys(capacities) as LaneName[]).map((name) => [name, {
      active: this.active[name], waiting: this.waiting[name].length, capacity: capacities[name],
    }])) as Record<LaneName, { active: number; waiting: number; capacity: number }>;
  }
  async runInLane<T>(name: LaneName, task: () => Promise<T>, signal?: AbortSignal, projectId?: string): Promise<T> {
    signal?.throwIfAborted();
    if (this.active[name] >= capacities[name] || this.waiting[name].length) {
      await new Promise<void>((resolve, reject) => {
        const waiter: Waiter = { resolve, reject, signal };
        waiter.onAbort = () => {
          const index = this.waiting[name].indexOf(waiter);
          if (index >= 0) { this.waiting[name].splice(index, 1); this.changed(); }
          reject(signal?.reason ?? new Error('PROJECT_STOPPED'));
        };
        this.waiting[name].push(waiter);
        this.changed();
        signal?.addEventListener('abort', waiter.onAbort, { once: true });
        if (signal?.aborted) waiter.onAbort();
      });
    } else this.active[name]++;
    if (projectId) this.executing.add(projectId);
    this.changed();
    try { signal?.throwIfAborted(); return await task(); }
    finally {
      if (projectId) this.executing.delete(projectId);
      const next = this.waiting[name].shift();
      if (next) {
        if (next.signal && next.onAbort) next.signal.removeEventListener('abort', next.onAbort);
        this.changed();
        next.resolve(); // Transfer the occupied slot directly to the next waiter.
      }
      else { this.active[name]--; this.changed(); }
    }
  }
}
