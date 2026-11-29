import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { CrewDb } from '../store/db.js';

const LEASE_MS = 15_000;
const HEARTBEAT_MS = 3_000;
const WAIT_MS = 125;

// The process-local WorkflowRunner.inFlight map cannot serialize two service
// processes sharing SQLite during a restart. Keep the remote Docx replay and
// subsequent model publication under the same short, renewable project lease.
export class ProjectExecutionLease {
  private readonly owner = randomUUID();
  constructor(private readonly db: CrewDb, private readonly projectId: string) {}

  async run<T>(controller: AbortController, work: () => Promise<T>): Promise<T> {
    await this.acquire(controller.signal);
    const heartbeat = setInterval(() => {
      try {
        const renewed = this.db.raw.prepare(`UPDATE project_execution_leases SET expires_at_ms=?
          WHERE project_id=? AND owner_token=?`).run(Date.now() + LEASE_MS, this.projectId, this.owner).changes;
        if (renewed !== 1) controller.abort(new Error('PROJECT_LEASE_LOST'));
      } catch {
        controller.abort(new Error('PROJECT_LEASE_LOST'));
      }
    }, HEARTBEAT_MS);
    heartbeat.unref();
    try { return await work(); }
    finally {
      clearInterval(heartbeat);
      this.db.raw.prepare('DELETE FROM project_execution_leases WHERE project_id=? AND owner_token=?')
        .run(this.projectId, this.owner);
    }
  }

  private async acquire(signal: AbortSignal): Promise<void> {
    while (true) {
      signal.throwIfAborted();
      if (!this.db.getProject(this.projectId)) throw new Error('PROJECT_NOT_FOUND');
      const now = Date.now();
      const claimed = this.db.raw.prepare(`INSERT INTO project_execution_leases (project_id,owner_token,expires_at_ms)
        VALUES (?,?,?) ON CONFLICT(project_id) DO UPDATE SET
          owner_token=excluded.owner_token,expires_at_ms=excluded.expires_at_ms
        WHERE project_execution_leases.expires_at_ms<=?`)
        .run(this.projectId, this.owner, now + LEASE_MS, now).changes;
      if (claimed === 1) {
        if (signal.aborted) {
          this.db.raw.prepare('DELETE FROM project_execution_leases WHERE project_id=? AND owner_token=?')
            .run(this.projectId, this.owner);
          signal.throwIfAborted();
        }
        return;
      }
      if (this.db.getProject(this.projectId)?.status === 'stopped') throw new Error('PROJECT_STOPPED');
      await sleep(WAIT_MS, undefined, { signal });
    }
  }
}
