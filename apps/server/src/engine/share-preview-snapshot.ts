import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';

const execute = promisify(execFile);
export function previewSnapshotAclPlan(repoRoot: string, snapshot: string, uid: string): Array<[string, string]> {
  if (!/^[1-9]\d{3,4}$/.test(uid) || Number(uid) > 60000 || Number(uid) === process.getuid?.())
    throw new Error('PREVIEW_READER_UID_INVALID');
  const root = path.resolve(repoRoot, 'data', 'pack-snapshots');
  const target = path.resolve(snapshot);
  if (!target.startsWith(root + path.sep)) throw new Error('PREVIEW_SNAPSHOT_SCOPE_INVALID');
  const plan: Array<[string, string]> = [];
  for (let parent = path.dirname(target); ; parent = path.dirname(parent)) {
    plan.push([parent, `u:${uid}:--x`]);
    if (parent === root) break;
  }
  return [...plan.reverse(), [target, `u:${uid}:rX`]];
}

/** Explicit Linux deployment opt-in. Published pack contents are shared, never source drafts or credentials. */
export async function sharePreviewSnapshot(repoRoot: string, snapshot: string): Promise<void> {
  const uid = process.env.CREWOS_PREVIEW_READER_UID;
  if (!uid) return;
  if (process.platform !== 'linux') throw new Error('PREVIEW_READER_REQUIRES_LINUX');
  const plan = previewSnapshotAclPlan(repoRoot, snapshot, uid);
  for (const [target, permission] of plan) {
    await assertSafePath(repoRoot, path.relative(repoRoot, target));
    const recursive = target === path.resolve(snapshot);
    await execute('/usr/bin/setfacl', [...(recursive ? ['--physical', '--recursive'] : []), '--modify', permission, '--', target],
      { timeout: 10_000, maxBuffer: 4096 });
  }
}
