import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

export async function hashPack(root: string): Promise<string> {
  const hash = createHash('sha256');
  async function visit(dir: string): Promise<void> {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`PACK_SYMLINK_FORBIDDEN: ${full}`);
      if (entry.isDirectory()) await visit(full);
      else if (entry.isFile()) {
        hash.update(path.relative(root, full));
        hash.update('\0');
        hash.update(await readFile(full));
        hash.update('\0');
      }
    }
  }
  await visit(root);
  return hash.digest('hex');
}
