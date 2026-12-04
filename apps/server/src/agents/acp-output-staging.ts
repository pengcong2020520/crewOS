import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';

/** New private attempt outputs only. The parent owns the inode, while the
 * isolated subordinate UID needs write access regardless of the host umask. */
export async function stageAcpOutput(root: string, relative: string, content: string): Promise<void> {
  if (typeof constants.O_NOFOLLOW !== 'number' || typeof constants.O_NONBLOCK !== 'number') {
    throw new Error('ACP_OUTPUT_STAGE_NOFOLLOW_UNAVAILABLE');
  }
  const target = await assertSafePath(root, relative);
  const handle = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL
    | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const created = await handle.stat();
    if (!created.isFile() || created.nlink !== 1) throw new Error('ACP_OUTPUT_STAGE_INVALID');
    await handle.writeFile(content, 'utf8');
    // Creation modes are masked by umask; fchmod is applied to this exact fd.
    await handle.chmod(0o666);
    await handle.sync();
    const after = await handle.stat();
    const current = await lstat(await assertSafePath(root, relative));
    if (!after.isFile() || !current.isFile() || after.nlink !== 1 || current.nlink !== 1
      || created.dev !== after.dev || created.ino !== after.ino || created.dev !== current.dev || created.ino !== current.ino
      || after.size !== Buffer.byteLength(content, 'utf8') || current.size !== after.size
      || (after.mode & 0o7777) !== 0o666 || (current.mode & 0o7777) !== 0o666) throw new Error('ACP_OUTPUT_STAGE_INVALID');
  } finally { await handle.close(); }
}
