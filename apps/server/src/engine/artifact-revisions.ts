import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assertSafePath, type RoleWorkspace } from '../../../../packages/core-guard/src/access.js';
import type { CrewDb } from '../store/db.js';
import type { CrewPack, WorkflowNode } from '../../../../packages/protocol/src/crew.js';

const maxSnapshotBytes = 10_000_000;
const safeId = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export interface PreparedArtifactRevision {
  artifactId: string;
  relPath: string;
  contentSha256: string;
  snapshotPath: string;
  upstreamHashes: string;
  createdByAgent: string;
  triggerReason: string;
  createdSnapshot: boolean;
}

function snapshotRelative(artifactId: string, hash: string): string {
  if (!safeId.test(artifactId) || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('ARTIFACT_REVISION_ID_INVALID');
  return `.revisions/${artifactId}/${hash}.txt`;
}

async function writeSnapshot(projectRoot: string, artifactId: string, bytes: Buffer, hash: string):
Promise<{ relative: string; created: boolean }> {
  const relative = snapshotRelative(artifactId, hash);
  const directory = await assertSafePath(projectRoot, `.revisions/${artifactId}`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = await assertSafePath(projectRoot, relative);
  const temp = await assertSafePath(projectRoot, `.revisions/${artifactId}/.pending-${randomUUID()}`);
  await writeFile(temp, bytes, { flag: 'wx', mode: 0o600, flush: true });
  let created = false;
  try {
    try { await link(temp, target); created = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const info = await lstat(target);
    if (!info.isFile() || info.size !== bytes.length || sha256(await readFile(target)) !== hash) {
      throw new Error('ARTIFACT_REVISION_SNAPSHOT_CONFLICT');
    }
  } catch (error) {
    if (created) await rm(target, { force: true });
    throw error;
  } finally { await rm(temp, { force: true }); }
  return { relative, created };
}

export async function discardUncommittedSnapshots(db: CrewDb, repoRoot: string, projectId: string,
  prepared: PreparedArtifactRevision[]): Promise<void> {
  for (const item of prepared) {
    if (!item.createdSnapshot) continue;
    const referenced = db.raw.prepare(`SELECT 1 FROM artifact_revisions
      WHERE project_id=? AND artifact_id=? AND snapshot_path=? LIMIT 1`).get(projectId, item.artifactId, item.snapshotPath);
    if (referenced) continue;
    const projectRoot = path.join(repoRoot, 'workspace', projectId);
    await rm(await assertSafePath(projectRoot, item.snapshotPath), { force: true });
  }
}

// Run only while holding the project's execution lease, after publication
// journal recovery. A crash can leave snapshots that were linked before the
// SQLite revision rows committed; these files are private but would accumulate.
export async function discardOrphanRevisionSnapshots(db: CrewDb, repoRoot: string, projectId: string,
  declaredArtifactIds: ReadonlySet<string>): Promise<void> {
  if (!safeId.test(projectId)) throw new Error('ARTIFACT_REVISION_ID_INVALID');
  const projectRoot = path.join(repoRoot, 'workspace', projectId);
  try { if (!(await lstat(projectRoot)).isDirectory()) throw new Error('ARTIFACT_REVISION_RECOVERY_PATH_INVALID'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  const revisionsRoot = await assertSafePath(projectRoot, '.revisions');
  try { if (!(await lstat(revisionsRoot)).isDirectory()) throw new Error('ARTIFACT_REVISION_RECOVERY_PATH_INVALID'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  for (const directory of await readdir(revisionsRoot, { withFileTypes: true })) {
    if (!declaredArtifactIds.has(directory.name)) continue;
    if (!safeId.test(directory.name) || !directory.isDirectory()) throw new Error('ARTIFACT_REVISION_RECOVERY_PATH_INVALID');
    const relativeDir = `.revisions/${directory.name}`;
    const artifactDir = await assertSafePath(projectRoot, relativeDir);
    for (const entry of await readdir(artifactDir, { withFileTypes: true })) {
      const match = /^([a-f0-9]{64})\.txt$/.exec(entry.name);
      if (!match) continue;
      const relative = `${relativeDir}/${entry.name}`;
      const referenced = db.raw.prepare(`SELECT 1 FROM artifact_revisions
        WHERE project_id=? AND snapshot_path=? LIMIT 1`).get(projectId, relative);
      if (referenced) continue;
      const file = await assertSafePath(projectRoot, relative);
      const info = await lstat(file);
      if (!entry.isFile() || !info.isFile() || info.size > maxSnapshotBytes ||
        sha256(await readFile(file)) !== match[1]) throw new Error('ARTIFACT_REVISION_RECOVERY_PATH_INVALID');
      await rm(file);
    }
  }
}

export async function prepareArtifactRevisions(input: { projectId: string; node: WorkflowNode; pack: CrewPack;
  workspace: RoleWorkspace; artifacts: Record<string, string>; upstreamHashes: Record<string, string> }):
Promise<PreparedArtifactRevision[]> {
  const { projectId, node, pack, workspace, artifacts, upstreamHashes } = input;
  if (!safeId.test(projectId) || !safeId.test(node.role ?? '')) throw new Error('ARTIFACT_REVISION_ID_INVALID');
  const projectRoot = path.dirname(workspace.artifactsDir);
  const prepared: PreparedArtifactRevision[] = [];
  try {
    for (const artifactId of node.outputs ?? []) {
      const declaration = pack.manifest.artifacts.find((item) => item.id === artifactId);
      const content = artifacts[artifactId];
      if (!declaration || typeof content !== 'string') throw new Error('ARTIFACT_REVISION_OUTPUT_MISSING');
      const bytes = Buffer.from(content, 'utf8');
      if (bytes.length > maxSnapshotBytes) throw new Error('ARTIFACT_REVISION_SIZE_LIMIT');
      const hash = sha256(bytes);
      const published = await readFile(await assertSafePath(workspace.artifactsDir, declaration.path));
      if (sha256(published) !== hash) throw new Error('ARTIFACT_REVISION_PUBLISHED_MISMATCH');
      const snapshot = await writeSnapshot(projectRoot, artifactId, bytes, hash);
      prepared.push({ artifactId, relPath: declaration.path, contentSha256: hash,
        snapshotPath: snapshot.relative, createdSnapshot: snapshot.created,
        upstreamHashes: JSON.stringify(upstreamHashes), createdByAgent: node.role!, triggerReason: `workflow:${node.id}` });
    }
  } catch (error) {
    for (const item of prepared) {
      if (item.createdSnapshot) await rm(await assertSafePath(projectRoot, item.snapshotPath), { force: true });
    }
    throw error;
  }
  return prepared;
}

// Called inside the same SQLite transaction as the step checkpoint and publication key.
export function commitArtifactRevisions(db: CrewDb, projectId: string, prepared: PreparedArtifactRevision[]): void {
  for (const item of prepared) {
    const previous = db.raw.prepare(`SELECT version,content_sha256 FROM artifact_revisions
      WHERE project_id=? AND artifact_id=? ORDER BY version DESC LIMIT 1`).get(projectId, item.artifactId) as
      { version: number; content_sha256: string } | undefined;
    if (previous?.content_sha256 === item.contentSha256) continue;
    const version = (previous?.version ?? 0) + 1;
    db.raw.prepare(`INSERT INTO artifact_revisions
      (project_id,artifact_id,version,rel_path,content_sha256,snapshot_path,upstream_hashes,created_by_agent,trigger_reason,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(projectId, item.artifactId, version, item.relPath, item.contentSha256,
      item.snapshotPath, item.upstreamHashes, item.createdByAgent, item.triggerReason, new Date().toISOString());
    db.emitEvent(projectId, 'artifact_revision_published', { artifactId: item.artifactId, version,
      contentSha256: item.contentSha256 }, `artifact-revision:${projectId}:${item.artifactId}:${version}`);
  }
}

export async function readArtifactRevision(db: CrewDb, repoRoot: string, projectId: string, artifactId: string,
  version: number): Promise<{ artifactId: string; version: number; relPath: string; contentSha256: string; content: string } | undefined> {
  if (!safeId.test(projectId) || !safeId.test(artifactId) || !Number.isSafeInteger(version) || version < 1) return undefined;
  const row = db.raw.prepare(`SELECT rel_path,content_sha256,snapshot_path FROM artifact_revisions
    WHERE project_id=? AND artifact_id=? AND version=?`).get(projectId, artifactId, version) as
    { rel_path: string; content_sha256: string; snapshot_path: string } | undefined;
  if (!row) return undefined;
  if (row.snapshot_path !== snapshotRelative(artifactId, row.content_sha256)) throw new Error('ARTIFACT_REVISION_SNAPSHOT_INVALID');
  try {
    const projectRoot = path.join(repoRoot, 'workspace', projectId);
    const file = await assertSafePath(projectRoot, row.snapshot_path);
    const info = await lstat(file);
    if (!info.isFile() || info.size > maxSnapshotBytes) throw new Error('ARTIFACT_REVISION_SNAPSHOT_INVALID');
    const bytes = await readFile(file);
    if (sha256(bytes) !== row.content_sha256) throw new Error('ARTIFACT_REVISION_SNAPSHOT_INVALID');
    return { artifactId, version, relPath: row.rel_path, contentSha256: row.content_sha256,
      content: bytes.toString('utf8') };
  } catch { throw new Error('ARTIFACT_REVISION_SNAPSHOT_INVALID'); }
}
