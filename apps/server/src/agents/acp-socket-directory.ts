import { chmod, lstat, mkdtemp, readdir, realpath, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';

export interface AcpSocketDirectory {
  readonly directory: string;
  readonly socketPath: string;
  /** False preserves the directory; uncertainty is never a cleanup permit. */
  cleanup(state: { brokerClosed: boolean; containerClean: boolean }): Promise<boolean>;
}

/** Host-only primitive, exported for isolated filesystem tests. Production uses
 * createAcpSocketDirectory, whose parent is fixed rather than caller supplied. */
export async function createPrivateAcpSocketDirectory(parent: string, uid: number): Promise<AcpSocketDirectory> {
  if (!Number.isSafeInteger(uid) || uid <= 0 || !path.isAbsolute(parent)) throw new Error('ACP_SOCKET_RUNTIME_UNSAFE');
  let runtime;
  try { runtime = await lstat(parent); }
  catch { throw new Error('ACP_SOCKET_RUNTIME_UNAVAILABLE'); }
  if (!runtime.isDirectory() || runtime.isSymbolicLink() || runtime.uid !== uid
    || (runtime.mode & 0o7777) !== 0o700 || await realpath(parent) !== parent) throw new Error('ACP_SOCKET_RUNTIME_UNSAFE');
  if (Buffer.byteLength(path.join(parent, 'crewos-acp-XXXXXX', 'broker.sock'), 'utf8') >= 108) throw new Error('ACP_SOCKET_PATH_TOO_LONG');
  const directory = await mkdtemp(path.join(parent, 'crewos-acp-'));
  await chmod(directory, 0o700);
  const created = await lstat(directory);
  const current = await lstat(parent);
  if (!created.isDirectory() || created.isSymbolicLink() || created.uid !== uid || (created.mode & 0o7777) !== 0o700
    || await realpath(directory) !== directory || runtime.dev !== current.dev || runtime.ino !== current.ino
    || current.uid !== uid || (current.mode & 0o7777) !== 0o700) throw new Error('ACP_SOCKET_DIRECTORY_UNSAFE');
  const socketPath = path.join(directory, 'broker.sock');
  let removed = false;
  return {
    directory, socketPath,
    async cleanup(state) {
      if (removed) return true;
      if (!state.brokerClosed || !state.containerClean) return false;
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== uid || (info.mode & 0o7777) !== 0o700
        || info.dev !== created.dev || info.ino !== created.ino || await realpath(directory) !== directory) throw new Error('ACP_SOCKET_DIRECTORY_UNSAFE');
      const entries = await readdir(directory);
      if (entries.some(name => name !== 'broker.sock')) throw new Error('ACP_SOCKET_DIRECTORY_UNSAFE');
      if (entries.length) {
        const socket = await lstat(socketPath);
        if (!socket.isSocket() || socket.isSymbolicLink() || socket.uid !== uid) throw new Error('ACP_SOCKET_DIRECTORY_UNSAFE');
        await unlink(socketPath);
      }
      // No recursive removal: unrelated files or a replacement make this fail.
      await rmdir(directory); removed = true; return true;
    },
  };
}

export async function createAcpSocketDirectory(): Promise<AcpSocketDirectory> {
  const uid = process.getuid?.();
  if (process.platform !== 'linux' || !uid) throw new Error('ACP_SOCKET_LINUX_USER_REQUIRED');
  return createPrivateAcpSocketDirectory(`/run/user/${uid}`, uid);
}
