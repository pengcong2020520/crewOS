import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { CrewDb } from './db.js';

interface EventArchiveRow {
  seq: number;
  project_id: string;
  dedup_key: string | null;
  kind: string;
  actor_union_id: string | null;
  actor_name: string;
  payload_json: string;
  created_at: string;
}
export interface MaintenanceResult { archivedEvents: number; archivePath?: string; evictedMedia: number }

export async function runDailyMaintenance(db: CrewDb, root: string, now = new Date()): Promise<MaintenanceResult> {
  const archiveBefore = new Date(now.getTime() - 30 * 24 * 60 * 60_000).toISOString();
  const mediaBefore = new Date(now.getTime() - 45 * 24 * 60 * 60_000).toISOString();
  const events = db.raw.prepare(`SELECT e.* FROM project_events e JOIN projects p ON p.id=e.project_id
    WHERE p.status='done' AND p.updated_at<? ORDER BY e.seq LIMIT 1000`).all(archiveBefore) as unknown as EventArchiveRow[];
  let archivePath: string | undefined;
  if (events.length) {
    const jsonl = events.map((event) => JSON.stringify(event)).join('\n') + '\n';
    const digest = createHash('sha256').update(jsonl).digest('hex').slice(0, 12);
    const archiveDir = path.join(root, 'data', 'archives');
    await mkdir(archiveDir, { recursive: true });
    archivePath = path.join(archiveDir, `events-${events[0]!.seq}-${events.at(-1)!.seq}-${digest}.jsonl.gz`);
    const temp = `${archivePath}.tmp`;
    await writeFile(temp, gzipSync(jsonl), { mode: 0o600, flush: true });
    await rename(temp, archivePath);
    db.transaction(() => {
      const placeholders = events.map(() => '?').join(',');
      db.raw.prepare(`DELETE FROM project_events WHERE seq IN (${placeholders})`).run(...events.map((event) => event.seq));
    });
  }
  const evicted = db.raw.prepare(`DELETE FROM media_parse_cache WHERE last_hit_at<?
    AND NOT EXISTS (SELECT 1 FROM source_ledger
      WHERE source_ledger.cache_key=media_parse_cache.cache_key AND source_ledger.status='ready')`).run(mediaBefore);
  db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA incremental_vacuum(2000); PRAGMA optimize;');
  return { archivedEvents: events.length, archivePath, evictedMedia: Number(evicted.changes) };
}
