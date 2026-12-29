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
  attempts: number;
  last_error_code: string | null;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const MAX_AUTOMATIC_ATTEMPTS = 3;

const deliveryMessages = {
  DOC_DELIVERY_CONFLICT: '飞书文档与本地稿存在版本冲突，已暂停同步并保留两版。请负责人和管理员核对修改，处理差异后再重试同步',
  DOC_DELIVERY_RETRY_EXHAUSTED: '多次同步飞书文档未成功，已暂停并保留本地稿。请管理员核查飞书权限和同步结果，确认后由负责人重试同步',
  DOC_DELIVERY_REPAIR_REQUIRED: '飞书文档已暂停同步。请管理员检查本地稿和同步配置，修复后由负责人重试同步',
};

type DeliveryBlock = keyof typeof deliveryMessages;

function isDeliveryBlock(code: string | null | undefined): code is DeliveryBlock {
  return typeof code === 'string' && Object.hasOwn(deliveryMessages, code);
}

export function docDeliveryFailureMessage(code: string | null | undefined): string | undefined {
  return isDeliveryBlock(code) ? deliveryMessages[code] : undefined;
}

function blockReason(code: string, attempts: number): DeliveryBlock | undefined {
  if ((code.startsWith('FEISHU_DOC_') && code.endsWith('_CONFLICT')) ||
    code.startsWith('FEISHU_DOC_REVISION_CONFLICT_IMAGE_') ||
    ['FEISHU_DOC_PENDING_DIFFERENT_TARGET', 'FEISHU_DOC_WRITE_NOT_VERIFIED', 'FEISHU_DOC_CONVERT_CHANGED',
      'FEISHU_DOC_INITIAL_BLOCKS_UNEXPECTED', 'FEISHU_DOC_LEGACY_MAP_REQUIRED'].includes(code)) {
    return 'DOC_DELIVERY_CONFLICT';
  }
  if (['DOC_DELIVERY_PAYLOAD_INVALID', 'FEISHU_DOC_SINK_NOT_CONFIGURED', 'FEISHU_DOC_SECTION_MAP_INVALID',
    'FEISHU_DOC_INPUT_INVALID'].includes(code)) return 'DOC_DELIVERY_REPAIR_REQUIRED';
  if (attempts >= MAX_AUTOMATIC_ATTEMPTS) return 'DOC_DELIVERY_RETRY_EXHAUSTED';
}

function safeErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return /^[A-Z][A-Z0-9_]{2,120}$/.test(message) ? message : 'DOC_DELIVERY_FAILED';
}

const blockKey = (row: PendingDelivery, attempts: number) =>
  `feishu-doc-blocked:${row.publication_id}:${row.artifact_id}:${attempts}`;

// Older queued rows can already contain a conflict. A retry of this exact
// blocked publication must come after the block, via WorkflowRunner.retryFailed.
function retryAuthorized(db: CrewDb, project: ProjectRow, row: PendingDelivery): boolean {
  return project.status === 'queued' && Boolean(db.raw.prepare(`SELECT 1 FROM project_events b
    JOIN project_events r ON r.project_id=b.project_id AND r.seq>b.seq
    WHERE b.project_id=? AND b.dedup_key=? AND r.kind='project_retry_requested'
      AND json_extract(r.payload_json,'$.actorId')=? AND json_extract(r.payload_json,'$.nodeId')=? LIMIT 1`)
    .get(project.id, blockKey(row, row.attempts), project.owner_union_id, project.current_node_id));
}

function recordFailure(db: CrewDb, projectId: string, row: PendingDelivery, code: string, attempted: boolean) {
  const attempts = row.attempts + Number(attempted);
  const reason = blockReason(code, attempts);
  return db.transaction(() => {
    const current = db.getProject(projectId);
    if (!current || current.status === 'stopped') throw new Error('PROJECT_STOPPED');
    const changed = db.raw.prepare(`UPDATE doc_delivery_outbox SET attempts=?,last_error_code=?
      WHERE project_id=? AND publication_id=? AND artifact_id=? AND status='pending' AND attempts=?`)
      .run(attempts, code, projectId, row.publication_id, row.artifact_id, row.attempts).changes;
    if (changed !== 1) throw new Error('DOC_DELIVERY_ACK_CONFLICT');
    const detail = { nodeId: row.node_id, artifactId: row.artifact_id, publicationId: row.publication_id, code, attempts };
    if (reason) {
      // The local publication has already advanced the bookmark. Never rewind
      // it or replace an independent failure (e.g. exhausted audit repairs).
      if (current.status === 'queued') db.setProjectState(projectId, current.current_node_id, 'failed', reason);
      db.emitEvent(projectId, 'feishu_doc_delivery_blocked', { ...detail, reason }, blockKey(row, attempts));
    } else {
      db.emitEvent(projectId, 'feishu_doc_delivery_pending', detail);
    }
    return reason;
  });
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
  const rows = db.raw.prepare(`SELECT publication_id,node_id,artifact_id,content_sha256,markdown,attempts,last_error_code
    FROM doc_delivery_outbox WHERE project_id=? AND status='pending' ORDER BY created_at,rowid`).all(projectId) as
    unknown as PendingDelivery[];
  for (const row of rows) {
    signal.throwIfAborted();
    const project = db.getProject(projectId);
    if (!project || project.status === 'stopped') throw new Error('PROJECT_STOPPED');
    if (project.status === 'failed' && isDeliveryBlock(project.error_message)) throw new Error(project.error_message);
    const previous = safeErrorCode(row.last_error_code);
    const blocked = blockReason(previous, row.attempts);
    if (blocked && !retryAuthorized(db, project, row)) {
      recordFailure(db, projectId, row, previous, false);
      throw new Error(blocked);
    }
    let acknowledging = false;
    try {
      if (!sink) throw new Error('FEISHU_DOC_SINK_NOT_CONFIGURED');
      if (Buffer.byteLength(row.markdown, 'utf8') > 60_000 || !row.markdown.trim() || hash(row.markdown) !== row.content_sha256) {
        throw new Error('DOC_DELIVERY_PAYLOAD_INVALID');
      }
      const synced = await sink.sync(project, row.artifact_id, row.markdown, row.content_sha256, signal);
      // Remote success is a fact even if /stop arrived in flight. Acknowledge
      // it before checking cancellation for the next delivery.
      acknowledging = true;
      db.transaction(() => {
        const changed = db.raw.prepare(`UPDATE doc_delivery_outbox
          SET status='delivered',attempts=attempts+1,last_error_code=NULL,delivered_at=?
          WHERE publication_id=? AND artifact_id=? AND status='pending' AND attempts=?`)
          .run(new Date().toISOString(), row.publication_id, row.artifact_id, row.attempts).changes;
        if (changed !== 1) throw new Error('DOC_DELIVERY_ACK_CONFLICT');
        db.emitEvent(projectId, 'feishu_doc_synced', {
          nodeId: row.node_id, artifactId: row.artifact_id, publicationId: row.publication_id,
          ...synced, contentHash: row.content_sha256,
        }, `feishu-doc-synced:${row.publication_id}:${row.artifact_id}`);
      });
    } catch (error) {
      if (signal.aborted || db.getProject(projectId)?.status === 'stopped') throw error;
      const code = acknowledging ? 'DOC_DELIVERY_ACK_FAILED' : safeErrorCode(error);
      const reason = recordFailure(db, projectId, row, code, true);
      if (reason) throw new Error(reason);
      if (acknowledging) throw error;
      throw new Error(`DOC_DELIVERY_PENDING_${code}`);
    }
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
