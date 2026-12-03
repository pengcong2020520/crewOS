import { randomUUID } from 'node:crypto';
import type { CrewDb } from '../store/db.js';
import type { CrewPack } from '../../../../packages/protocol/src/crew.js';
import { hashPack } from '../../../../packages/protocol/src/hash.js';
import { isCurrentSourceHash } from '../../../../packages/protocol/src/source-hash.js';

export interface PreviewLease {
  lease_id: string;
  project_id: string;
  artifact_sha256: string;
  container_name: string;
  state: 'booting' | 'healthy' | 'failed' | 'released';
  issued_at: string;
  expires_at: string;
  released_at: string | null;
}

const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const hashPattern = /^[0-9a-f]{64}$/;

export interface ApprovedPreviewRelease {
  sourceArtifacts: string[];
  sourceHash: string;
}

export class PreviewLeaseStore {
  constructor(readonly db: CrewDb) {}

  async requireApprovedRelease(projectId: string, pack: CrewPack): Promise<ApprovedPreviewRelease> {
    if (!idPattern.test(projectId)) throw new Error('PREVIEW_PROJECT_ID_INVALID');
    const project = this.db.getProject(projectId);
    if (!project || project.status !== 'done') throw new Error('PREVIEW_PROJECT_NOT_RELEASED');
    if (pack.manifest.id !== project.pack_id || pack.manifest.version !== project.pack_version ||
      await hashPack(pack.dir) !== project.pack_hash) throw new Error('PREVIEW_PACK_PIN_MISMATCH');
    const gate = pack.workflow.nodes.find((node) => node.type === 'human_gate' && node.releaseEvidence);
    if (!gate) throw new Error('PREVIEW_RELEASE_GATE_MISSING');
    const decision = this.db.raw.prepare(`SELECT seq, json_extract(payload_json,'$.decision') AS decision
      FROM project_events WHERE project_id=? AND kind='gate_decision'
      AND json_extract(payload_json,'$.nodeId')=? ORDER BY seq DESC LIMIT 1`)
      .get(projectId, gate.id) as { seq: number; decision: string } | undefined;
    if (decision?.decision !== 'approve') throw new Error('PREVIEW_RELEASE_NOT_APPROVED');
    const evidence = gate.releaseEvidence!;
    const audit = this.db.raw.prepare(`SELECT json_extract(payload_json,'$.exitCode') AS exit_code,
      json_extract(payload_json,'$.sourceHash') AS source_hash FROM project_events
      WHERE project_id=? AND kind='audit_sandbox_test' AND json_extract(payload_json,'$.nodeId')=?
      AND seq<? ORDER BY seq DESC LIMIT 1`)
      .get(projectId, evidence.auditNodeId, decision.seq) as { exit_code: number; source_hash: string } | undefined;
    if (audit?.exit_code !== 0 || !isCurrentSourceHash(audit.source_hash)) {
      throw new Error('PREVIEW_APPROVED_AUDIT_MISSING');
    }
    return { sourceArtifacts: evidence.sourceArtifacts, sourceHash: audit.source_hash };
  }

  begin(projectId: string, artifactSha256: string, ttlMs = 30 * 60_000): PreviewLease {
    if (!idPattern.test(projectId) || !hashPattern.test(artifactSha256) || !Number.isSafeInteger(ttlMs) ||
      ttlMs < 60_000 || ttlMs > 2 * 60 * 60_000) throw new Error('PREVIEW_LEASE_INPUT_INVALID');
    const leaseId = randomUUID();
    const issuedAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    const containerName = `crewos-preview-${leaseId}`;
    this.db.raw.prepare(`INSERT INTO preview_leases
      (lease_id,project_id,artifact_sha256,container_name,state,issued_at,expires_at)
      VALUES (?,?,?,?,'booting',?,?)`).run(leaseId, projectId, artifactSha256, containerName, issuedAt, expiresAt);
    this.db.emitEvent(projectId, 'preview_lease_booting', { leaseId, artifactSha256, expiresAt });
    return this.get(leaseId)!;
  }

  get(leaseId: string): PreviewLease | undefined {
    if (!idPattern.test(leaseId)) return undefined;
    return this.db.raw.prepare('SELECT * FROM preview_leases WHERE lease_id=?').get(leaseId) as unknown as PreviewLease | undefined;
  }

  healthy(leaseId: string): PreviewLease {
    const change = this.db.raw.prepare("UPDATE preview_leases SET state='healthy' WHERE lease_id=? AND state='booting'")
      .run(leaseId);
    if (!change.changes) throw new Error('PREVIEW_LEASE_NOT_BOOTING');
    const lease = this.get(leaseId)!;
    this.db.emitEvent(lease.project_id, 'preview_lease_healthy', { leaseId, expiresAt: lease.expires_at });
    return lease;
  }

  resolve(projectId: string, leaseId: string): PreviewLease | undefined {
    if (!idPattern.test(projectId) || !idPattern.test(leaseId)) return undefined;
    const lease = this.db.raw.prepare(`SELECT l.* FROM preview_leases l JOIN projects p ON p.id=l.project_id
      WHERE l.lease_id=? AND l.project_id=? AND l.state='healthy' AND l.expires_at>? AND p.status='done'
        AND NOT EXISTS (SELECT 1 FROM project_events e WHERE e.project_id=l.project_id AND e.kind='preview_stop_requested'
          AND json_extract(e.payload_json,'$.leaseId')=l.lease_id)`)
      .get(leaseId, projectId, new Date().toISOString()) as unknown as PreviewLease | undefined;
    return lease;
  }

  activeForProject(projectId: string): PreviewLease[] {
    return this.db.raw.prepare(`SELECT * FROM preview_leases WHERE project_id=? AND state IN ('booting','healthy')
      ORDER BY issued_at DESC`).all(projectId) as unknown as PreviewLease[];
  }

  activeAll(): PreviewLease[] {
    return this.db.raw.prepare("SELECT * FROM preview_leases WHERE state IN ('booting','healthy')")
      .all() as unknown as PreviewLease[];
  }

  reapable(): PreviewLease[] {
    const bootCutoff = new Date(Date.now() - 5 * 60_000).toISOString();
    return this.db.raw.prepare(`SELECT l.* FROM preview_leases l LEFT JOIN projects p ON p.id=l.project_id
      WHERE l.state IN ('booting','healthy','failed') AND
      (l.state='failed' OR l.expires_at<=? OR p.status IS NULL OR p.status!='done' OR (l.state='booting' AND l.issued_at<=?))`)
      .all(new Date().toISOString(), bootCutoff) as unknown as PreviewLease[];
  }

  fail(leaseId: string, code: string): void {
    const lease = this.get(leaseId);
    if (!lease || lease.state === 'released') return;
    this.db.raw.prepare("UPDATE preview_leases SET state='failed' WHERE lease_id=?").run(leaseId);
    this.db.emitEvent(lease.project_id, 'preview_lease_failed', { leaseId, code });
  }

  release(leaseId: string, reason: string): void {
    const lease = this.get(leaseId);
    if (!lease || lease.state === 'released') return;
    this.db.raw.prepare("UPDATE preview_leases SET state='released',released_at=? WHERE lease_id=?")
      .run(new Date().toISOString(), leaseId);
    this.db.emitEvent(lease.project_id, 'preview_lease_released', { leaseId, reason });
  }
}
