import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';

/** Exact files inside a private attempt only. Read permission for the
 * subordinate container UID must not depend on the parent's process umask. */
export async function stageAcpReadonlyText(root: string, relative: string, content: string,
  mode: 0o444 | 0o644): Promise<{ file: string; sha256: string }> {
  if (typeof constants.O_NOFOLLOW !== 'number' || typeof constants.O_NONBLOCK !== 'number') {
    throw new Error('ACP_READONLY_NOFOLLOW_UNAVAILABLE');
  }
  const parent = await lstat(root);
  if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== process.getuid?.()
    || parent.mode & 0o077 || await realpath(root) !== root) throw new Error('ACP_READONLY_STAGE_UNSAFE');
  if (![0o444, 0o644].includes(mode) || typeof content !== 'string' || Buffer.byteLength(content) > 60_000
    || !relative || path.isAbsolute(relative) || /[\\\x00-\x1f\x7f]/.test(relative)
    || relative.split('/').some(p => !p || p === '.' || p === '..')) throw new Error('ACP_READONLY_STAGE_INVALID');
  const file = await assertSafePath(root, relative); const bytes = Buffer.from(content, 'utf8');
  const handle = await open(file, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL
    | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const created = await handle.stat();
    if (!created.isFile() || created.nlink !== 1 || created.uid !== process.getuid?.()) throw new Error('ACP_READONLY_STAGE_INVALID');
    await handle.writeFile(bytes); await handle.chmod(mode); await handle.sync();
    const written = await handle.stat(); const buffer = Buffer.alloc(bytes.length + 1); let size = 0;
    while (size < buffer.length) {
      const chunk = await handle.read(buffer, size, buffer.length - size, size);
      if (!chunk.bytesRead) break;
      size += chunk.bytesRead;
    }
    const after = await handle.stat(); const current = await lstat(await assertSafePath(root, relative));
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (!after.isFile() || !current.isFile() || after.nlink !== 1 || current.nlink !== 1
      || created.dev !== after.dev || created.ino !== after.ino || created.dev !== current.dev || created.ino !== current.ino
      || after.uid !== created.uid || current.uid !== created.uid || size !== bytes.length
      || after.size !== size || current.size !== size || written.mtimeMs !== after.mtimeMs || written.ctimeMs !== after.ctimeMs
      || after.mtimeMs !== current.mtimeMs || after.ctimeMs !== current.ctimeMs
      || (after.mode & 0o7777) !== mode || (current.mode & 0o7777) !== mode
      || createHash('sha256').update(buffer.subarray(0, size)).digest('hex') !== sha256) throw new Error('ACP_READONLY_STAGE_INVALID');
    return {file, sha256};
  } finally { await handle.close(); }
}
