import path from 'node:path';
import type { CrewPack } from '../../../../packages/protocol/src/crew.js';
import { loadCrewPack } from '../../../../packages/protocol/src/crew.js';
import { hashPack } from '../../../../packages/protocol/src/hash.js';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import type { CrewDb, ProjectRow } from '../store/db.js';
import type { DockerPreviewManager } from './docker-manager.js';

/** Loads the pack a project is pinned to: its recorded snapshot first, then the repository copy. */
export async function loadProjectPack(repoRoot: string, project: Pick<ProjectRow, 'pack_id' | 'pack_hash' | 'pack_version'>,
  db?: CrewDb): Promise<CrewPack> {
  if (!/^[a-z][a-z0-9-]*$/.test(project.pack_id) || !/^[a-f0-9]{64}$/.test(project.pack_hash)) {
    throw new Error('PREVIEW_PROJECT_PACK_INVALID');
  }
  const registered = db?.raw.prepare('SELECT storage_dir FROM crew_packs WHERE pack_id=? AND version=? AND pack_hash=?')
    .get(project.pack_id, project.pack_version, project.pack_hash) as { storage_dir: string } | undefined;
  const snapshotRoot = path.resolve(repoRoot, 'data', 'pack-snapshots');
  if (registered && !path.resolve(repoRoot, registered.storage_dir).startsWith(snapshotRoot + path.sep)) {
    throw new Error('PREVIEW_PACK_STORAGE_PATH_INVALID');
  }
  const candidates = registered ? [path.resolve(repoRoot, registered.storage_dir)] : [
    path.join(snapshotRoot, project.pack_id, project.pack_hash), path.join(repoRoot, 'crews', project.pack_id),
  ];
  for (const dir of candidates) {
    try {
      await assertSafePath(repoRoot, path.relative(repoRoot, dir));
      const pack = await loadCrewPack(dir);
      if (pack.manifest.id === project.pack_id && pack.manifest.version === project.pack_version
        && await hashPack(dir) === project.pack_hash) return pack;
    } catch { /* An unregistered legacy pack may still exist at the next checked location. */ }
  }
  throw new Error('PREVIEW_PINNED_PACK_UNAVAILABLE');
}

interface PendingApproval { projectId: string; seq: number; nodeId: string; approvedAt: number }

export interface PreviewAutoLauncherOptions {
  /** Approvals older than this are abandoned instead of launching stale previews after downtime. */
  windowMs?: number;
  now?: () => number;
  loadPack?: (project: ProjectRow) => Promise<CrewPack>;
}

// Release-gate hook `launch_leased_preview_container`: one automatic attempt per owner approval.
export class PreviewAutoLauncher {
  private cursor: number;
  private readonly pending = new Map<number, PendingApproval>();
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly loadPack: (project: ProjectRow) => Promise<CrewPack>;

  constructor(readonly db: CrewDb, readonly manager: DockerPreviewManager, options: PreviewAutoLauncherOptions = {}) {
    this.windowMs = options.windowMs ?? 30 * 60_000;
    this.now = options.now ?? Date.now;
    this.loadPack = options.loadPack ?? ((project) => loadProjectPack(manager.repoRoot, project, db));
    const since = new Date(this.now() - this.windowMs).toISOString();
    const row = db.raw.prepare(`SELECT COALESCE(MIN(seq), (SELECT COALESCE(MAX(seq), 0) + 1 FROM project_events)) - 1 AS cursor
      FROM project_events WHERE created_at >= ?`).get(since) as { cursor: number };
    this.cursor = row.cursor;
  }

  /** Returns the projects for which an automatic launch was attempted in this tick. */
  async tick(): Promise<Array<{ projectId: string; approvalSeq: number; ok: boolean; code?: string }>> {
    const latest = (this.db.raw.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM project_events').get() as { seq: number }).seq;
    const rows = this.db.raw.prepare(`SELECT seq, project_id, created_at, json_extract(payload_json,'$.nodeId') AS node_id
      FROM project_events WHERE seq > ? AND seq <= ? AND kind='gate_decision'
        AND json_extract(payload_json,'$.decision')='approve' ORDER BY seq`)
      .all(this.cursor, latest) as Array<{ seq: number; project_id: string; created_at: string; node_id: string }>;
    this.cursor = latest;
    for (const row of rows) {
      this.pending.set(row.seq, { projectId: row.project_id, seq: row.seq, nodeId: row.node_id, approvedAt: Date.parse(row.created_at) });
    }
    const attempts: Array<{ projectId: string; approvalSeq: number; ok: boolean; code?: string }> = [];
    for (const approval of [...this.pending.values()]) {
      if (!(this.now() - approval.approvedAt <= this.windowMs)) { this.pending.delete(approval.seq); continue; }
      const superseded = this.db.raw.prepare(`SELECT 1 FROM project_events WHERE project_id=? AND kind='gate_decision'
        AND json_extract(payload_json,'$.nodeId')=? AND seq>? LIMIT 1`).get(approval.projectId, approval.nodeId, approval.seq);
      const project = this.db.getProject(approval.projectId);
      if (superseded || !project || project.status === 'stopped') { this.pending.delete(approval.seq); continue; }
      if (project.status !== 'done') continue; // The runner records the approval before the project reaches done.
      this.pending.delete(approval.seq);
      let pack: CrewPack;
      try { pack = await this.loadPack(project); }
      catch (error) {
        console.error('CrewOS preview auto-launch pack:', error instanceof Error ? error.message : 'unknown');
        continue;
      }
      const gate = pack.workflow.nodes.find((node) => node.id === approval.nodeId);
      if (gate?.type !== 'human_gate' || !gate.releaseEvidence) continue;
      // Claim before any Docker call so a crash or restart cannot launch the same approval twice.
      if (!this.db.emitEvent(project.id, 'preview_auto_launch_started', { approvalSeq: approval.seq, nodeId: approval.nodeId },
        `preview-auto:${approval.seq}`)) continue;
      try {
        await this.manager.launch(project.id, pack);
        attempts.push({ projectId: project.id, approvalSeq: approval.seq, ok: true });
      } catch (error) {
        const code = error instanceof Error ? error.message.split(':', 1)[0]! : 'PREVIEW_LAUNCH_FAILED';
        this.db.emitEvent(project.id, 'preview_auto_launch_failed', { approvalSeq: approval.seq, code },
          `preview-auto-failed:${approval.seq}`);
        attempts.push({ projectId: project.id, approvalSeq: approval.seq, ok: false, code });
      }
    }
    return attempts;
  }
}
