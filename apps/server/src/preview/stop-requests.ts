import { randomUUID } from 'node:crypto';
import type { CrewDb } from '../store/db.js';
import type { DockerPreviewManager } from './docker-manager.js';

interface StopActor { actorUnionId: string; chatId: string }
interface StopCommand { action: 'preview_stop'; projectId: string; leaseId: string; requestId: string }
export interface PreviewStopRequest {
  request_id: string; project_id: string; lease_id: string; actor_union_id: string; chat_id: string;
  payload_sha256: string; state: 'pending' | 'releasing' | 'released' | 'rejected'; attempts: number;
  claim_token: string | null; claim_until: string | null; next_attempt_at: string; error_code: string | null;
}

/** Only the authenticated action service writes intents; the gateway owns resource release. */
export class PreviewStopRequests {
  constructor(readonly db: CrewDb) {
    db.raw.exec(`CREATE TABLE IF NOT EXISTS preview_stop_requests (
      request_id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(id),
      lease_id TEXT NOT NULL UNIQUE REFERENCES preview_leases(lease_id),actor_union_id TEXT NOT NULL,chat_id TEXT NOT NULL,
      payload_sha256 TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0,
      claim_token TEXT,claim_until TEXT,next_attempt_at TEXT NOT NULL,error_code TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);`);
  }
  get(requestId: string): PreviewStopRequest | undefined {
    return this.db.raw.prepare('SELECT * FROM preview_stop_requests WHERE request_id=?').get(requestId) as unknown as PreviewStopRequest | undefined;
  }
  record(actor: StopActor, command: StopCommand, payloadHash: string): PreviewStopRequest {
    const project = this.db.getProject(command.projectId);
    if (!project || project.feishu_chat_id !== actor.chatId || project.owner_union_id !== actor.actorUnionId) {
      throw new Error('PREVIEW_STOP_FORBIDDEN');
    }
    const lease = this.db.raw.prepare('SELECT project_id,state FROM preview_leases WHERE lease_id=?').get(command.leaseId) as
      { project_id: string; state: string } | undefined;
    if (!lease || lease.project_id !== project.id) throw new Error('PREVIEW_STOP_LEASE_MISMATCH');
    const previous = this.db.raw.prepare('SELECT * FROM preview_stop_requests WHERE lease_id=?').get(command.leaseId) as unknown as PreviewStopRequest | undefined;
    if (previous) {
      if (previous.actor_union_id !== actor.actorUnionId || previous.chat_id !== actor.chatId || previous.state === 'rejected') {
        throw new Error('PREVIEW_STOP_FORBIDDEN');
      }
      return previous;
    }
    if (!['booting', 'healthy'].includes(lease.state)) throw new Error('PREVIEW_STOP_NOT_ACTIVE');
    const at = new Date().toISOString();
    this.db.raw.prepare(`INSERT INTO preview_stop_requests
      (request_id,project_id,lease_id,actor_union_id,chat_id,payload_sha256,next_attempt_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(command.requestId, project.id, command.leaseId, actor.actorUnionId,
      actor.chatId, payloadHash, at, at, at);
    this.db.emitEvent(project.id, 'preview_stop_requested', { requestId: command.requestId, leaseId: command.leaseId }, `preview-stop:${command.requestId}`);
    return this.get(command.requestId)!;
  }
}

export class PreviewStopWorker {
  readonly requests: PreviewStopRequests;
  constructor(readonly db: CrewDb, private readonly manager: Pick<DockerPreviewManager, 'verifyEnvironment' | 'release'>,
    private readonly options: { now?: () => number; claimMs?: number } = {}) {
    this.requests = new PreviewStopRequests(db);
    if (options.claimMs !== undefined && (!Number.isSafeInteger(options.claimMs) || options.claimMs < 1000 || options.claimMs > 300_000)) {
      throw new Error('PREVIEW_STOP_CLAIM_INVALID');
    }
  }
  private now(): number { return (this.options.now ?? Date.now)(); }
  private authorized(row: PreviewStopRequest): boolean {
    const project = this.db.getProject(row.project_id);
    const lease = this.db.raw.prepare('SELECT project_id FROM preview_leases WHERE lease_id=?').get(row.lease_id) as { project_id: string } | undefined;
    const receipt = this.db.raw.prepare('SELECT actor_union_id,chat_id,payload_sha256,state,command_json,result_json FROM business_action_receipts WHERE request_id=?')
      .get(row.request_id) as { actor_union_id: string; chat_id: string; payload_sha256: string; state: string; command_json: string | null; result_json: string } | undefined;
    if (!project || project.owner_union_id !== row.actor_union_id || project.feishu_chat_id !== row.chat_id || lease?.project_id !== project.id
      || !receipt || receipt.actor_union_id !== row.actor_union_id || receipt.chat_id !== row.chat_id
      || receipt.payload_sha256 !== row.payload_sha256 || receipt.state !== 'complete') return false;
    try {
      const command = JSON.parse(receipt.command_json ?? '') as StopCommand;
      return command.action === 'preview_stop' && command.requestId === row.request_id && command.projectId === row.project_id
        && command.leaseId === row.lease_id && (JSON.parse(receipt.result_json) as { ok?: unknown }).ok === true;
    } catch { return false; }
  }
  async tick(): Promise<number> {
    const now = new Date(this.now()).toISOString();
    const candidates = this.db.raw.prepare(`SELECT * FROM preview_stop_requests
      WHERE (state='pending' AND next_attempt_at<=?) OR (state='releasing' AND claim_until<=?)
      ORDER BY created_at,request_id LIMIT 100`).all(now, now) as unknown as PreviewStopRequest[];
    let completed = 0;
    for (const candidate of candidates) {
      const claim = randomUUID();
      const claimed = this.db.raw.prepare(`UPDATE preview_stop_requests SET state='releasing',claim_token=?,claim_until=?,
        attempts=attempts+1,updated_at=? WHERE request_id=? AND
        ((state='pending' AND next_attempt_at<=?) OR (state='releasing' AND claim_until<=?))`)
        .run(claim, new Date(this.now() + (this.options.claimMs ?? 300_000)).toISOString(), now, candidate.request_id, now, now);
      if (!claimed.changes) continue;
      const row = this.requests.get(candidate.request_id)!;
      let forbidden = false;
      try {
        if (!this.authorized(row)) { forbidden = true; throw new Error('PREVIEW_STOP_AUTHORITY_CHANGED'); }
        const lease = this.db.raw.prepare('SELECT state FROM preview_leases WHERE lease_id=?').get(row.lease_id) as { state: string };
        if (lease.state !== 'released') {
          await this.manager.verifyEnvironment();
          await this.manager.release(row.lease_id, 'owner_request');
        }
        const released = this.db.raw.prepare("SELECT 1 FROM preview_leases WHERE lease_id=? AND state='released'").get(row.lease_id);
        if (!released) throw new Error('PREVIEW_STOP_RELEASE_UNCONFIRMED');
        this.db.transaction(() => {
          const settled = this.db.raw.prepare(`UPDATE preview_stop_requests SET state='released',claim_token=NULL,claim_until=NULL,
            error_code=NULL,updated_at=? WHERE request_id=? AND claim_token=?`).run(new Date(this.now()).toISOString(), row.request_id, claim);
          if (!settled.changes) return;
          this.db.emitEvent(row.project_id, 'preview_stop_completed', { requestId: row.request_id, leaseId: row.lease_id }, `preview-stop-completed:${row.request_id}`);
          completed++;
        });
      } catch (error) {
        const rawCode = error instanceof Error ? error.message.split(':', 1)[0]! : '';
        const code = /^[A-Z][A-Z0-9_]{1,80}$/.test(rawCode) ? rawCode : 'PREVIEW_STOP_RELEASE_FAILED';
        this.db.transaction(() => {
          const settled = this.db.raw.prepare(`UPDATE preview_stop_requests SET state=?,claim_token=NULL,claim_until=NULL,
            next_attempt_at=?,error_code=?,updated_at=? WHERE request_id=? AND claim_token=?`)
            .run(forbidden ? 'rejected' : 'pending', new Date(this.now() + Math.min(60_000, 1000 * 2 ** Math.min(row.attempts, 6))).toISOString(),
              code, new Date(this.now()).toISOString(), row.request_id, claim);
          if (settled.changes) this.db.emitEvent(row.project_id, 'preview_stop_failed', { requestId: row.request_id, leaseId: row.lease_id, code }, `preview-stop-failed:${row.request_id}`);
        });
      }
    }
    return completed;
  }
}
