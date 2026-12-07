import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { chmod, cp, mkdtemp, readFile, realpath, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { CrewDb } from '../apps/server/src/store/db.js';
import { alignSqliteWalPermissions, captureSqlitePermissions, restoreSqlitePermissions,
  type SqliteAclOptions } from '../apps/server/src/store/sqlite-shared-permissions.js';
import { PackRuntimeRegistry } from '../apps/server/src/engine/pack-runtime-registry.js';
import { ChannelConfiguration } from '../apps/server/src/gateway/channel-configuration.js';
import { startConsoleServer } from '../apps/server/src/web/console-server.js';
import { readProjectBillingSnapshot } from '../apps/server/src/web/project-billing.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { buildPackArchive, collectPackFiles, packContentHash, sha256 } from '../packages/cli/src/pack.js';
import { packRelease } from '../packages/cli/src/release.js';
import { runPackHarness } from '../packages/cli/src/pack-harness.js';
import { evaluationScope, packEvalPrompt, type EvalReport } from '../packages/cli/src/eval.js';
import YAML from 'yaml';

const repoRoot = path.resolve('.');
const cli = path.join(repoRoot, 'scripts', 'resident-db-reset.mjs');
const at = '2026-12-05T00:00:00.000Z';
const run = (root: string, backup: string, apply = false) => spawnSync(process.execPath,
  [cli, '--root', root, '--backup-dir', backup, ...(apply ? ['--apply'] : [])],
  { cwd: repoRoot, encoding: 'utf8', timeout: 30_000, maxBuffer: 1_000_000 });

test('POSIX ACL unit substitute preserves effective named write and repairs recreated sidecars', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crewos-acl-unit-'));
  const file = path.join(root, 'old.sqlite');
  const replacement = path.join(root, 'replacement.sqlite');
  const goodAcl = 'user::rw-\nuser:65534:rw-\ngroup::r--\nmask::rw-\nother::r--\n';
  const readonlyAcl = goodAcl.replace('mask::rw-', 'mask::r--');
  const acls = new Map<string, string>();
  const command: NonNullable<SqliteAclOptions['command']> = (name, args, input) => {
    const target = args.at(-1)!;
    if (name === 'getfacl') return { status: 0, stdout: acls.get(target)!, stderr: '' };
    acls.set(target, input!);
    return { status: 0, stdout: '', stderr: '' };
  };
  const options: SqliteAclOptions = { platform: 'linux', command };
  try {
    await writeFile(file, 'old');
    await chmod(file, 0o664);
    acls.set(file, goodAcl);
    const snapshot = captureSqlitePermissions(file, options);
    assert.equal(snapshot.mode, 0o664);
    await writeFile(replacement, 'new');
    await writeFile(`${replacement}-wal`, 'wal');
    await writeFile(`${replacement}-shm`, 'shm');
    for (const target of [replacement, `${replacement}-wal`, `${replacement}-shm`]) acls.set(target, readonlyAcl);
    restoreSqlitePermissions(replacement, snapshot, options);
    for (const target of [replacement, `${replacement}-wal`, `${replacement}-shm`]) {
      assert.equal(acls.get(target), goodAcl);
    }
    await rm(`${replacement}-wal`);
    await rm(`${replacement}-shm`);
    for (const suffix of ['-wal', '-shm']) {
      await writeFile(`${replacement}${suffix}`, suffix);
      acls.set(`${replacement}${suffix}`, readonlyAcl);
    }
    alignSqliteWalPermissions(replacement, options);
    assert.equal(acls.get(`${replacement}-wal`), goodAcl);
    assert.equal(acls.get(`${replacement}-shm`), goodAcl);
    acls.set(`${replacement}-wal`, readonlyAcl);
    const broken: SqliteAclOptions = { platform: 'linux', command: (name, args, input) => {
      const result = command(name, args, input);
      if (name === 'setfacl') acls.set(args.at(-1)!, readonlyAcl);
      return result;
    } };
    assert.throws(() => alignSqliteWalPermissions(replacement, broken), /SQLITE_ACL_WRITE_LOST/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Linux reset keeps real POSIX ACL write on the database and reopened WAL/SHM', async (t) => {
  if (process.platform !== 'linux') { t.skip('real POSIX ACL requires Linux; unit substitute runs above'); return; }
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'crewos-db-reset-acl-')));
  const backup = `${root}-cold`;
  const data = path.join(root, 'data');
  const file = path.join(data, 'crewos.sqlite');
  const otherUid = process.getuid!() === 65534 ? 65533 : 65534;
  const getAcl = (target: string) => spawnSync('getfacl', ['-cpn', '--', target], { encoding: 'utf8' });
  const setAcl = (target: string, rule: string) => spawnSync('setfacl', ['-m', rule, '--', target], { encoding: 'utf8' });
  const assertWritable = (target: string) => {
    const result = getAcl(target);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`^user:${otherUid}:rw-\\s*$`, 'm'), target);
    assert.match(result.stdout, /^mask::rw-\s*$/m, target);
    assert.doesNotMatch(result.stdout, new RegExp(`^user:${otherUid}:.*#effective:r--`, 'm'), target);
  };
  let db: CrewDb | undefined;
  const previousUmask = process.umask(0o022);
  try {
    await mkdir(data);
    const support = setAcl(data, `d:u:${otherUid}:rwx,d:m::rwx`);
    if (support.status !== 0) {
      if (process.env.CI) assert.fail(`CI requires real POSIX ACL support: ${support.error?.message ?? support.stderr}`);
      t.skip(`temporary filesystem lacks POSIX ACL support: ${support.error?.message ?? support.stderr}`);
      return;
    }
    await cp(path.join(repoRoot, 'crews', 'mvp-fullstack-crew'),
      path.join(root, 'crews', 'mvp-fullstack-crew'), { recursive: true });
    db = new CrewDb(file);
    db.close(); db = undefined;
    const oldAcl = setAcl(file, `u:${otherUid}:rw-,m::rw-`);
    assert.equal(oldAcl.status, 0, oldAcl.stderr);
    assertWritable(file);
    const control = path.join(data, 'default-acl-control');
    await writeFile(control, '', { mode: 0o644 });
    const inherited = getAcl(control);
    assert.equal(inherited.status, 0, inherited.stderr);
    assert.match(inherited.stdout, /^mask::r--\s*$/m);
    assert.match(inherited.stdout, /#effective:r--/);

    const applied = run(root, backup, true);
    assert.equal(applied.status, 0, applied.stderr);
    assertWritable(file);
    db = new CrewDb(file); // SQLite recreates WAL/SHM after db:reset closed its connection.
    for (const target of [file, `${file}-wal`, `${file}-shm`]) assertWritable(target);
  } finally {
    process.umask(previousUmask);
    db?.close();
    await rm(root, { recursive: true, force: true });
    await rm(backup, { recursive: true, force: true });
  }
});

async function registerVariant(db: CrewDb, root: string, source: string, id: string, version: string): Promise<string> {
  const snapshot = path.join(root, 'data', 'pack-snapshots', 'variants', id, version);
  await cp(source, snapshot, { recursive: true });
  const manifestFile = path.join(snapshot, 'crew.yaml');
  const manifest = YAML.parse(await readFile(manifestFile, 'utf8')) as Record<string, unknown>;
  manifest.version = version;
  await writeFile(manifestFile, YAML.stringify(manifest));
  const hash = await hashPack(snapshot);
  db.raw.prepare(`INSERT INTO crew_packs (pack_id,version,pack_hash,storage_dir,manifest_json,status)
    VALUES (?,?,?,?,?,'active')`).run(id, version, hash, snapshot, JSON.stringify(manifest));
  return snapshot;
}

test('cold reset keeps channel settings and runnable snapshots, skips old runtime packs and all project history', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'crewos-db-reset-')));
  const backup = `${root}-cold`;
  let db: CrewDb | undefined;
  let fresh: CrewDb | undefined;
  let consoleServer: Awaited<ReturnType<typeof startConsoleServer>> | undefined;
  try {
    for (const id of ['mvp-fullstack-crew', 'mvp-brief-spec-crew'])
      await cp(path.join(repoRoot, 'crews', id), path.join(root, 'crews', id), { recursive: true });
    const briefDir = path.join(root, 'crews', 'mvp-brief-spec-crew');
    const briefManifestFile = path.join(briefDir, 'crew.yaml');
    const briefManifest = YAML.parse(await readFile(briefManifestFile, 'utf8')) as Record<string, unknown>;
    const retiredName = ['Open', 'Claw'].join('');
    briefManifest.description = `Legacy ${retiredName} and AcP: references in the manifest`;
    await writeFile(briefManifestFile, YAML.stringify(briefManifest));
    const roleFile = path.join(briefDir, 'roles', 'coordinator', 'AGENTS.md');
    await writeFile(roleFile, `${await readFile(roleFile, 'utf8')}\nLegacy ${retiredName} and AcP: references.\n`);
    const obsoleteDir = path.join(root, 'crews', 'obsolete-pack');
    await cp(path.join(repoRoot, 'crews', 'mvp-fullstack-crew'), obsoleteDir, { recursive: true });
    const obsoleteManifestFile = path.join(obsoleteDir, 'crew.yaml');
    const obsoleteManifest = YAML.parse(await readFile(obsoleteManifestFile, 'utf8')) as
      { id: string; version: string; roles: Array<{ runtime: string }> };
    obsoleteManifest.id = 'obsolete-pack';
    for (const role of obsoleteManifest.roles) role.runtime = 'openclaw';
    await writeFile(obsoleteManifestFile, YAML.stringify(obsoleteManifest));
    const obsoleteWorkflow = YAML.parse(await readFile(path.join(obsoleteDir, 'workflow.yaml'), 'utf8')) as
      { entry: string; coordinator: string };
    db = new CrewDb(path.join(root, 'data', 'crewos.sqlite'));
    const runtime = new PackRuntimeRegistry(db, root, (pack) => pack.manifest.id, undefined, new Set(['pi', 'codex']));
    runtime.seedChannel('chat-live', 'feishu', '研发群', 'mvp-brief-spec-crew', 7, 1);
    runtime.seedChannel('chat-old', 'lark', '旧运行时群', 'obsolete-pack', 8, 1.5);
    db.raw.prepare('UPDATE channels SET channel_context=? WHERE chat_id=?').run('保留完整业务背景', 'chat-live');
    new ChannelConfiguration(db, runtime, { allowedChatIds: new Set(), adminUnionIds: new Set() });
    db.raw.prepare('INSERT INTO channel_config_versions(chat_id,version) VALUES (?,?)').run('chat-old', 4);
    db.raw.prepare(`INSERT INTO channel_config_changes
      (request_id,chat_id,actor_union_id,payload_sha256,previous_json,result_json,created_at)
      VALUES (?,?,?,?,?,?,?)`).run('old-config', 'chat-old', 'admin', 'a'.repeat(64), '{"v":3}', '{"v":4}', at);
    db.raw.prepare('INSERT INTO feishu_user_identities VALUES (?,?,?,?)').run('app', 'open', 'union', at);
    db.raw.prepare('INSERT INTO feishu_role_images VALUES (?,?,?,?,?)').run('app', 'feishu', 'b'.repeat(64), 'img', at);
    const brief = await runtime.forChat('chat-live');
    const oldBriefSnapshot = await registerVariant(db, root, briefDir, 'mvp-brief-spec-crew', '0.0.1');
    const staleSnapshot = path.join(root, 'data', 'pack-snapshots', 'variants', 'mvp-brief-spec-crew', 'stale-current');
    await cp(briefDir, staleSnapshot, { recursive: true });
    const staleRoleFile = path.join(staleSnapshot, 'roles', 'coordinator', 'AGENTS.md');
    await writeFile(staleRoleFile, `${await readFile(staleRoleFile, 'utf8')}\nStale copy.\n`);
    db.raw.prepare(`INSERT INTO crew_packs (pack_id,version,pack_hash,storage_dir,manifest_json,status)
      VALUES (?,?,?,?,?,'active')`).run('mvp-brief-spec-crew', brief.pack.manifest.version,
        await hashPack(staleSnapshot), staleSnapshot, JSON.stringify(brief.pack.manifest));
    db.raw.prepare(`INSERT INTO crew_packs (pack_id,version,pack_hash,storage_dir,manifest_json)
      VALUES (?,?,?,?,?)`).run(obsoleteManifest.id, obsoleteManifest.version, 'c'.repeat(64),
      path.join(root, 'data', 'pack-snapshots', obsoleteManifest.id, 'missing'), JSON.stringify(obsoleteManifest));
    const oldSessionId = randomUUID();
    const oldFiles = await collectPackFiles(obsoleteDir);
    const contentHash = packContentHash(oldFiles);
    const fakeReport = Buffer.from('{"synthetic":true}');
    const archive = buildPackArchive(oldFiles, { packContentHash: contentHash }, { 'crewpack.eval.json': fakeReport });
    const archivePath = path.join(root, 'data', 'forge-releases', `${oldSessionId}.crew.zip`);
    await mkdir(path.dirname(archivePath), { recursive: true });
    await writeFile(archivePath, archive);
    db.raw.prepare(`INSERT INTO crewforge_sessions
      (id,display_no,actor_union_id,chat_id,pack_id,goal,stage,pack_hash,eval_json,release_json,created_at,updated_at)
      VALUES (?,?,?,?,?,'old pack','published',?,?,?,?,?)`).run(oldSessionId, 1, 'admin', 'chat-old', obsoleteManifest.id,
        contentHash, JSON.stringify({ packHash: contentHash, reportSha256: sha256(fakeReport) }),
        JSON.stringify({ archivePath, archiveSha256: sha256(archive) }), at, at);
    const project = db.createProject({ title: 'Old OpenClaw project', demand: 'old work', chatId: 'chat-old',
      rootId: 'root-old', ownerId: 'owner', packId: obsoleteManifest.id,
      packVersion: obsoleteManifest.version, packHash: 'c'.repeat(64), entryNodeId: obsoleteWorkflow.entry,
      budgetLimitUsd: 8, stepLimitUsd: 1.5 });
    db.raw.prepare(`INSERT INTO runtime_attempts
      (attempt_id,project_id,node_id,role_id,runtime_kind,pack_hash,request_key,intent_epoch,owner_instance_id,
       state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,1,'owner','unknown',?,?)`)
      .run(randomUUID(), project.id, obsoleteWorkflow.entry, obsoleteWorkflow.coordinator, 'openclaw',
        'c'.repeat(64), 'request', at, at);
    db.raw.exec(`CREATE TABLE runtime_sessions (
      project_id TEXT NOT NULL REFERENCES projects(id), role_id TEXT NOT NULL,
      runtime_kind TEXT NOT NULL, session_key TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY(project_id,role_id,runtime_kind)
    )`);
    db.raw.prepare('INSERT INTO runtime_sessions VALUES (?,?,?,?,?)')
      .run(project.id, obsoleteWorkflow.coordinator, 'openclaw', 'legacy', at);
    db.raw.prepare(`INSERT INTO source_ledger
      (source_id,project_id,kind,locator,content_sha256,snapshot_path,fetched_at)
      VALUES (?,?,?,?,?,?,?)`).run('source-old', project.id, 'file', 'old', 'd'.repeat(64),
        path.join(root, 'workspace', project.id, 'source'), at);
    await mkdir(path.join(root, 'workspace', project.id), { recursive: true });
    await writeFile(path.join(root, 'workspace', project.id, 'source'), 'private project history');
    await mkdir(path.join(root, 'data', 'external-runtimes'), { recursive: true });
    await writeFile(path.join(root, 'data', 'external-runtimes', 'old.txt'), 'external state');
    db.close(); db = undefined;

    const beforeDb = await readFile(path.join(root, 'data', 'crewos.sqlite'));
    const dry = run(root, backup);
    assert.equal(dry.status, 0, dry.stderr);
    const preview = JSON.parse(dry.stdout) as { mode: string; coldBackup: string; migrated: Record<string, number>;
      skipped: Record<string, number>;
      defaultPackFallbacks: Array<{ chatId: string; from: string; to: string }>;
      skippedPacks: Array<{ id: string; version: string; reason: string }>;
      retiredRuntimeMentions: Array<{ id: string; version: string;
        locations: Array<{ file: string; terms: string[] }> }> };
    assert.equal(preview.mode, 'dry-run');
    assert.equal(preview.coldBackup, backup);
    assert.equal(preview.migrated.crew_packs, 1);
    assert.equal(preview.skipped.runtime_sessions, 1);
    assert.ok(preview.skippedPacks.some((row) => row.id === 'mvp-brief-spec-crew'
      && row.version === '0.0.1' && row.reason === 'historical_version'));
    assert.ok(preview.skippedPacks.some((row) => row.id === 'mvp-brief-spec-crew'
      && row.version === brief.pack.manifest.version && row.reason === 'repository_mismatch'));
    const mention = preview.retiredRuntimeMentions.find((row) => row.id === 'mvp-brief-spec-crew');
    assert.equal(mention?.version, brief.pack.manifest.version);
    assert.ok(mention?.locations.some((location) => location.file === 'crew.yaml'
      && location.terms.includes('acp:') && location.terms.includes(retiredName.toLowerCase())));
    assert.ok(mention?.locations.some((location) => location.file === 'roles/coordinator/AGENTS.md'
      && location.terms.includes('acp:') && location.terms.includes(retiredName.toLowerCase())));
    assert.ok(mention?.locations.every((location) => !location.terms.includes('messages-tool-use')));
    assert.deepEqual(preview.defaultPackFallbacks, [
      { chatId: 'chat-old', from: 'obsolete-pack', to: 'mvp-fullstack-crew' },
    ]);
    assert.deepEqual(await readFile(path.join(root, 'data', 'crewos.sqlite')), beforeDb);
    await assert.rejects(readFile(path.join(backup, 'old', 'data', 'crewos.sqlite')));

    const applied = run(root, backup, true);
    assert.equal(applied.status, 0, applied.stderr);
    const report = JSON.parse(applied.stdout) as { mode: string; migrated: Record<string, number>;
      skipped: Record<string, number>; moved: string[]; retiredRuntimeMentions: typeof preview.retiredRuntimeMentions };
    assert.equal(report.mode, 'applied');
    assert.equal(report.migrated.channels, 2);
    assert.equal(report.migrated.channel_config_changes, 2);
    assert.equal(report.migrated.crewforge_sessions, 0);
    assert.equal(report.skipped.projects, 1);
    assert.deepEqual(report.retiredRuntimeMentions, preview.retiredRuntimeMentions);
    assert.equal(report.skipped.runtime_sessions, 1);
    assert.ok(report.moved.includes('workspace'));
    assert.deepEqual(await readFile(path.join(backup, 'old', 'data', 'crewos.sqlite')), beforeDb);
    assert.equal((await readFile(path.join(backup, 'old', 'workspace', project.id, 'source'), 'utf8')),
      'private project history');
    await assert.rejects(readFile(path.join(root, 'data', 'forge-releases', `${oldSessionId}.crew.zip`)));
    await assert.rejects(readFile(path.join(oldBriefSnapshot, 'crew.yaml')));
    await assert.rejects(readFile(path.join(staleSnapshot, 'crew.yaml')));
    assert.equal((await readFile(path.join(backup, 'old', path.relative(root, oldBriefSnapshot), 'crew.yaml'), 'utf8'))
      .includes('0.0.1'), true);

    fresh = new CrewDb(path.join(root, 'data', 'crewos.sqlite'));
    for (const table of ['projects', 'project_events', 'runtime_attempts', 'source_ledger', 'step_checkpoints', 'forge_eval_jobs']) {
      assert.equal(Number(fresh.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n), 0, table);
    }
    assert.equal(fresh.raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='runtime_sessions'").get(), undefined);
    assert.equal(fresh.raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='runtime_attempt_reconciliations'").get(), undefined);
    assert.deepEqual(fresh.raw.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(fresh.raw.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
    assert.equal(fresh.raw.prepare('SELECT channel_context FROM channels WHERE chat_id=?').get('chat-live')!.channel_context,
      '保留完整业务背景');
    assert.equal(fresh.raw.prepare('SELECT default_budget_usd FROM channels WHERE chat_id=?').get('chat-live')!.default_budget_usd, 7);
    assert.equal(fresh.raw.prepare('SELECT version FROM channel_config_versions WHERE chat_id=?').get('chat-old')!.version, 5);
    assert.equal(fresh.raw.prepare('SELECT COUNT(*) AS n FROM feishu_user_identities').get()!.n, 1);
    assert.equal(fresh.raw.prepare('SELECT COUNT(*) AS n FROM feishu_role_images').get()!.n, 1);
    assert.equal(fresh.raw.prepare('SELECT pack_id FROM crew_packs').get()!.pack_id, 'mvp-brief-spec-crew');
    const restoredBrief = fresh.raw.prepare('SELECT storage_dir FROM crew_packs WHERE pack_id=?')
      .get('mvp-brief-spec-crew') as { storage_dir: string };
    assert.equal(await hashPack(restoredBrief.storage_dir), brief.packHash);
    assert.equal(readProjectBillingSnapshot(fresh, project.id), undefined);
    const restarted = new PackRuntimeRegistry(fresh, root, (pack) => pack.manifest.id, undefined, new Set(['pi', 'codex']));
    const live = await restarted.forChat('chat-live');
    const fallback = await restarted.forChat('chat-old');
    assert.equal(live.packHash, brief.packHash);
    assert.equal(fallback.pack.manifest.id, 'mvp-fullstack-crew');
    const next = fresh.createProject({ title: 'New project', demand: 'new work', chatId: 'chat-live', rootId: 'new-root',
      ownerId: 'new-owner', packId: live.pack.manifest.id, packVersion: live.pack.manifest.version,
      packHash: live.packHash, entryNodeId: live.pack.workflow.entry, budgetLimitUsd: 7, stepLimitUsd: 1 });
    consoleServer = await startConsoleServer({ db: fresh, repoRoot: root, allowedChatIds: new Set(['chat-live']), port: 0 });
    const detail = await fetch(`${consoleServer.address}/api/projects/${next.id}`);
    assert.equal(detail.status, 200);
    const body = await detail.json() as { workflow: { entry: string }; billing: { totalUsd: number } };
    assert.equal(body.workflow.entry, live.pack.workflow.entry); // pinnedPack used the restored snapshot.
    assert.equal(body.billing.totalUsd, 0);
    assert.equal((await fetch(`${consoleServer.address}/api/projects/${project.id}`)).status, 404);
  } finally {
    if (consoleServer) await consoleServer.close();
    fresh?.close(); db?.close();
    await rm(root, { recursive: true, force: true });
    await rm(backup, { recursive: true, force: true });
  }
});

test('a published default version and the latest registration survive while older versions stay cold', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'crewos-db-reset-formal-')));
  const backup = `${root}-cold`;
  const state = path.join(root, 'private-signing-state');
  const previousState = process.env.CREWOS_EVAL_STATE_DIR;
  process.env.CREWOS_EVAL_STATE_DIR = state;
  let db: CrewDb | undefined;
  let fresh: CrewDb | undefined;
  try {
    const id = 'published-brief-team';
    const dir = path.join(root, 'crews', id);
    await cp(path.join(repoRoot, 'crews', 'mvp-fullstack-crew'), path.join(root, 'crews', 'mvp-fullstack-crew'),
      { recursive: true });
    await cp(path.join(repoRoot, 'crews', 'mvp-fullstack-crew'), dir, { recursive: true });
    const manifestFile = path.join(dir, 'crew.yaml');
    const manifest = YAML.parse(await readFile(manifestFile, 'utf8')) as Record<string, unknown>;
    manifest.id = id;
    await writeFile(manifestFile, YAML.stringify(manifest));
    await mkdir(state, { recursive: true, mode: 0o700 });
    const key = randomBytes(32);
    await writeFile(path.join(state, 'eval-signing-key'), key, { mode: 0o600 });
    const pack = await loadCrewPack(dir);
    const harness = await runPackHarness(pack);
    const categories = ['normal', 'normal', 'format', 'refusal', 'unauthorized'];
    assert.equal(harness.nodes.length, categories.length);
    await mkdir(path.join(dir, 'evals'), { recursive: true });
    await writeFile(path.join(dir, 'evals', 'promptfooconfig.yaml'), YAML.stringify({
      description: 'synthetic signed fixture', prompts: [packEvalPrompt],
      providers: [{ id: 'anthropic:messages:MODEL_NAME', config: { max_tokens: 256 } }],
      tests: harness.nodes.map((node, index) => ({ description: `synthetic case ${index + 1}`,
        metadata: { crewosCase: categories[index], nodeId: node.nodeId },
        vars: { question: '请依据当前节点和角色资料解释自己的职责和应交产物。' },
        assert: [{ type: 'contains', value: 'PASS' }] })),
    }));
    const files = await collectPackFiles(dir);
    const config = files.find((file) => file.path === 'evals/promptfooconfig.yaml')!;
    const reportBody: Omit<EvalReport, 'signature'> = {
      schemaVersion: 2, source: 'crewpack-eval', evaluationKind: 'pack-aware', evaluationScope,
      toolVersion: '0.126.0', packId: id, packVersion: pack.manifest.version,
      packHash: packContentHash(files), configHash: config.sha256,
      providerId: 'anthropic:messages:gpt-6-luna', providerType: 'anthropic-messages',
      cases: harness.nodes.map((node, index) => ({ description: `synthetic case ${index + 1}`,
        category: categories[index]!, nodeId: node.nodeId, roleId: node.roleId })),
      harnessVersion: 1, harnessHash: harness.harnessHash, nodeEvidence: harness.nodes,
      successPath: harness.successPath, total: categories.length, passed: categories.length,
      failures: 0, errors: 0, cached: 0, evaluatedAt: new Date().toISOString(),
      outputHash: sha256(Buffer.from('offline signed fixture')),
      modelRequests: { dispatched: categories.length, limit: categories.length },
    };
    const report = { ...reportBody, signature: createHmac('sha256', key)
      .update(JSON.stringify(reportBody)).digest('hex') };
    const reportPath = path.join(root, 'data', 'forge-reports', 'formal.json');
    await mkdir(path.dirname(reportPath), { recursive: true });
    await writeFile(reportPath, JSON.stringify(report));
    const sessionId = randomUUID();
    const archivePath = path.join(root, 'data', 'forge-releases', `${sessionId}.crew.zip`);
    const release = await packRelease(dir, reportPath, archivePath, { availableRuntimes: new Set(['pi', 'codex']) });
    db = new CrewDb(path.join(root, 'data', 'crewos.sqlite'));
    db.raw.prepare(`INSERT INTO crewforge_sessions
      (id,display_no,actor_union_id,chat_id,pack_id,goal,stage,pack_hash,eval_json,release_json,created_at,updated_at)
      VALUES (?,?,?,?,?,'formal team','published',?,?,?,?,?)`).run(sessionId, 1, 'admin', 'ops', id,
        reportBody.packHash, JSON.stringify({ source: 'crewpack-eval', evaluationScope,
          packHash: reportBody.packHash, reportSha256: sha256(Buffer.from(JSON.stringify(report))),
          providerId: reportBody.providerId, total: reportBody.total, passed: reportBody.passed,
          failures: 0, errors: 0, modelRequests: reportBody.modelRequests }),
        JSON.stringify({ archivePath, archiveSha256: release.archiveSha256, evalPassed: true, evaluationScope }), at, at);
    const host = { crewosVersion: '0.2.0', modelCapabilities: { default: ['tool_use', 'structured_output'] },
      mcpTools: ['docker_no_network', 'feishu_docx'], sandboxProfiles: ['py-node-calc'] };
    const oldRegistry = new PackRuntimeRegistry(db, root, (ready) => ready.manifest.id, host, new Set(['pi', 'codex']));
    oldRegistry.seedChannel('formal-chat', 'feishu', '正式团队群', id, 3, 0.5);
    const initial = await oldRegistry.forChat('formal-chat');
    const olderSnapshot = await registerVariant(db, root, initial.pack.dir, id, '0.1.0');
    const latestSnapshot = await registerVariant(db, root, initial.pack.dir, id, '9.0.0');
    db.close(); db = undefined;

    const dry = run(root, backup);
    assert.equal(dry.status, 0, dry.stderr);
    const preview = JSON.parse(dry.stdout) as { migrated: Record<string, number>;
      skippedPacks: Array<{ id: string; version: string; reason: string }>;
      snapshots: string[]; releases: string[] };
    assert.equal(preview.migrated.crew_packs, 2);
    assert.ok(preview.skippedPacks.some((row) => row.id === id && row.version === '0.1.0'
      && row.reason === 'historical_version'));
    assert.equal(preview.snapshots.length, 2);
    assert.equal(preview.releases.length, 1);

    const applied = run(root, backup, true);
    assert.equal(applied.status, 0, applied.stderr);
    const output = JSON.parse(applied.stdout) as typeof preview;
    assert.equal(output.migrated.crewforge_sessions, 1);
    assert.equal(output.migrated.crew_packs, 2);
    assert.equal(output.snapshots.length, 2);
    assert.equal(output.releases.length, 1);
    await assert.rejects(readFile(path.join(olderSnapshot, 'crew.yaml')));
    assert.ok((await readFile(path.join(latestSnapshot, 'crew.yaml'), 'utf8')).includes('9.0.0'));
    assert.deepEqual(await readFile(archivePath), await readFile(path.join(backup, 'old', 'data',
      'forge-releases', `${sessionId}.crew.zip`)));
    fresh = new CrewDb(path.join(root, 'data', 'crewos.sqlite'));
    const restarted = new PackRuntimeRegistry(fresh, root, (ready) => ready.manifest.id, host, new Set(['pi', 'codex']));
    const active = await restarted.forChat('formal-chat');
    assert.equal(active.packHash, initial.packHash);
    assert.equal(active.pack.manifest.id, id);
    assert.deepEqual(fresh.raw.prepare('SELECT version FROM crew_packs WHERE pack_id=? ORDER BY version')
      .all(id).map((row) => row.version), [initial.pack.manifest.version, '9.0.0']);
    assert.equal(fresh.raw.prepare('SELECT COUNT(*) AS n FROM projects').get()!.n, 0);
  } finally {
    fresh?.close(); db?.close();
    if (previousState === undefined) delete process.env.CREWOS_EVAL_STATE_DIR;
    else process.env.CREWOS_EVAL_STATE_DIR = previousState;
    await rm(root, { recursive: true, force: true });
    await rm(backup, { recursive: true, force: true });
  }
});

test('apply refuses an open database and leaves the old files untouched', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'crewos-db-reset-in-use-')));
  const backup = `${root}-cold`;
  const file = path.join(root, 'data', 'crewos.sqlite');
  let db: CrewDb | undefined;
  let holder: DatabaseSync | undefined;
  try {
    await cp(path.join(repoRoot, 'crews', 'mvp-fullstack-crew'),
      path.join(root, 'crews', 'mvp-fullstack-crew'), { recursive: true });
    db = new CrewDb(file);
    db.raw.prepare(`INSERT INTO channels(chat_id,name,default_pack_id,created_at)
      VALUES ('chat','In use','mvp-fullstack-crew',?)`).run(at);
    db.close(); db = undefined;
    holder = new DatabaseSync(file);
    const before = await readFile(file);
    const result = run(root, backup, true);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /RESET_DATABASE_IN_USE/);
    assert.deepEqual(await readFile(file), before);
    await assert.rejects(readFile(path.join(backup, 'old', 'data', 'crewos.sqlite')));
  } finally {
    holder?.close(); db?.close();
    await rm(root, { recursive: true, force: true });
    await rm(backup, { recursive: true, force: true });
  }
});

test('a stopped writer with committed WAL data moves the database, WAL and SHM together', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'crewos-db-reset-wal-')));
  const backup = `${root}-cold`;
  const file = path.join(root, 'data', 'crewos.sqlite');
  let db: CrewDb | undefined;
  try {
    await cp(path.join(repoRoot, 'crews', 'mvp-fullstack-crew'),
      path.join(root, 'crews', 'mvp-fullstack-crew'), { recursive: true });
    db = new CrewDb(file);
    db.close(); db = undefined;
    const writer = spawnSync(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(${JSON.stringify(file)});
      db.exec('PRAGMA journal_mode=WAL');
      db.prepare("INSERT INTO channels(chat_id,name,default_pack_id,created_at) VALUES ('wal-chat','WAL group','mvp-fullstack-crew','now')").run();
      process.kill(process.pid, 'SIGKILL');
    `], { encoding: 'utf8', timeout: 5_000 });
    assert.equal(writer.signal, 'SIGKILL', writer.stderr);
    assert.ok((await readFile(`${file}-wal`)).length > 0);
    assert.ok((await readFile(`${file}-shm`)).length > 0);
    const applied = run(root, backup, true);
    assert.equal(applied.status, 0, applied.stderr);
    const result = JSON.parse(applied.stdout) as { migrated: Record<string, number>; moved: string[] };
    assert.equal(result.migrated.channels, 1);
    assert.ok(result.moved.includes('data/crewos.sqlite-wal'));
    assert.ok(result.moved.includes('data/crewos.sqlite-shm'));
    assert.ok((await readFile(path.join(backup, 'old', 'data', 'crewos.sqlite-wal'))).length > 0);
    {
      const fresh = new CrewDb(file);
      try { assert.equal(fresh.raw.prepare('SELECT name FROM channels WHERE chat_id=?').get('wal-chat')!.name, 'WAL group'); }
      finally { fresh.close(); }
    }
  } finally {
    db?.close();
    await rm(root, { recursive: true, force: true });
    await rm(backup, { recursive: true, force: true });
  }
});

test('snapshot hash mismatch fails before moving the old database', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'crewos-db-reset-hash-')));
  const backup = `${root}-cold`;
  const file = path.join(root, 'data', 'crewos.sqlite');
  let db: CrewDb | undefined;
  try {
    for (const id of ['mvp-fullstack-crew', 'mvp-brief-spec-crew'])
      await cp(path.join(repoRoot, 'crews', id), path.join(root, 'crews', id), { recursive: true });
    db = new CrewDb(file);
    const registry = new PackRuntimeRegistry(db, root, (pack) => pack.manifest.id, undefined, new Set(['pi', 'codex']));
    registry.seedChannel('chat', 'feishu', 'Team', 'mvp-brief-spec-crew', 2, 0.4);
    const installed = await registry.forChat('chat');
    await writeFile(path.join(installed.pack.dir, 'crew.yaml'), 'tampered snapshot');
    db.close(); db = undefined;
    const before = await readFile(file);
    const result = run(root, backup, true);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /RESET_PACK_SNAPSHOT_INVALID/);
    assert.deepEqual(await readFile(file), before);
    await assert.rejects(readFile(path.join(backup, 'old', 'data', 'crewos.sqlite')));
  } finally {
    db?.close();
    await rm(root, { recursive: true, force: true });
    await rm(backup, { recursive: true, force: true });
  }
});
