#!/usr/bin/env node
// Cold-cut a stopped test resident's project history while retaining runnable team settings.
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { cp, lstat, mkdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync } from 'fflate';
import YAML from 'yaml';
import { CrewDb } from '../dist/apps/server/src/store/db.js';
import { captureSqlitePermissions, restoreSqlitePermissions } from '../dist/apps/server/src/store/sqlite-shared-permissions.js';
import { ChannelConfiguration, channelConfigSnapshot } from '../dist/apps/server/src/gateway/channel-configuration.js';
import { serviceRuntimeCapabilities } from '../dist/apps/server/src/agents/runtime-admission.js';
import { doctorCheckExecution, validatePackAssets } from '../dist/packages/cli/src/doctor.js';
import { allowedPackFile, collectPackFiles, packContentHash, sha256 } from '../dist/packages/cli/src/pack.js';
import { hashPack } from '../dist/packages/protocol/src/hash.js';
import { loadCrewPack, validateCrewDefinition } from '../dist/packages/protocol/src/crew.js';
import { assertSafePath } from '../dist/packages/core-guard/src/access.js';

const fallbackPackId = 'mvp-fullstack-crew'; // feishu-dev.ts's repository default
const teamTables = ['channels', 'channel_config_versions', 'channel_config_changes',
  'feishu_user_identities', 'feishu_role_images', 'crew_packs', 'crewforge_sessions'];
const dataDirs = ['pack-snapshots', 'forge-releases', 'external-runtimes', 'agent-homes',
  'intake', 'archives', 'incidents', 'forge-reports', 'forge-eval-usage', 'forge-eval-diagnostics'];
const digest = (value) => createHash('sha256').update(value).digest('hex');
const identifier = (name) => `"${name.replaceAll('"', '""')}"`;
const exists = async (file) => { try { return await lstat(file); } catch (error) {
  if (error.code === 'ENOENT') return undefined;
  throw error;
} };
const fail = (code, detail = '') => { throw new Error(detail ? `${code}: ${detail}` : code); };

function argumentsFrom(argv) {
  const args = { apply: false, root: process.cwd(), db: 'data/crewos.sqlite' };
  for (let index = 0; index < argv.length; index++) {
    const item = argv[index];
    if (item === '--apply') args.apply = true;
    else if (item === '--help') args.help = true;
    else if (['--root', '--db', '--backup-dir'].includes(item)) {
      const next = argv[++index];
      if (!next || next.startsWith('--')) fail('RESET_ARGUMENT_MISSING', item);
      args[item === '--backup-dir' ? 'backupDir' : item.slice(2)] = next;
    } else fail('RESET_ARGUMENT_UNKNOWN', item);
  }
  return args;
}

function rows(db, name, names) {
  return names.has(name) ? db.prepare(`SELECT * FROM ${identifier(name)}
    ${name === 'crew_packs' ? 'ORDER BY rowid' : ''}`).all() : [];
}

// The service's admitted runtimes decide which legacy names matter in retained text.
// Keep this export as the one source for a later repository guard to consume.
export function retiredRuntimeTerms(admitted) {
  return ['openclaw', 'messages-tool-use', 'acp:'].filter((term) => term === 'acp:'
    ? ![...admitted].some((runtime) => runtime.startsWith(term)) : !admitted.has(term));
}

async function retiredRuntimeMentions(row, admitted) {
  const terms = retiredRuntimeTerms(admitted);
  if (!terms.length) return undefined;
  const files = await collectPackFiles(path.resolve(row.storage_dir));
  const locations = files.filter((file) => file.path === 'crew.yaml'
    || (file.path.startsWith('roles/') && file.path.endsWith('.md')))
    .flatMap((file) => {
      const content = Buffer.from(file.bytes).toString('utf8').toLowerCase();
      const found = terms.filter((term) => content.includes(term));
      return found.length ? [{ file: file.path, terms: found }] : [];
    });
  return locations.length ? { id: row.pack_id, version: row.version, locations } : undefined;
}

function assertChecks(db, label) {
  const foreign = db.prepare('PRAGMA foreign_key_check').all();
  if (foreign.length) fail('RESET_FOREIGN_KEY_CHECK', `${label}: ${foreign.length} violations`);
  const integrity = db.prepare('PRAGMA integrity_check').all();
  if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok')
    fail('RESET_INTEGRITY_CHECK', label);
}

async function safeFile(file, base, maxBytes) {
  await assertSafePath(path.dirname(base), path.join(path.basename(base), path.basename(file)));
  const canonicalBase = await realpath(base);
  const canonicalFile = await realpath(file);
  if (!canonicalFile.startsWith(`${canonicalBase}${path.sep}`)) fail('RESET_PATH_OUTSIDE_ROOT', file);
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes) fail('RESET_FILE_INVALID', file);
  return canonicalFile;
}

async function safeSnapshot(root, row, admitted) {
  let manifest;
  try { manifest = JSON.parse(row.manifest_json); }
  catch { fail('RESET_PACK_MANIFEST_INVALID', row.pack_id); }
  if (!Array.isArray(manifest?.roles) || manifest.roles.some((role) => !admitted.has(role.runtime))
    || manifest.executionMode === 'reference-only') return { skip: 'runtime unavailable' };
  const base = path.join(root, 'data', 'pack-snapshots');
  const stored = path.resolve(row.storage_dir);
  if (!stored.startsWith(`${base}${path.sep}`)) fail('RESET_PACK_STORAGE_INVALID', row.pack_id);
  await assertSafePath(root, path.relative(root, stored));
  const actual = await realpath(stored).catch(() => fail('RESET_PACK_SNAPSHOT_MISSING', row.pack_id));
  if (!actual.startsWith(`${await realpath(base)}${path.sep}`) || !(await lstat(stored)).isDirectory())
    fail('RESET_PACK_STORAGE_INVALID', row.pack_id);
  let pack;
  try { pack = await loadCrewPack(stored); }
  catch { fail('RESET_PACK_SNAPSHOT_INVALID', `${row.pack_id}@${row.version}`); }
  if (pack.manifest.id !== row.pack_id || pack.manifest.version !== row.version ||
    JSON.stringify(pack.manifest) !== JSON.stringify(manifest) || await hashPack(stored) !== row.pack_hash)
    fail('RESET_PACK_SNAPSHOT_MISMATCH', `${row.pack_id}@${row.version}`);
  const execution = doctorCheckExecution(pack, admitted);
  const assets = await validatePackAssets(pack);
  if (!execution.ok || !assets.ok) fail('RESET_PACK_NOT_EXECUTABLE', row.pack_id);
  return { relative: path.relative(root, stored) };
}

async function safePublished(root, row, admitted) {
  if (row.stage !== 'published') return { skip: 'not published' };
  if (!/^[a-z][a-z0-9-]*$/.test(row.pack_id) || !/^[a-f0-9-]{36}$/.test(row.id))
    fail('RESET_FORGE_SESSION_INVALID', row.id);
  let release, trial;
  try { release = JSON.parse(row.release_json); trial = JSON.parse(row.eval_json); }
  catch { fail('RESET_FORGE_RELEASE_INVALID', row.id); }
  const archivePath = path.join(root, 'data', 'forge-releases', `${row.id}.crew.zip`);
  if (release?.archivePath !== archivePath || !/^[a-f0-9]{64}$/.test(release.archiveSha256 ?? '') ||
    !/^[a-f0-9]{64}$/.test(row.pack_hash ?? '') || trial?.packHash !== row.pack_hash)
    fail('RESET_FORGE_RELEASE_INVALID', row.id);
  await safeFile(archivePath, path.join(root, 'data', 'forge-releases'), 10_000_000);
  const bytes = await readFile(archivePath);
  if (sha256(bytes) !== release.archiveSha256) fail('RESET_FORGE_ARCHIVE_HASH', row.id);
  let archive, manifest;
  try {
    archive = unzipSync(bytes);
    manifest = YAML.parse(Buffer.from(archive['crew.yaml']).toString('utf8'));
  } catch { fail('RESET_FORGE_ARCHIVE_INVALID', row.id); }
  if (manifest?.id !== row.pack_id || !Array.isArray(manifest.roles)) fail('RESET_FORGE_ARCHIVE_MISMATCH', row.id);
  if (manifest.roles.some((role) => !admitted.has(role.runtime)) || manifest.executionMode === 'reference-only')
    return { skip: 'runtime unavailable' };
  let workflow, lock;
  try {
    workflow = YAML.parse(Buffer.from(archive['workflow.yaml']).toString('utf8'));
    lock = JSON.parse(Buffer.from(archive['crewpack.lock.json']).toString('utf8'));
    validateCrewDefinition(manifest, workflow);
  } catch { fail('RESET_FORGE_ARCHIVE_INVALID', row.id); }
  if (lock.packContentHash !== row.pack_hash) fail('RESET_FORGE_ARCHIVE_MISMATCH', row.id);
  const files = Object.entries(archive).filter(([name]) => allowedPackFile(name))
    .map(([name, body]) => ({ path: name, bytes: body, sha256: sha256(body) }))
    .sort((a, b) => a.path.localeCompare(b.path, 'en'));
  if (packContentHash(files) !== row.pack_hash || !archive['crewpack.eval.json'] ||
    sha256(archive['crewpack.eval.json']) !== trial.reportSha256)
    fail('RESET_FORGE_ARCHIVE_MISMATCH', row.id);
  return { relative: path.relative(root, archivePath), version: manifest.version };
}

async function canonicalPack(root, id, admitted) {
  if (!/^[a-z][a-z0-9-]*$/.test(id)) return undefined;
  const dir = path.join(root, 'crews', id);
  try {
    const real = await realpath(dir);
    if (real !== dir || !(await lstat(dir)).isDirectory()) return undefined;
    const pack = await loadCrewPack(dir);
    if (pack.manifest.id !== id || !doctorCheckExecution(pack, admitted).ok
      || !(await validatePackAssets(pack)).ok) return undefined;
    const hash = await hashPack(dir);
    return /^[a-f0-9]{64}$/.test(hash) ? { version: pack.manifest.version, hash } : undefined;
  } catch { return undefined; }
}

function pointsToPublished(row, session) {
  if (row.version !== session.version) return false;
  let report;
  try { report = JSON.parse(row.eval_report_json ?? '{}'); } catch { return false; }
  return report?.sessionId === session.id;
}

async function buildPlan(root, dbFile, admitted) {
  const old = new DatabaseSync(dbFile, { readOnly: true });
  try {
    old.exec('PRAGMA query_only=ON; PRAGMA foreign_keys=ON;');
    assertChecks(old, 'old database');
    const names = new Set(old.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all().map((row) => row.name));
    if (!names.has('channels') || !names.has('crew_packs') || !names.has('crewforge_sessions'))
      fail('RESET_OLD_SCHEMA_MISSING');
    const oldCounts = Object.fromEntries([...names].sort().map((name) =>
      [name, Number(old.prepare(`SELECT COUNT(*) AS n FROM ${identifier(name)}`).get().n)]));
    const tableRows = Object.fromEntries(teamTables.map((name) => [name, rows(old, name, names)]));
    const keptPublished = [], skippedPublished = [], releases = new Set();
    for (const row of tableRows.crewforge_sessions) {
      const result = await safePublished(root, row, admitted);
      if (result.skip) skippedPublished.push({ id: row.id, packId: row.pack_id, reason: result.skip });
      else { keptPublished.push({ ...row, reset_version: result.version }); releases.add(result.relative); }
    }
    const sessionsByPack = new Set(tableRows.crewforge_sessions.map((row) => row.pack_id));
    const publishedByPack = new Map();
    for (const session of keptPublished) {
      const group = publishedByPack.get(session.pack_id) ?? [];
      group.push({ id: session.id, version: session.reset_version });
      publishedByPack.set(session.pack_id, group);
    }
    const latestByPack = new Map();
    for (const row of tableRows.crew_packs) latestByPack.set(row.pack_id, row);
    const canonicalByPack = new Map();
    const keptPacks = [], skippedPacks = [], snapshots = new Set(), mentions = [];
    for (const row of tableRows.crew_packs) {
      let reason;
      if (sessionsByPack.has(row.pack_id)) {
        const published = publishedByPack.get(row.pack_id) ?? [];
        if (!published.length) reason = 'publication unavailable';
        else if (latestByPack.get(row.pack_id) !== row
          && !published.some((session) => pointsToPublished(row, session))) reason = 'historical_version';
      } else {
        if (!canonicalByPack.has(row.pack_id))
          canonicalByPack.set(row.pack_id, await canonicalPack(root, row.pack_id, admitted));
        const canonical = canonicalByPack.get(row.pack_id);
        if (!canonical) reason = 'repository pack unavailable';
        else if (row.version !== canonical.version) reason = 'historical_version';
        else if (row.pack_hash !== canonical.hash) reason = 'repository_mismatch';
      }
      if (!reason) {
        const result = await safeSnapshot(root, row, admitted);
        if (result.skip) reason = result.skip;
        else {
          keptPacks.push(row);
          snapshots.add(result.relative);
          const mention = await retiredRuntimeMentions(row, admitted);
          if (mention) mentions.push(mention);
        }
      }
      if (reason) skippedPacks.push({ id: row.pack_id, version: row.version, reason });
    }
    const publishedIds = new Set(keptPublished.map((row) => row.pack_id));
    if (!await canonicalPack(root, fallbackPackId, admitted) || sessionsByPack.has(fallbackPackId))
      fail('RESET_DEFAULT_PACK_UNAVAILABLE', fallbackPackId);
    const fallbacks = [];
    for (const channel of tableRows.channels) {
      const selected = channel.default_pack_id;
      const usable = sessionsByPack.has(selected) ? publishedIds.has(selected)
        : Boolean(await canonicalPack(root, selected, admitted));
      if (!usable) fallbacks.push({ chatId: channel.chat_id, from: selected, to: fallbackPackId });
    }
    return { oldCounts, tableRows, keptPacks, skippedPacks, snapshots: [...snapshots],
      keptPublished, skippedPublished, releases: [...releases], fallbacks, mentions };
  } finally { old.close(); }
}

function checkStopped(dbFile) {
  const targetFiles = [dbFile, `${dbFile}-wal`, `${dbFile}-shm`].filter((file) => existsSync(file));
  const command = process.platform === 'linux' ? 'fuser' : 'lsof';
  const args = command === 'fuser' ? ['-s', ...targetFiles] : ['-t', '--', ...targetFiles];
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error?.code === 'ENOENT') fail('RESET_SERVICE_CHECK_UNAVAILABLE', command);
  if (result.stdout?.trim() || result.status === 0) fail('RESET_DATABASE_IN_USE');
  if (result.error || result.status !== 1) fail('RESET_SERVICE_CHECK_FAILED', result.stderr?.trim());
  if (process.platform === 'linux') {
    const units = spawnSync('systemctl', ['--user', 'is-active', '--quiet',
      'crewos-business.service', 'crewos-admin.service'], { encoding: 'utf8' });
    if (units.status === 0) fail('RESET_SERVICE_ACTIVE');
  }
}

function copyRows(target, table, sourceRows) {
  if (!sourceRows.length) return 0;
  const columns = new Set(target.raw.prepare(`PRAGMA table_info("${table}")`).all().map((row) => row.name));
  const used = Object.keys(sourceRows[0]).filter((name) => columns.has(name));
  if (!used.length) fail('RESET_TABLE_COLUMNS_MISSING', table);
  const query = target.raw.prepare(`INSERT INTO "${table}" (${used.map((name) => `"${name}"`).join(',')})
    VALUES (${used.map(() => '?').join(',')})`);
  for (const row of sourceRows) query.run(...used.map((name) => row[name]));
  return sourceRows.length;
}

async function sameDevice(root, backupDir) {
  let ancestor = path.dirname(backupDir);
  while (!await exists(ancestor)) ancestor = path.dirname(ancestor);
  if ((await stat(root)).dev !== (await stat(ancestor)).dev) fail('RESET_BACKUP_CROSS_DEVICE');
}

async function futureRealpath(target) {
  let ancestor = target;
  const suffix = [];
  while (!await exists(ancestor)) {
    suffix.unshift(path.basename(ancestor));
    ancestor = path.dirname(ancestor);
  }
  return path.resolve(await realpath(ancestor), ...suffix);
}

async function perform(root, dbFile, backupDir, plan) {
  const moved = [];
  let fresh;
  const oldPermissions = captureSqlitePermissions(dbFile);
  const relativeDb = path.relative(root, dbFile);
  const sourcePaths = [relativeDb, `${relativeDb}-wal`, `${relativeDb}-shm`,
    `${relativeDb}-journal`, 'workspace', ...dataDirs.map((name) => `data/${name}`)];
  await mkdir(path.dirname(backupDir), { recursive: true, mode: 0o700 });
  await mkdir(backupDir, { mode: 0o700 });
  try {
    for (const relative of sourcePaths) {
      const source = path.join(root, relative);
      const info = await exists(source);
      if (!info) continue;
      if (info.isSymbolicLink()) fail('RESET_SOURCE_SYMLINK', relative);
      const destination = path.join(backupDir, 'old', relative);
      await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      await rename(source, destination);
      moved.push(relative);
    }
    fresh = new CrewDb(dbFile);
    restoreSqlitePermissions(dbFile, oldPermissions);
    new ChannelConfiguration(fresh, null, { allowedChatIds: new Set(), adminUnionIds: new Set() });
    const migrated = {};
    fresh.transaction(() => {
      for (const name of teamTables) {
        const source = name === 'crew_packs' ? plan.keptPacks
          : name === 'crewforge_sessions' ? plan.keptPublished : plan.tableRows[name];
        migrated[name] = copyRows(fresh, name, source);
      }
      for (const fallback of plan.fallbacks) {
        const before = channelConfigSnapshot(fresh, fallback.chatId);
        fresh.raw.prepare('UPDATE channels SET default_pack_id=? WHERE chat_id=?')
          .run(fallback.to, fallback.chatId);
        fresh.raw.prepare(`INSERT INTO channel_config_versions(chat_id,version) VALUES(?,?)
          ON CONFLICT(chat_id) DO UPDATE SET version=excluded.version`)
          .run(fallback.chatId, before.version + 1);
        const after = channelConfigSnapshot(fresh, fallback.chatId);
        const requestId = `resident-db-reset:${randomUUID()}`;
        fresh.raw.prepare(`INSERT INTO channel_config_changes
          (request_id,chat_id,actor_union_id,payload_sha256,previous_json,result_json,created_at)
          VALUES(?,?,?,?,?,?,?)`).run(requestId, fallback.chatId, 'resident-db-reset',
            digest(JSON.stringify([before, after])), JSON.stringify(before), JSON.stringify(after), new Date().toISOString());
        migrated.channel_config_changes++;
      }
    });
    for (const relative of plan.snapshots) {
      const source = path.join(backupDir, 'old', relative), destination = path.join(root, relative);
      await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      await cp(source, destination, { recursive: true, errorOnExist: true, force: false });
      const registered = plan.keptPacks.find((row) => path.relative(root, path.resolve(row.storage_dir)) === relative);
      if (await hashPack(destination) !== registered.pack_hash) fail('RESET_COPIED_SNAPSHOT_MISMATCH', relative);
    }
    for (const relative of plan.releases) {
      const source = path.join(backupDir, 'old', relative), destination = path.join(root, relative);
      await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      await cp(source, destination, { errorOnExist: true, force: false });
      const published = plan.keptPublished.find((row) => path.join('data', 'forge-releases', `${row.id}.crew.zip`) === relative);
      if (sha256(await readFile(destination)) !== JSON.parse(published.release_json).archiveSha256)
        fail('RESET_COPIED_ARCHIVE_MISMATCH', relative);
    }
    assertChecks(fresh.raw, 'new database');
    for (const [name, count] of Object.entries(plan.oldCounts)) {
      if (teamTables.includes(name)) continue;
      if (Number(fresh.raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name=?").get(name).n) &&
        Number(fresh.raw.prepare(`SELECT COUNT(*) AS n FROM ${identifier(name)}`).get().n)) fail('RESET_HISTORY_NOT_EMPTY', name);
    }
    fresh.close(); fresh = undefined;
    restoreSqlitePermissions(dbFile, oldPermissions);
    return { migrated, moved };
  } catch (error) {
    if (fresh) { fresh.close(); fresh = undefined; }
    const cleanup = moved.includes(relativeDb) ? [relativeDb, `${relativeDb}-wal`, `${relativeDb}-shm`, `${relativeDb}-journal`] : [];
    for (const directory of ['data/pack-snapshots', 'data/forge-releases']) {
      if (moved.includes(directory)) cleanup.push(directory);
    }
    for (const relative of cleanup) {
      await rm(path.join(root, relative), { recursive: true, force: true });
    }
    const restoreErrors = [];
    for (const relative of [...moved].reverse()) {
      try { await rename(path.join(backupDir, 'old', relative), path.join(root, relative)); }
      catch (restoreError) { restoreErrors.push(`${relative}: ${restoreError.message}`); }
    }
    if (restoreErrors.length) fail('RESET_RESTORE_FAILED', `${backupDir}; ${restoreErrors.join('; ')}; original: ${error.message}`);
    throw error;
  }
}

export async function runResidentDbReset(argv = process.argv.slice(2)) {
  const args = argumentsFrom(argv);
  if (args.help) {
    console.log('Usage: npm run db:reset -- [--root PATH] [--db data/crewos.sqlite] [--backup-dir PATH] [--apply]');
    return;
  }
  const root = await realpath(path.resolve(args.root));
  const dbFile = path.resolve(root, args.db);
  const relativeDb = path.relative(root, dbFile);
  if (!relativeDb.startsWith(`data${path.sep}`) || relativeDb.includes(`..${path.sep}`) ||
    relativeDb.startsWith(`data${path.sep}model-gateway${path.sep}`)) fail('RESET_DB_PATH_INVALID', dbFile);
  await assertSafePath(root, relativeDb);
  if (!(await lstat(dbFile)).isFile()) fail('RESET_DB_FILE_INVALID', dbFile);
  const requestedBackup = path.resolve(args.backupDir ?? path.join(path.dirname(root), 'crewos-cold-backups',
    `resident-db-reset-${new Date().toISOString().replaceAll(':', '-')}`));
  const backupDir = await futureRealpath(requestedBackup);
  if (!path.relative(root, backupDir).startsWith('..') || await exists(requestedBackup))
    fail('RESET_BACKUP_PATH_INVALID', backupDir);
  await sameDevice(root, backupDir);
  // Cold reset only retains data; startup separately preflights the Pi gateway.
  const admitted = new Set([...serviceRuntimeCapabilities(), 'pi']);
  const plan = await buildPlan(root, dbFile, admitted);
  checkStopped(dbFile);
  let result;
  if (args.apply) {
    try { result = await perform(root, dbFile, backupDir, plan); }
    catch (error) { fail('RESET_APPLY_FAILED', `${error.message}; cold backup: ${backupDir}`); }
  }
  const migrated = result?.migrated ?? Object.fromEntries(teamTables.map((name) => [name,
    name === 'crew_packs' ? plan.keptPacks.length : name === 'crewforge_sessions' ? plan.keptPublished.length
      : plan.tableRows[name].length + (name === 'channel_config_changes' ? plan.fallbacks.length : 0)]));
  const skipped = Object.fromEntries(Object.entries(plan.oldCounts).map(([name, count]) =>
    [name, count - (name === 'crew_packs' ? plan.keptPacks.length
      : name === 'crewforge_sessions' ? plan.keptPublished.length
        : teamTables.includes(name) ? plan.tableRows[name].length : 0)]));
  console.log(JSON.stringify({ mode: args.apply ? 'applied' : 'dry-run', db: dbFile, coldBackup: backupDir,
    admittedRuntimes: [...admitted].sort(), oldCounts: plan.oldCounts, migrated, skipped,
    skippedPacks: plan.skippedPacks, skippedPublished: plan.skippedPublished, defaultPackFallbacks: plan.fallbacks,
    retiredRuntimeMentions: plan.mentions,
    snapshots: plan.snapshots, releases: plan.releases, moved: result?.moved ?? [] }, null, 2));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runResidentDbReset().catch((error) => { console.error(`Resident DB reset failed: ${error.message}`); process.exitCode = 1; });
}
