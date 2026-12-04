import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { cp, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { loadGatewayRoleBootstrap, stageGatewayRoleBootstrap } from '../apps/server/src/agents/openclaw-role-bootstrap.js';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'crewos-role-bootstrap-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const packDir = path.join(dir, 'pack');
  await cp(path.resolve('crews/mvp-brief-spec-crew'), packDir, { recursive: true });
  const pack = await loadCrewPack(packDir);
  const node = pack.workflow.nodes.find(node => node.id === 'clarify_scope')!;
  const project = { pack_id: pack.manifest.id, pack_version: pack.manifest.version,
    pack_hash: await hashPack(packDir), demand_raw: 'UNTRUSTED_DEMAND_MUST_NOT_BECOME_SYSTEM' };
  return { dir, packDir, pack, node, project, load: () => loadGatewayRoleBootstrap(pack, project, node) };
}

test('native role bootstrap binds the pinned profile and only the node skills, with trusted tool adaptation', async t => {
  const f = await fixture(t); const bootstrap = await f.load();
  assert.equal(bootstrap.roleId, 'coordinator'); assert.equal(bootstrap.nodeId, f.node.id);
  assert.equal(bootstrap.packHash, f.project.pack_hash);
  assert.equal(bootstrap.files['IDENTITY.md'], await readFile(path.join(f.packDir, 'roles/coordinator/IDENTITY.md'), 'utf8'));
  assert.equal(bootstrap.files['SOUL.md'], await readFile(path.join(f.packDir, 'roles/coordinator/SOUL.md'), 'utf8'));
  assert.match(bootstrap.files['AGENTS.md'], /CrewOS native adapter/);
  assert.match(bootstrap.files['AGENTS.md'], /Workflow/);
  assert.match(bootstrap.files['AGENTS.md'], /read\/write\/edit\/apply_patch/);
  assert.match(bootstrap.files['AGENTS.md'], /native available_skills location paths/);
  assert.deepEqual(bootstrap.skills.map(skill => skill.id), f.node.skills);
  assert.match(bootstrap.skills[0]!.content, /^---\nname: scope-clarify-and-dispatch\ndescription:/);
  assert.equal(JSON.stringify(bootstrap).includes(f.project.demand_raw), false);
  assert.equal(JSON.stringify(bootstrap).includes('executable-prd-and-contract'), false);
  const attempt = path.join(f.dir, 'attempt'); await mkdir(attempt);
  await stageGatewayRoleBootstrap(attempt, bootstrap);
  for (const [name, body] of Object.entries(bootstrap.files)) {
    assert.equal(await readFile(path.join(attempt, 'workspace', name), 'utf8'), body);
    assert.equal((await lstat(path.join(attempt, 'workspace', name))).mode & 0o777, 0o400);
  }
  assert.equal(await readFile(path.join(attempt, 'workspace/.agents/skills', bootstrap.skills[0]!.id, 'SKILL.md'), 'utf8'), bootstrap.skills[0]!.content);
  await assert.rejects(stageGatewayRoleBootstrap(attempt, bootstrap), /EEXIST/);
  assert.equal(await readFile(path.join(attempt, 'workspace/IDENTITY.md'), 'utf8'), bootstrap.files['IDENTITY.md']);
});

test('native bootstrap refuses stale packs, changed node contracts, undeclared skills and unsafe role IDs before staging', async t => {
  const f = await fixture(t);
  await assert.rejects(loadGatewayRoleBootstrap(f.pack, { ...f.project, pack_hash: '0'.repeat(64) }, f.node), /BOOTSTRAP_PACK_MISMATCH/);
  await assert.rejects(loadGatewayRoleBootstrap(f.pack, { ...f.project, pack_id: 'other-pack' }, f.node), /BOOTSTRAP_PACK_MISMATCH/);
  await assert.rejects(loadGatewayRoleBootstrap(f.pack, { ...f.project, pack_version: '99.0.0' }, f.node), /BOOTSTRAP_PACK_MISMATCH/);
  await assert.rejects(loadGatewayRoleBootstrap(f.pack, f.project, { ...f.node, role: '../coordinator' }), /BOOTSTRAP_NODE_MISMATCH/);
  await assert.rejects(loadGatewayRoleBootstrap(f.pack, f.project, { ...f.node, skills: ['other-role-skill'] }), /BOOTSTRAP_NODE_MISMATCH/);
  const original = f.node.skills; f.node.skills = ['other-role-skill'];
  await assert.rejects(f.load(), /BOOTSTRAP_SKILL_UNDECLARED/); f.node.skills = original;
});

test('native bootstrap never follows a source link and rejects invalid UTF8 or truncated identity', async t => {
  for (const scenario of ['symlink', 'utf8', 'size']) {
    const f = await fixture(t); const source = path.join(f.packDir, 'roles/coordinator/IDENTITY.md');
    if (scenario === 'symlink') { await rm(source); await symlink(path.join(f.packDir, 'roles/spec-architect/IDENTITY.md'), source); }
    else await writeFile(source, scenario === 'utf8' ? Buffer.from([0xff]) : 'x'.repeat(20_001));
    if (scenario !== 'symlink') f.project.pack_hash = await hashPack(f.packDir);
    await assert.rejects(f.load(), scenario === 'symlink' ? /SYMLINK/ : scenario === 'utf8' ? /BOOTSTRAP_UTF8_INVALID/ : /BOOTSTRAP_FILE_LIMIT/);
  }
});

test('native bootstrap cannot stage through an existing workspace link or inject an unbounded payload', async t => {
  const f = await fixture(t); const bootstrap = await f.load();
  const attempt = path.join(f.dir, 'attempt'); const outside = path.join(f.dir, 'outside');
  await mkdir(attempt); await mkdir(outside); await symlink(outside, path.join(attempt, 'workspace'));
  await assert.rejects(stageGatewayRoleBootstrap(attempt, bootstrap), /SYMLINK|EEXIST/);
  await assert.rejects(readFile(path.join(outside, 'IDENTITY.md')), /ENOENT/);
  const next = path.join(f.dir, 'next'); await mkdir(next);
  await assert.rejects(stageGatewayRoleBootstrap(next, { ...bootstrap,
    files: { ...bootstrap.files, 'AGENTS.md': 'x'.repeat(20_001) } }), /BOOTSTRAP_FILE_LIMIT/);
  await assert.rejects(readFile(path.join(next, 'workspace/IDENTITY.md')), /ENOENT/);
});

test('native bootstrap enforces aggregate identity and Skill limits before creating a workspace', async t => {
  const f = await fixture(t); const bootstrap = await f.load();
  for (const kind of ['identity', 'skills']) {
    const attempt = path.join(f.dir, kind); await mkdir(attempt);
    const candidate = kind === 'identity' ? { ...bootstrap,
      files: { 'IDENTITY.md': 'x'.repeat(18_000), 'SOUL.md': 'y'.repeat(18_000), 'AGENTS.md': 'z'.repeat(18_000) } }
      : { ...bootstrap, skills: ['one', 'two', 'three'].map(id => ({ id, content: 'x'.repeat(18_000) })) };
    await assert.rejects(stageGatewayRoleBootstrap(attempt, candidate), kind === 'identity' ? /BOOTSTRAP_TOTAL_LIMIT/ : /BOOTSTRAP_SKILL_LIMIT/);
    await assert.rejects(lstat(path.join(attempt, 'workspace')), /ENOENT/);
  }
});
