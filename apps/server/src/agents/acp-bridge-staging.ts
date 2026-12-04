import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';

export interface AcpStagedBridge { file: string; sha256: string }
const maxBridgeBytes = 64 * 1024;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
async function readBounded(handle: FileHandle): Promise<Buffer> {
  const buffer = Buffer.alloc(maxBridgeBytes + 1); let size = 0;
  while (size < buffer.length) {
    const result = await handle.read(buffer, size, buffer.length - size, size);
    if (!result.bytesRead) break;
    size += result.bytesRead;
  }
  if (!size || size > maxBridgeBytes) throw new Error('ACP_BRIDGE_SOURCE_INVALID');
  return buffer.subarray(0, size);
}

/** Only this private copy becomes readable to the subordinate container UID.
 * The installed trusted source and every host ancestor retain their permissions. */
export async function stageAcpBridge(stage: string, source: string): Promise<AcpStagedBridge> {
  if (typeof constants.O_NOFOLLOW !== 'number' || typeof constants.O_NONBLOCK !== 'number') {
    throw new Error('ACP_BRIDGE_NOFOLLOW_UNAVAILABLE');
  }
  const parent = await lstat(stage);
  if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== process.getuid?.()
    || parent.mode & 0o077 || await realpath(stage) !== stage) throw new Error('ACP_BRIDGE_STAGE_UNSAFE');
  if (!path.isAbsolute(source) || /[\x00-\x1f\x7f]/.test(source) || await realpath(source) !== source) {
    throw new Error('ACP_BRIDGE_SOURCE_INVALID');
  }
  const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    const before = await input.stat();
    if (!before.isFile() || before.nlink !== 1 || before.uid !== process.getuid?.() || before.mode & 0o022
      || !before.size || before.size > maxBridgeBytes) throw new Error('ACP_BRIDGE_SOURCE_INVALID');
    bytes = await readBounded(input);
    const after = await input.stat(); const current = await lstat(source);
    if (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1 || after.nlink !== 1
      || before.dev !== after.dev || before.ino !== after.ino || before.dev !== current.dev || before.ino !== current.ino
      || before.size !== bytes.length || after.size !== before.size || current.size !== before.size
      || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs
      || before.mtimeMs !== current.mtimeMs || before.ctimeMs !== current.ctimeMs
      || await realpath(source) !== source) throw new Error('ACP_BRIDGE_SOURCE_CHANGED');
  } finally { await input.close(); }
  const file = await assertSafePath(stage, 'acp-bridge.mjs');
  const output = await open(file, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL
    | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const created = await output.stat();
    if (!created.isFile() || created.nlink !== 1) throw new Error('ACP_BRIDGE_COPY_INVALID');
    await output.writeFile(bytes); await output.chmod(0o444); await output.sync();
    const copied = await readBounded(output); const after = await output.stat();
    const current = await lstat(await assertSafePath(stage, 'acp-bridge.mjs'));
    if (!after.isFile() || !current.isFile() || after.nlink !== 1 || current.nlink !== 1
      || created.dev !== after.dev || created.ino !== after.ino || created.dev !== current.dev || created.ino !== current.ino
      || after.size !== bytes.length || current.size !== bytes.length
      || (after.mode & 0o7777) !== 0o444 || (current.mode & 0o7777) !== 0o444
      || hash(copied) !== hash(bytes)) throw new Error('ACP_BRIDGE_COPY_INVALID');
    return { file, sha256: hash(bytes) };
  } finally { await output.close(); }
}
