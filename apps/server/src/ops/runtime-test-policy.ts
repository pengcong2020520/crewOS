import { lstat, stat } from 'node:fs/promises';
import path from 'node:path';

export interface RuntimeTestPolicy {
  chatId: string;
  availableRuntimes: ReadonlySet<string>;
}

async function maybeStat(file: string) {
  try { return await stat(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

export async function resolveRuntimeTestPolicy(env: NodeJS.ProcessEnv, repoRoot: string,
  allowedChatIds: string[], availableRuntimes: ReadonlySet<string>): Promise<RuntimeTestPolicy | undefined> {
  const mode = env.CREWOS_RUNTIME_TEST_MODE;
  if (!mode) return undefined;
  if (mode !== '1') throw new Error('RUNTIME_TEST_MODE_INVALID');
  const chatId = env.CREWOS_RUNTIME_TEST_CHAT_ID?.trim();
  if (!chatId || allowedChatIds.length !== 1 || allowedChatIds[0] !== chatId) {
    throw new Error('RUNTIME_TEST_CHAT_SCOPE_INVALID');
  }
  if (![...availableRuntimes].some((id) => id !== 'messages-tool-use')) throw new Error('RUNTIME_TEST_ADAPTER_MISSING');
  const configuredDb = env.CREWOS_DB_PATH?.trim();
  if (!configuredDb) throw new Error('RUNTIME_TEST_DB_REQUIRED');
  const dbPath = path.resolve(repoRoot, configuredDb);
  const dataDir = path.resolve(repoRoot, 'data');
  if (path.dirname(dbPath) !== dataDir || dbPath === path.join(dataDir, 'crewos.sqlite')) {
    throw new Error('RUNTIME_TEST_DB_SCOPE_INVALID');
  }
  const dataInfo = await lstat(dataDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new Error('RUNTIME_TEST_DATA_DIR_MISSING');
    throw error;
  });
  if (!dataInfo.isDirectory() || dataInfo.isSymbolicLink()) throw new Error('RUNTIME_TEST_DATA_DIR_INVALID');
  try { if ((await lstat(dbPath)).isSymbolicLink()) throw new Error('RUNTIME_TEST_DB_SYMLINK_FORBIDDEN'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const [testDb, mainDb] = await Promise.all([maybeStat(dbPath), maybeStat(path.join(dataDir, 'crewos.sqlite'))]);
  if (testDb && mainDb && testDb.dev === mainDb.dev && testDb.ino === mainDb.ino) {
    throw new Error('RUNTIME_TEST_DB_ALIASES_MAIN');
  }
  return { chatId, availableRuntimes };
}
