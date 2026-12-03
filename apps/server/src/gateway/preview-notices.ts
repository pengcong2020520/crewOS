import type { CrewDb, ProjectRow } from '../store/db.js';

/** Sends one thread reply; `idempotencyKey` must map to the same Feishu message UUID on every retry. */
export type PreviewNoticeSend = (project: ProjectRow, text: string, idempotencyKey: string) => Promise<void>;

export interface PreviewNoticeRelayOptions {
  /** How far back a restarted service looks for unsent notices; leases live at most two hours. */
  windowMs?: number;
  now?: () => number;
}

// The preview gateway runs under a separate account without Feishu credentials, so the business
// service relays its lease events into the project thread.
export class PreviewNoticeRelay {
  private cursor: number;
  private readonly now: () => number;

  constructor(readonly db: CrewDb, readonly allowedChats: ReadonlySet<string>, readonly send: PreviewNoticeSend,
    options: PreviewNoticeRelayOptions = {}) {
    this.now = options.now ?? Date.now;
    const since = new Date(this.now() - (options.windowMs ?? 2 * 60 * 60_000)).toISOString();
    const row = db.raw.prepare(`SELECT COALESCE(MIN(seq), (SELECT COALESCE(MAX(seq), 0) + 1 FROM project_events)) - 1 AS cursor
      FROM project_events WHERE created_at >= ?`).get(since) as { cursor: number };
    this.cursor = row.cursor;
  }

  private text(project: ProjectRow, kind: string, payload: { leaseId?: string; expiresAt?: string; code?: string }): string | undefined {
    const label = this.db.projectLabel(project);
    if (kind === 'preview_stop_failed') {
      return `${label}：预览访问已关闭，资源回收尚未完成（${payload.code ?? 'PREVIEW_STOP_RELEASE_FAILED'}）。请等待后续回帖或联系管理员核对；项目完成状态、费用与文档保留。`;
    }
    if (kind === 'preview_stop_completed') {
      const lease = this.db.raw.prepare("SELECT 1 FROM preview_leases WHERE lease_id=? AND project_id=? AND state='released'")
        .get(payload.leaseId ?? '', project.id);
      return lease ? `${label}：预览已停止，容器、源码卷与租约网络已回收。项目完成状态、费用和交付文档保留。` : undefined;
    }
    if (kind === 'preview_auto_launch_failed') {
      return `${label}：终审已通过，但隔离预览未能自动启动（${payload.code ?? 'PREVIEW_LAUNCH_FAILED'}）。交付文档不受影响，可由运维排查后手动启动。`;
    }
    const lease = this.db.raw.prepare(`SELECT state, expires_at FROM preview_leases l WHERE lease_id=? AND project_id=?
      AND NOT EXISTS (SELECT 1 FROM project_events e WHERE e.project_id=l.project_id AND e.kind='preview_stop_requested'
        AND json_extract(e.payload_json,'$.leaseId')=l.lease_id)`)
      .get(payload.leaseId ?? '', project.id) as { state: string; expires_at: string } | undefined;
    if (lease?.state !== 'healthy' || !(Date.parse(lease.expires_at) > this.now())) return undefined;
    const until = new Date(lease.expires_at).toLocaleString('zh-CN', { hour12: false });
    return `${label}：隔离预览已启动。\n预览地址：http://${payload.leaseId}.localhost:4871/\n有效期至 ${until}；仅部署预览服务的主机本机可访问，到期自动回收。`;
  }

  /** Returns the number of notices sent; a failed send is retried on the next tick. */
  async tick(): Promise<number> {
    const latest = (this.db.raw.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM project_events').get() as { seq: number }).seq;
    const rows = this.db.raw.prepare(`SELECT seq, project_id, kind, payload_json FROM project_events
      WHERE seq > ? AND seq <= ? AND kind IN ('preview_lease_healthy','preview_auto_launch_failed','preview_stop_completed','preview_stop_failed') ORDER BY seq`)
      .all(this.cursor, latest) as Array<{ seq: number; project_id: string; kind: string; payload_json: string }>;
    let sent = 0;
    for (const row of rows) {
      const key = `preview-notice:${row.seq}`;
      const project = this.db.getProject(row.project_id);
      const done = this.db.raw.prepare('SELECT 1 FROM project_events WHERE dedup_key=?').get(key);
      const text = !done && project?.feishu_root_id && this.allowedChats.has(project.feishu_chat_id)
        ? this.text(project, row.kind, JSON.parse(row.payload_json) as Record<string, string>) : undefined;
      if (project && text) {
        try { await this.send(project, text, key); }
        catch (error) {
          console.error('CrewOS preview notice failed:', error instanceof Error ? error.message : 'unknown');
          this.cursor = row.seq - 1;
          return sent;
        }
        this.db.emitEvent(project.id, 'preview_notice_sent', { eventSeq: row.seq, kind: row.kind }, key);
        sent++;
      }
      this.cursor = row.seq;
    }
    this.cursor = latest;
    return sent;
  }
}
