import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync } from 'node:fs';

type AclResult = { status: number | null; stdout: string; stderr: string; error?: Error };
type AclCommand = (command: string, args: string[], input?: string) => AclResult;
export type SqliteAclOptions = { platform?: NodeJS.Platform; command?: AclCommand };
export type SqlitePermissions = { mode: number; accessAcl?: string };

const nativeCommand: AclCommand = (command, args, input) => {
  const result = spawnSync(command, args, { encoding: 'utf8', input });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '',
    error: result.error };
};

function accessAcl(file: string, options: SqliteAclOptions, allowMissingTool = false): string | undefined {
  const result = (options.command ?? nativeCommand)('getfacl', ['-acEn', '--', file]);
  if (allowMissingTool && (result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return undefined;
  if (result.error || result.status !== 0)
    throw new Error(`SQLITE_ACL_READ_FAILED: ${file}: ${result.error?.message ?? result.stderr.trim()}`);
  return result.stdout;
}

function entries(acl: string): Map<string, string> {
  const parsed = new Map<string, string>();
  for (const raw of acl.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const match = /^(user|group|mask|other):([^:]*):([r-][w-][x-])$/.exec(line);
    if (!match) throw new Error(`SQLITE_ACL_INVALID: ${line}`);
    const [, kind, name, permissions] = match;
    const key = `${kind}:${name}`;
    if (parsed.has(key)) throw new Error(`SQLITE_ACL_INVALID: duplicate ${key}`);
    parsed.set(key, permissions!);
  }
  for (const required of ['user:', 'group:', 'other:']) {
    if (!parsed.has(required)) throw new Error(`SQLITE_ACL_INVALID: missing ${required}`);
  }
  return parsed;
}

function effectiveReadWrite(permissions: string, mask: string): boolean {
  return permissions.includes('r') && permissions.includes('w') && mask.includes('r') && mask.includes('w');
}

function verifyAccessAcl(file: string, expected: string, options: SqliteAclOptions): void {
  const oldEntries = entries(expected);
  const currentEntries = entries(accessAcl(file, options)!);
  const oldMask = oldEntries.get('mask:') ?? 'rwx';
  const currentMask = currentEntries.get('mask:') ?? 'rwx';
  for (const [key, permissions] of oldEntries) {
    if (!/^(user|group):[^:]+$/.test(key) || !effectiveReadWrite(permissions, oldMask)) continue;
    if (!effectiveReadWrite(currentEntries.get(key) ?? '---', currentMask))
      throw new Error(`SQLITE_ACL_WRITE_LOST: ${file}: ${key}`);
  }
  if (oldEntries.size !== currentEntries.size || [...oldEntries].some(([key, value]) => currentEntries.get(key) !== value))
    throw new Error(`SQLITE_ACL_MISMATCH: ${file}`);
}

function regularFile(file: string): boolean {
  if (!existsSync(file)) return false;
  const info = lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`SQLITE_ACL_FILE_INVALID: ${file}`);
  return true;
}

export function captureSqlitePermissions(file: string, options: SqliteAclOptions = {}): SqlitePermissions {
  if (!regularFile(file)) throw new Error(`SQLITE_ACL_FILE_MISSING: ${file}`);
  const mode = lstatSync(file).mode & 0o7777;
  if ((options.platform ?? process.platform) !== 'linux') return { mode };
  const acl = accessAcl(file, options)!;
  entries(acl);
  return { mode, accessAcl: acl };
}

function restoreFile(file: string, permissions: SqlitePermissions, options: SqliteAclOptions): void {
  chmodSync(file, permissions.mode);
  if (permissions.accessAcl === undefined) return;
  const result = (options.command ?? nativeCommand)('setfacl', ['-n', '--set-file=-', '--', file], permissions.accessAcl);
  if (result.error || result.status !== 0)
    throw new Error(`SQLITE_ACL_WRITE_FAILED: ${file}: ${result.error?.message ?? result.stderr.trim()}`);
  verifyAccessAcl(file, permissions.accessAcl, options);
  if ((lstatSync(file).mode & 0o7777) !== permissions.mode)
    throw new Error(`SQLITE_ACL_MODE_MISMATCH: ${file}`);
}

export function restoreSqlitePermissions(file: string, permissions: SqlitePermissions,
  options: SqliteAclOptions = {}): void {
  for (const target of [file, `${file}-wal`, `${file}-shm`]) {
    if (regularFile(target)) restoreFile(target, permissions, options);
  }
}

// SQLite removes WAL/SHM on the last close and recreates them under the directory default ACL.
export function alignSqliteWalPermissions(file: string, options: SqliteAclOptions = {}): void {
  if ((options.platform ?? process.platform) !== 'linux' || !regularFile(file)) return;
  const acl = accessAcl(file, options, true);
  if (acl === undefined) return; // Small runtime images need no ACL utilities when files are already usable.
  const expected = entries(acl);
  if (![...expected.keys()].some((key) => /^(user|group):[^:]+$/.test(key))) return;
  const permissions = { mode: lstatSync(file).mode & 0o7777, accessAcl: acl };
  for (const suffix of ['-wal', '-shm']) {
    const target = `${file}${suffix}`;
    if (!regularFile(target)) continue;
    const actual = entries(accessAcl(target, options)!);
    if ((lstatSync(target).mode & 0o7777) !== permissions.mode || actual.size !== expected.size
      || [...expected].some(([key, value]) => actual.get(key) !== value)) restoreFile(target, permissions, options);
  }
}
