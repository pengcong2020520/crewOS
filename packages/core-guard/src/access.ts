import { mkdir, lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

const safeId = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
function assertId(value: string): void {
  if (!safeId.test(value)) throw new Error(`UNSAFE_ID: ${value}`);
}
function inside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + path.sep);
}

// Reject symlinks in every existing ancestor. The app guard is useful even when the
// runner later mounts the same directories into containers with OS-level isolation.
export async function assertSafePath(root: string, rel: string): Promise<string> {
  if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).some((part) => part === '..' || part === '.')) {
    throw new Error(`UNSAFE_PATH: ${rel}`);
  }
  if ((await lstat(root)).isSymbolicLink()) throw new Error(`SYMLINK_ROOT: ${root}`);
  const rootReal = await realpath(root);
  const target = path.resolve(rootReal, rel);
  if (!inside(rootReal, target) || target === rootReal) throw new Error(`UNSAFE_PATH: ${rel}`);
  let cursor = rootReal;
  for (const segment of path.relative(rootReal, target).split(path.sep)) {
    cursor = path.join(cursor, segment);
    try {
      const stat = await lstat(cursor);
      if (stat.isSymbolicLink()) throw new Error(`SYMLINK_PATH: ${cursor}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return target;
}

export interface RoleWorkspace { templateDir: string; homeDir: string; scratchDir: string; artifactsDir: string }
export function roleAllowsArtifact(dirs: string[], relativePath: string): boolean {
  return dirs.some((dir) => {
    const normalized = dir.replaceAll('\\', '/').replace(/^artifacts\//, '').replace(/\/$/, '');
    return relativePath === normalized || relativePath.startsWith(normalized + '/');
  });
}
async function assertNoSymlinkAncestors(root: string, relative: string): Promise<void> {
  let cursor = root;
  for (const part of relative.split(path.sep)) {
    cursor = path.join(cursor, part);
    try {
      if ((await lstat(cursor)).isSymbolicLink()) throw new Error(`SYMLINK_PATH: ${cursor}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}
export async function prepareRoleWorkspace(root: string, packId: string, projectId: string, roleId: string, packDir?: string): Promise<RoleWorkspace> {
  [packId, projectId, roleId].forEach(assertId);
  const rootReal = await realpath(root);
  const templateRel = path.join('crews', packId, 'roles', roleId);
  const homeRel = path.join('data', 'agent-homes', packId, roleId);
  const scratchRel = path.join('workspace', projectId, 'roles', roleId, 'scratch');
  const artifactsRel = path.join('workspace', projectId, 'artifacts');
  await Promise.all([homeRel, scratchRel, artifactsRel].map((rel) => assertNoSymlinkAncestors(rootReal, rel)));
  if (!packDir) await assertNoSymlinkAncestors(rootReal, templateRel);
  const templateDir = packDir
    ? await assertSafePath(packDir, path.join('roles', roleId))
    : path.join(rootReal, templateRel);
  const homeDir = path.join(rootReal, homeRel);
  const scratchDir = path.join(rootReal, scratchRel);
  const artifactsDir = path.join(rootReal, artifactsRel);
  await Promise.all([mkdir(homeDir, { recursive: true }), mkdir(scratchDir, { recursive: true }), mkdir(artifactsDir, { recursive: true })]);
  await realpath(templateDir);
  return { templateDir, homeDir, scratchDir, artifactsDir };
}
