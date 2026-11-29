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
export async function prepareRoleWorkspace(root: string, packId: string, projectId: string, roleId: string): Promise<RoleWorkspace> {
  [packId, projectId, roleId].forEach(assertId);
  const templateDir = path.join(root, 'crews', packId, 'roles', roleId);
  const homeDir = path.join(root, 'data', 'agent-homes', packId, roleId);
  const scratchDir = path.join(root, 'workspace', projectId, 'roles', roleId, 'scratch');
  const artifactsDir = path.join(root, 'workspace', projectId, 'artifacts');
  await Promise.all([mkdir(homeDir, { recursive: true }), mkdir(scratchDir, { recursive: true }), mkdir(artifactsDir, { recursive: true })]);
  await realpath(templateDir);
  return { templateDir, homeDir, scratchDir, artifactsDir };
}
