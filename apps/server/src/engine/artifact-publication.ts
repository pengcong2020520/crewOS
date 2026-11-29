import { createHash, randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import type { CrewDb } from '../store/db.js';

interface Entry { relativePath: string; oldHash: string | null; newHash: string }
interface Journal { id: string; projectId: string; nodeId: string; entries: Entry[] }
export interface PublicationFile { relativePath: string; source: string; target: string }

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const journalRoot = (artifactsDir: string) => path.join(path.dirname(artifactsDir), '.publication');
const journalDir = (artifactsDir: string, nodeId: string) =>
  path.join(journalRoot(artifactsDir), createHash('sha256').update(nodeId).digest('hex'));
export const publicationCommitKey = (projectId: string, id: string) => `publication:${projectId}:${id}`;

async function fileHash(file: string): Promise<string | null> {
  try {
    const stat = await lstat(file);
    if (!stat.isFile()) throw new Error(`PUBLICATION_TARGET_NOT_FILE: ${file}`);
    return digest(await readFile(file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function readJournal(dir: string): Promise<Journal | undefined> {
  let data: string;
  try {
    const manifest = path.join(dir, 'manifest.json');
    if (!(await lstat(manifest)).isFile()) throw new Error('PUBLICATION_JOURNAL_INVALID');
    data = await readFile(manifest, 'utf8');
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const journal = JSON.parse(data) as Journal;
  if (!journal || typeof journal.id !== 'string' || typeof journal.projectId !== 'string'
    || typeof journal.nodeId !== 'string' || !Array.isArray(journal.entries)
    || journal.entries.some((entry) => !entry || typeof entry.relativePath !== 'string'
      || !(entry.oldHash === null || /^[a-f0-9]{64}$/.test(entry.oldHash))
      || !/^[a-f0-9]{64}$/.test(entry.newHash))) throw new Error('PUBLICATION_JOURNAL_INVALID');
  return journal;
}

async function rollbackJournal(artifactsDir: string, dir: string, journal: Journal): Promise<void> {
  const backupDir = path.join(dir, 'backup');
  for (const entry of [...journal.entries].reverse()) {
    const target = await assertSafePath(artifactsDir, entry.relativePath);
    const currentHash = await fileHash(target);
    if (currentHash === entry.oldHash) continue;
    if (currentHash !== entry.newHash) throw new Error(`PUBLICATION_RECOVERY_CONFLICT: ${entry.relativePath}`);
    if (entry.oldHash === null) await rm(target);
    else {
      const backup = await assertSafePath(backupDir, entry.relativePath);
      if (await fileHash(backup) !== entry.oldHash) throw new Error(`PUBLICATION_BACKUP_MISSING: ${entry.relativePath}`);
      await rename(backup, target);
    }
  }
  await rm(dir, { recursive: true, force: true });
}

export async function recoverProjectPublications(db: CrewDb, artifactsDir: string, projectId: string): Promise<void> {
  const root = journalRoot(artifactsDir);
  let names: string[];
  try {
    if (!(await lstat(path.dirname(artifactsDir))).isDirectory() || !(await lstat(root)).isDirectory())
      throw new Error('PUBLICATION_JOURNAL_PATH_INVALID');
    names = await readdir(root);
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const name of names) {
    if (!/^[a-f0-9]{64}$/.test(name)) throw new Error(`PUBLICATION_JOURNAL_PATH_INVALID: ${name}`);
    const dir = path.join(root, name);
    if (!(await lstat(dir)).isDirectory()) throw new Error(`PUBLICATION_JOURNAL_PATH_INVALID: ${name}`);
    const journal = await readJournal(dir);
    if (!journal) { await rm(dir, { recursive: true, force: true }); continue; }
    if (journal.projectId !== projectId || createHash('sha256').update(journal.nodeId).digest('hex') !== name)
      throw new Error('PUBLICATION_JOURNAL_INVALID');
    const committed = db.raw.prepare('SELECT 1 FROM idempotent_hooks WHERE idempotency_key=?')
      .get(publicationCommitKey(projectId, journal.id));
    if (committed) await rm(dir, { recursive: true, force: true });
    else await rollbackJournal(artifactsDir, dir, journal);
  }
}

export class Publication {
  private constructor(readonly artifactsDir: string, readonly dir: string, readonly journal: Journal,
    readonly files: PublicationFile[]) {}
  get id(): string { return this.journal.id; }

  static async prepare(artifactsDir: string, projectId: string, nodeId: string, files: PublicationFile[]): Promise<Publication> {
    const dir = journalDir(artifactsDir, nodeId);
    await mkdir(journalRoot(artifactsDir), { recursive: true });
    if (!(await lstat(journalRoot(artifactsDir))).isDirectory()) throw new Error('PUBLICATION_JOURNAL_PATH_INVALID');
    await mkdir(dir);
    const backupDir = path.join(dir, 'backup');
    await mkdir(backupDir);
    try {
      const entries: Entry[] = [];
      for (const file of files) {
        const target = await assertSafePath(artifactsDir, file.relativePath);
        if (target !== file.target) throw new Error('PUBLICATION_TARGET_MISMATCH');
        const oldHash = await fileHash(target);
        if (oldHash !== null) {
          const backup = await assertSafePath(backupDir, file.relativePath);
          await mkdir(path.dirname(backup), { recursive: true });
          await copyFile(target, backup);
          if (await fileHash(backup) !== oldHash) throw new Error(`PUBLICATION_BACKUP_MISMATCH: ${file.relativePath}`);
          const handle = await open(backup, 'r');
          try { await handle.sync(); } finally { await handle.close(); }
        }
        const newHash = await fileHash(file.source);
        if (newHash === null) throw new Error(`PUBLICATION_SOURCE_MISSING: ${file.relativePath}`);
        entries.push({ relativePath: file.relativePath, oldHash, newHash });
      }
      const journal: Journal = { id: randomUUID(), projectId, nodeId, entries };
      const temp = path.join(dir, 'manifest.tmp');
      await writeFile(temp, JSON.stringify(journal), { flag: 'wx', flush: true });
      await rename(temp, path.join(dir, 'manifest.json'));
      return new Publication(artifactsDir, dir, journal, files);
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }

  async publish(signal: AbortSignal, onMoved?: (file: PublicationFile) => void): Promise<void> {
    for (const file of this.files) {
      signal.throwIfAborted();
      await mkdir(path.dirname(file.target), { recursive: true });
      signal.throwIfAborted();
      await rename(file.source, file.target);
      onMoved?.(file);
      signal.throwIfAborted();
    }
  }

  async rollback(): Promise<void> { await rollbackJournal(this.artifactsDir, this.dir, this.journal); }
  async cleanup(): Promise<void> { await rm(this.dir, { recursive: true, force: true }); }
}
