import { createHash } from 'node:crypto';
import type { CrewDb, ProjectRow } from '../store/db.js';
import type { CrewPack, WorkflowNode } from '../../../../packages/protocol/src/crew.js';
import type { DeliveryDocSink } from './workflow.js';

interface PendingDelivery {
  publication_id: string;
  node_id: string;
  artifact_id: string;
  content_sha256: string;
  markdown: string;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function safeErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return /^[A-Z][A-Z0-9_]{2,120}$/.test(message) ? message : 'DOC_DELIVERY_FAILED';
}

// Called only from the local publication transaction. A publication ID makes
// identical content delivered again after an intervening revision a new intent.
export function enqueueDocDeliveries(db: CrewDb, project: ProjectRow, node: WorkflowNode, pack: CrewPack,
  artifacts: Record<string, string>, publicationId: string): number {
  let count = 0;
  for (const artifactId of node.outputs ?? []) {
    const declaration = pack.manifest.artifacts.find((item) => item.id === artifactId);
    if (!declaration?.syncFeishuDoc) continue;
    const markdown = artifacts[artifactId];
    if (typeof markdown !== 'string' || !markdown.trim() || Buffer.byteLength(markdown, 'utf8') > 60_000) {
      throw new Error(`DOC_DELIVERY_INPUT_INVALID: ${artifactId}`);
    }
    const result = db.raw.prepare(`INSERT INTO doc_delivery_outbox
      (publication_id,project_id,node_id,artifact_id,content_sha256,markdown,created_at)
      VALUES (?,?,?,?,?,?,?)`).run(publicationId, project.id, node.id, artifactId, hash(markdown), markdown, new Date().toISOString());
    count += Number(result.changes);
  }
  return count;
}

export function hasPendingDocDeliveries(db: CrewDb, projectId: string): boolean {
  return Boolean(db.raw.prepare(`SELECT 1 FROM doc_delivery_outbox
    WHERE project_id=? AND status='pending' LIMIT 1`).get(projectId));
}

// The sink is already idempotent for an identical Markdown/hash target. If
// remote success precedes a failed SQLite acknowledgement, this row remains
// pending and can be replayed without adding visible document blocks.
export async function deliverPendingDocs(db: CrewDb, projectId: string, sink: DeliveryDocSink | undefined,
  signal: AbortSignal): Promise<void> {
  const rows = db.raw.prepare(`SELECT publication_id,node_id,artifact_id,content_sha256,markdown
    FROM doc_delivery_outbox WHERE project_id=? AND status='pending' ORDER BY created_at,rowid`).all(projectId) as
    unknown as PendingDelivery[];
  if (!rows.length) return;
  if (!sink) throw new Error('FEISHU_DOC_SINK_NOT_CONFIGURED');
  for (const row of rows) {
    signal.throwIfAborted();
    const project = db.getProject(projectId);
    if (!project || project.status === 'stopped') throw new Error('PROJECT_STOPPED');
    if (Buffer.byteLength(row.markdown, 'utf8') > 60_000 || !row.markdown.trim() || hash(row.markdown) !== row.content_sha256) {
      throw new Error('DOC_DELIVERY_PAYLOAD_INVALID');
    }
    let synced: Awaited<ReturnType<DeliveryDocSink['sync']>>;
    try { synced = await sink.sync(project, row.artifact_id, row.markdown, row.content_sha256, signal); }
    catch (error) {
      if (signal.aborted || db.getProject(projectId)?.status === 'stopped') throw error;
      const code = safeErrorCode(error);
      db.transaction(() => {
        db.raw.prepare(`UPDATE doc_delivery_outbox SET attempts=attempts+1,last_error_code=?
          WHERE publication_id=? AND artifact_id=? AND status='pending'`).run(code, row.publication_id, row.artifact_id);
        db.emitEvent(projectId, 'feishu_doc_delivery_pending', {
          nodeId: row.node_id, artifactId: row.artifact_id, publicationId: row.publication_id, code,
        });
      });
      throw new Error(`DOC_DELIVERY_PENDING_${code}`);
    }
    // A successful remote response is a fact even if /stop arrived while the
    // request was in flight. Acknowledge it, then check the signal before the
    // next item; otherwise a stopped project would retain a false pending row.
    db.transaction(() => {
      const changed = db.raw.prepare(`UPDATE doc_delivery_outbox
        SET status='delivered',attempts=attempts+1,last_error_code=NULL,delivered_at=?
        WHERE publication_id=? AND artifact_id=? AND status='pending'`)
        .run(new Date().toISOString(), row.publication_id, row.artifact_id).changes;
      if (changed !== 1) throw new Error('DOC_DELIVERY_ACK_CONFLICT');
      db.emitEvent(projectId, 'feishu_doc_synced', {
        nodeId: row.node_id, artifactId: row.artifact_id, publicationId: row.publication_id,
        ...synced, contentHash: row.content_sha256,
      }, `feishu-doc-synced:${row.publication_id}:${row.artifact_id}`);
    });
  }
}

export class DocDeliveryRetryTimers {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly failures = new Map<string, number>();
  private stopped = false;
  constructor(private readonly initialMs = 1_000, private readonly maxMs = 60_000) {
    if (!Number.isSafeInteger(initialMs) || initialMs < 1 || !Number.isSafeInteger(maxMs) || maxMs < initialMs) {
      throw new Error('DOC_DELIVERY_RETRY_CONFIG_INVALID');
    }
  }
  cancelTimer(projectId: string): void {
    const timer = this.timers.get(projectId);
    if (timer) clearTimeout(timer);
    this.timers.delete(projectId);
  }
  reset(projectId: string): void {
    this.cancelTimer(projectId);
    this.failures.delete(projectId);
  }
  schedule(projectId: string, resume: () => void): number | undefined {
    if (this.stopped || this.timers.has(projectId)) return undefined;
    const failures = Math.min((this.failures.get(projectId) ?? 0) + 1, 32);
    this.failures.set(projectId, failures);
    const delay = Math.min(this.maxMs, this.initialMs * 2 ** Math.min(failures - 1, 20));
    const timer = setTimeout(() => {
      this.timers.delete(projectId);
      if (!this.stopped) resume();
    }, delay);
    timer.unref();
    this.timers.set(projectId, timer);
    return delay;
  }
  stop(): void {
    this.stopped = true;
    for (const projectId of this.timers.keys()) this.cancelTimer(projectId);
    this.failures.clear();
  }
}
