import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, openSync, renameSync } from 'node:fs';
import { mkdir, open, rm } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import type { CrewDb } from './db.js';

interface EventArchiveRow { seq: number }
export interface MaintenanceResult {
  archivedEvents: number;
  archivePath?: string;
  evictedMedia: number;
  skipped?: 'busy' | 'completed';
}

const leaseMs = 5 * 60_000;
const archiveText = (events: EventArchiveRow[]) => events.map(event => JSON.stringify(event)).join('\n') + '\n';

function claim(db: CrewDb, holder: string, day?: string): MaintenanceResult['skipped'] {
  return db.transaction(() => {
    db.raw.exec('INSERT OR IGNORE INTO maintenance_state(id) VALUES(1)');
    const slot = db.raw.prepare('SELECT holder,expires_ms,completed_day FROM maintenance_state WHERE id=1').get()!;
    if (day && slot.completed_day === day) return 'completed';
    const now = Date.now();
    if (slot.holder && Number(slot.expires_ms) > now) return 'busy';
    db.raw.prepare('UPDATE maintenance_state SET holder=?,expires_ms=? WHERE id=1').run(holder, now + leaseMs);
    return undefined;
  });
}

export async function runDailyMaintenance(db: CrewDb, root: string, now = new Date(),
  options: { scheduled?: boolean } = {}): Promise<MaintenanceResult> {
  const archiveBefore = new Date(now.getTime() - 30 * 24 * 60 * 60_000).toISOString();
  const mediaBefore = new Date(now.getTime() - 45 * 24 * 60 * 60_000).toISOString();
  const day = options.scheduled ? now.toISOString().slice(0, 10) : undefined;
  const holder = randomUUID();
  const skipped = claim(db, holder, day);
  if (skipped) return { archivedEvents: 0, evictedMedia: 0, skipped };

  let temp: string | undefined;
  try {
    const candidates = db.raw.prepare(`SELECT e.* FROM project_events e JOIN projects p ON p.id=e.project_id
      WHERE p.status='done' AND p.updated_at<? ORDER BY e.seq LIMIT 1000`);
    const events = candidates.all(archiveBefore) as unknown as EventArchiveRow[];
    let archivePath: string | undefined;
    let jsonl: string | undefined;
    if (events.length) {
      jsonl = archiveText(events);
      const digest = createHash('sha256').update(jsonl).digest('hex').slice(0, 12);
      const archiveDir = path.join(root, 'data', 'archives');
      await mkdir(archiveDir, { recursive: true, mode: 0o700 });
      archivePath = path.join(archiveDir, `events-${events[0]!.seq}-${events.at(-1)!.seq}-${digest}.jsonl.gz`);
      const pending = `${archivePath}.${holder}.tmp`;
      const handle = await open(pending, 'wx', 0o600);
      temp = pending;
      try {
        await handle.writeFile(gzipSync(jsonl));
        await handle.sync();
      } finally { await handle.close(); }
    }

    // Keep compression and file writes outside the transaction. No other connection may
    // change the selected rows or take the lease between the final check and deletion.
    const evictedMedia = db.transaction(() => {
      if (!db.raw.prepare('SELECT 1 FROM maintenance_state WHERE id=1 AND holder=? AND expires_ms>?').get(holder, Date.now())) {
        throw new Error('MAINTENANCE_LEASE_LOST');
      }
      if (temp && archivePath) {
        if (archiveText(candidates.all(archiveBefore) as unknown as EventArchiveRow[]) !== jsonl) {
          throw new Error('MAINTENANCE_SNAPSHOT_CHANGED');
        }
        renameSync(temp, archivePath);
        temp = undefined;
        // Persist the directory entry before removing the last database copy.
        const directory = openSync(path.dirname(archivePath), 'r');
        try { fsyncSync(directory); } finally { closeSync(directory); }
        const placeholders = events.map(() => '?').join(',');
        const deleted = db.raw.prepare(`DELETE FROM project_events WHERE seq IN (${placeholders})`).run(...events.map(event => event.seq));
        if (Number(deleted.changes) !== events.length) throw new Error('MAINTENANCE_SNAPSHOT_CHANGED');
      }
      const evicted = db.raw.prepare(`DELETE FROM media_parse_cache WHERE last_hit_at<?
        AND NOT EXISTS (SELECT 1 FROM source_ledger
          WHERE source_ledger.cache_key=media_parse_cache.cache_key AND source_ledger.status='ready')`).run(mediaBefore);
      return Number(evicted.changes);
    });
    db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA incremental_vacuum(2000); PRAGMA optimize;');
    if (day) {
      const completed = db.raw.prepare(`UPDATE maintenance_state SET completed_day=?
        WHERE id=1 AND holder=? AND expires_ms>?`).run(day, holder, Date.now());
      if (!completed.changes) throw new Error('MAINTENANCE_LEASE_LOST');
    }
    return { archivedEvents: events.length, archivePath, evictedMedia };
  } finally {
    try {
      if (temp) await rm(temp, { force: true });
    } finally {
      db.raw.prepare('UPDATE maintenance_state SET holder=NULL,expires_ms=0 WHERE id=1 AND holder=?').run(holder);
    }
  }
}
