import type { CrewDb } from '../store/db.js';
import { runDailyMaintenance, type MaintenanceResult } from '../store/maintenance.js';
import type { GracefulLifecycle } from './graceful-lifecycle.js';

// Maintenance takes a short exclusive window. Accepted messages and queued
// workflow work wait for it; maintenance never starts while either is active.
export class ServiceWorkGate {
  private workCount = 0;
  private maintenance?: Promise<unknown>;

  get activeWork(): number { return this.workCount; }

  async runWork<T>(task: () => Promise<T>): Promise<T> {
    while (this.maintenance) await this.maintenance.catch(() => {});
    this.workCount++;
    try { return await task(); }
    finally { this.workCount--; }
  }

  async runIfIdle<T>(task: () => Promise<T>): Promise<{ ran: false } | { ran: true; result: T }> {
    if (this.workCount || this.maintenance) return { ran: false };
    const running = task();
    this.maintenance = running;
    try { return { ran: true, result: await running }; }
    finally { this.maintenance = undefined; }
  }
}

export class DailyMaintenanceScheduler {
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private lastSuccessfulDay?: string;
  constructor(
    private readonly db: CrewDb,
    private readonly root: string,
    private readonly gate: ServiceWorkGate,
    private readonly lifecycle: GracefulLifecycle,
    private readonly maintain: (db: CrewDb, root: string, now: Date) => Promise<MaintenanceResult> =
      (db, root, now) => runDailyMaintenance(db, root, now, { scheduled: true }),
    private readonly now: () => Date = () => new Date(),
  ) {}

  start(intervalMs = 60 * 60_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick().catch((error) => console.error('CrewOS daily maintenance failed:', error)); }, intervalMs);
    this.timer.unref();
    void this.tick().catch((error) => console.error('CrewOS daily maintenance failed:', error));
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async tick(): Promise<boolean> {
    if (this.ticking || !this.lifecycle.isAccepting) return false;
    this.ticking = true;
    try {
      const now = this.now();
      const day = now.toISOString().slice(0, 10);
      if (this.lastSuccessfulDay === day) return false;
      const result = await this.gate.runIfIdle(() => this.lifecycle.run(() => this.maintain(this.db, this.root, now)));
      if (!result.ran || result.result.skipped === 'busy') return false;
      this.lastSuccessfulDay = day;
      return !result.result.skipped;
    } finally { this.ticking = false; }
  }
}
