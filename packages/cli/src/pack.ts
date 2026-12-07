import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { zipSync, strToU8, type Zippable } from 'fflate';
import { loadCrewPack } from '../../protocol/src/crew.js';
import { validatePackAssets } from './doctor.js';

// ZIP stores local DOS time, so construct the same local date in every timezone.
const stamp = new Date(1980, 0, 2, 12, 0, 0);
export function sha256(bytes: Uint8Array): string { return createHash('sha256').update(bytes).digest('hex'); }

export function allowedPackFile(rel: string): boolean {
  return rel === 'crew.yaml' || rel === 'workflow.yaml'
    || /^evals\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.ya?ml$/.test(rel)
    || /^roles\/[a-z][a-z0-9-]*\/(?:IDENTITY\.md|SOUL\.md|AGENTS\.md|skills\/[a-z][a-z0-9-]*\/(?:SKILL\.md|references\/[a-z0-9][a-z0-9-]*\.md)|wiki\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.md|avatars\/[a-zA-Z0-9_-]+\.(?:png|svg))$/.test(rel);
}

export interface PackDraftResult { outputPath: string; fileCount: number; archiveSha256: string; evalPassed: false }
export interface PackFile { path: string; bytes: Uint8Array; sha256: string }

export async function collectPackFiles(packDir: string): Promise<PackFile[]> {
  const files: PackFile[] = [];
  async function visit(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`PACK_SYMLINK_FORBIDDEN: ${full}`);
      if (entry.isDirectory()) await visit(full);
      else if (entry.isFile()) {
        const rel = path.relative(packDir, full).split(path.sep).join('/');
        if (!allowedPackFile(rel)) continue;
        const bytes = await readFile(full);
        files.push({ path: rel, bytes, sha256: sha256(bytes) });
      }
    }
  }
  await visit(packDir);
  files.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  return files;
}

export function packContentHash(files: PackFile[]): string {
  return sha256(Buffer.from(JSON.stringify(files.map((file) => ({ path: file.path, size: file.bytes.length, sha256: file.sha256 })))));
}

export function buildPackArchive(files: PackFile[], lock: object, extra: Record<string, Uint8Array> = {}): Uint8Array {
  const zipFiles: Zippable = {};
  for (const file of files) zipFiles[file.path] = [file.bytes, { mtime: stamp, level: 0 }];
  for (const [name, bytes] of Object.entries(extra)) zipFiles[name] = [bytes, { mtime: stamp, level: 0 }];
  zipFiles['crewpack.lock.json'] = [strToU8(JSON.stringify(lock, null, 2) + '\n'), { mtime: stamp, level: 0 }];
  return zipSync(zipFiles, { level: 0, mtime: stamp });
}

// Draft export is deterministic and aggressively whitelisted. A formal release
// uses packRelease, which verifies a signed real-provider report before packaging.
export async function packDraft(packDir: string, outputPath: string): Promise<PackDraftResult> {
  const pack = await loadCrewPack(packDir);
  const assets = await validatePackAssets(pack);
  if (!assets.ok) throw new Error(`PACK_ASSETS_INVALID: ${assets.issues.join('; ')}`);
  const files = await collectPackFiles(pack.dir);
  const lock = {
    schemaVersion: 1,
    packId: pack.manifest.id,
    version: pack.manifest.version,
    evalPassed: false,
    files: files.map(({ path: filePath, bytes, sha256: digest }) => ({ path: filePath, size: bytes.length, sha256: digest })),
  };
  const archive = buildPackArchive(files, lock);
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, archive);
  return { outputPath, fileCount: files.length, archiveSha256: sha256(archive), evalPassed: false };
}
