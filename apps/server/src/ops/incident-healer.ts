import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { redactSensitiveText } from '../../../../packages/protocol/src/redact-sensitive-text.js';
import path from 'node:path';
import type { CrewDb } from '../store/db.js';

export interface IncidentInput {
  severity: 'P0' | 'P1' | 'P2';
  module: string;
  packId: string;
  projectId: string;
  nodeId: string;
  errorCode: string;
  errorDetail: string;
}
export interface IncidentNotice {
  fingerprint: string;
  severity: IncidentInput['severity'];
  occurrenceCount: number;
  projectId: string;
  nodeId: string;
  cardId?: string;
  idempotencyKey: string;
}
export interface IncidentNotifier { upsert(notice: IncidentNotice): Promise<string> }
export interface IncidentReport { fingerprint: string; deduplicated: boolean; occurrenceCount: number; cardId: string }

export class IncidentHealer {
  constructor(private readonly db: CrewDb, private readonly repoRoot: string, private readonly notifier: IncidentNotifier, private readonly now: () => Date = () => new Date()) {}

  async report(input: IncidentInput): Promise<IncidentReport> {
    const fingerprint = createHash('sha256').update(`${input.severity}:${input.module}:${input.packId}:${input.nodeId}:${input.errorCode}`).digest('hex').slice(0, 16);
    const at = this.now();
    const time = at.toISOString();
    const record = this.db.transaction(() => {
      const row = this.db.raw.prepare(`SELECT window_start_at, COALESCE(last_occurrence_at,window_start_at) AS seen,
        occurrence_count,notify_card_id FROM incident_alerts WHERE fingerprint=?`).get(fingerprint) as
        { window_start_at: string; seen: string; occurrence_count: number; notify_card_id: string | null } | undefined;
      if (row && at.getTime() - Date.parse(row.seen) < 10 * 60_000) {
        // Moderation can update updated_at. Only an occurrence advances this clock.
        this.db.raw.prepare(`UPDATE incident_alerts SET occurrence_count=occurrence_count+1,
          last_occurrence_at=max(?,?),updated_at=max(updated_at,?) WHERE fingerprint=?`).run(row.seen, time, time, fingerprint);
        return { ...row, deduplicated: true, occurrence_count: row.occurrence_count + 1 };
      }

      // Reserve the window before writing the single private snapshot, even with concurrent reporters.
      const bundlePath = path.join(this.repoRoot, 'data', 'incidents', `${fingerprint}-${at.getTime()}-${randomUUID()}.json`);
      const safe = Object.fromEntries(Object.entries(input).map(([key, value]) => [key, redactSensitiveText(value)]));
      mkdirSync(path.dirname(bundlePath), { recursive: true, mode: 0o700 });
      writeFileSync(bundlePath, JSON.stringify({ ...safe, capturedAt: time }, null, 2), { flag: 'wx', mode: 0o600 });
      this.db.raw.prepare(`INSERT INTO incident_alerts
        (fingerprint,severity,pack_id,sample_project_id,failed_node_id,occurrence_count,window_start_at,last_occurrence_at,
         notify_card_id,bundle_path,heal_status,updated_at)
        VALUES (?,?,?,?,?,1,?,?,NULL,?,'open',?)
        ON CONFLICT(fingerprint) DO UPDATE SET severity=excluded.severity,pack_id=excluded.pack_id,
        sample_project_id=excluded.sample_project_id,failed_node_id=excluded.failed_node_id,
        occurrence_count=1,window_start_at=excluded.window_start_at,last_occurrence_at=excluded.last_occurrence_at,
        notify_card_id=NULL,proposed_patch_json=NULL,bundle_path=excluded.bundle_path,heal_status='open',updated_at=excluded.updated_at`)
        .run(fingerprint, input.severity, input.packId, input.projectId, input.nodeId, time, time, bundlePath, time);
      return { deduplicated: false, occurrence_count: 1, notify_card_id: null, window_start_at: time };
    });
    const cardId = await this.notifier.upsert({
      fingerprint, severity: input.severity, occurrenceCount: record.occurrence_count,
      projectId: input.projectId, nodeId: input.nodeId,
      cardId: record.notify_card_id ?? undefined,
      idempotencyKey: `${fingerprint}:${record.window_start_at}`,
    });
    this.db.raw.prepare('UPDATE incident_alerts SET notify_card_id=? WHERE fingerprint=? AND window_start_at=?')
      .run(cardId, fingerprint, record.window_start_at);
    return { fingerprint, deduplicated: record.deduplicated, occurrenceCount: record.occurrence_count, cardId };
  }
}
