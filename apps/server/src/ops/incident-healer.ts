import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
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

function redact(value: string): string {
  return value
    .replace(/\b(?:sk|ghp|gho)-?[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_TOKEN]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/(app_secret|api_key|token)\s*[:=]\s*\S+/gi, '$1=[REDACTED]');
}

export class IncidentHealer {
  constructor(private readonly db: CrewDb, private readonly repoRoot: string, private readonly notifier: IncidentNotifier, private readonly now: () => Date = () => new Date()) {}

  async report(input: IncidentInput): Promise<IncidentReport> {
    const fingerprint = createHash('sha256').update(`${input.severity}:${input.module}:${input.packId}:${input.nodeId}:${input.errorCode}`).digest('hex').slice(0, 16);
    const at = this.now();
    const existing = this.db.raw.prepare('SELECT window_start_at,occurrence_count,notify_card_id FROM incident_alerts WHERE fingerprint=?')
      .get(fingerprint) as { window_start_at: string; occurrence_count: number; notify_card_id: string | null } | undefined;
    const inWindow = Boolean(existing && at.getTime() - Date.parse(existing.window_start_at) < 10 * 60_000);
    let bundlePath = '';
    if (!inWindow) {
      bundlePath = path.join(this.repoRoot, 'data', 'incidents', `${fingerprint}-${at.getTime()}-${randomUUID()}.json`);
      await mkdir(path.dirname(bundlePath), { recursive: true });
      await writeFile(bundlePath, JSON.stringify({ ...input, errorDetail: redact(input.errorDetail), capturedAt: at.toISOString() }, null, 2), { mode: 0o600 });
    }
    const record = this.db.transaction(() => {
      const row = this.db.raw.prepare('SELECT window_start_at,occurrence_count,notify_card_id FROM incident_alerts WHERE fingerprint=?')
        .get(fingerprint) as { window_start_at: string; occurrence_count: number; notify_card_id: string | null } | undefined;
      const deduplicated = Boolean(row && at.getTime() - Date.parse(row.window_start_at) < 10 * 60_000);
      if (deduplicated) {
        this.db.raw.prepare('UPDATE incident_alerts SET occurrence_count=occurrence_count+1,updated_at=? WHERE fingerprint=?').run(at.toISOString(), fingerprint);
      } else {
        this.db.raw.prepare(`INSERT INTO incident_alerts
          (fingerprint,severity,pack_id,sample_project_id,failed_node_id,occurrence_count,window_start_at,notify_card_id,bundle_path,heal_status,updated_at)
          VALUES (?,?,?,?,?,1,?,NULL,?,'open',?)
          ON CONFLICT(fingerprint) DO UPDATE SET severity=excluded.severity,pack_id=excluded.pack_id,
          sample_project_id=excluded.sample_project_id,failed_node_id=excluded.failed_node_id,
          occurrence_count=1,window_start_at=excluded.window_start_at,notify_card_id=NULL,
          bundle_path=excluded.bundle_path,heal_status='open',updated_at=excluded.updated_at`).run(
            fingerprint, input.severity, input.packId, input.projectId, input.nodeId, at.toISOString(), bundlePath, at.toISOString(),
          );
      }
      const current = this.db.raw.prepare('SELECT window_start_at,occurrence_count,notify_card_id FROM incident_alerts WHERE fingerprint=?')
        .get(fingerprint) as { window_start_at: string; occurrence_count: number; notify_card_id: string | null };
      return { deduplicated, ...current };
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
