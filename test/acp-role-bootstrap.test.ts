import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { renderAcpRoleBootstrap, stageAcpRoleBootstrap } from '../apps/server/src/agents/acp-role-bootstrap.js';
import { stageAcpBridge } from '../apps/server/src/agents/acp-bridge-staging.js';
import { linuxAcpArguments } from '../apps/server/src/agents/acp-linux-launcher.js';
import type { RoleProfile } from '../apps/server/src/agents/role-profile.js';

const profile: RoleProfile = {
  role: { id: 'builder', runtime: 'acp:codex', readDirs: ['artifacts/brief'], writeDirs: ['artifacts/app'], skills: ['coding'] },
  name: '开发者', identity: '# 身份\nname: 开发者\n只作为 builder 执行。',
  soul: '# 立场\n准确实现已批准契约。', instructions: '# 职责\nload_skill 后按授权 read_file/write_file/test。',
  skills: [{ id: 'coding', content: 'SKILL_DATA_NOT_BOOTSTRAP' }],
  wiki: [{ path: 'wiki/secret.md', content: 'WIKI_DATA_NOT_BOOTSTRAP' }],
};
const pin = { packId: 'test-crew', packHash: 'a'.repeat(64), outputs: [{ id: 'app', path: 'app/server.mjs' }] };

test('native bootstrap preserves the pinned single-role originals and adapts actual tools without promoting task/Wiki data', () => {
  const original = structuredClone(profile);
  const result = renderAcpRoleBootstrap(profile, pin);
  for (const text of [profile.identity, profile.soul, profile.instructions, pin.packHash, '/work/outputs/app/server.mjs']) {
    assert(result.content.includes(text));
  }
  assert.match(result.content, /load_skill.*read_file.*test.*不是.*接口/s);
  assert.match(result.content, /functions\.exec/);
  assert.match(result.content, /原生.*child.*不支持/s);
  assert(!result.content.includes('WIKI_DATA_NOT_BOOTSTRAP'));
  assert(!result.content.includes('SKILL_DATA_NOT_BOOTSTRAP'));
  assert.equal(result.sha256, createHash('sha256').update(result.content).digest('hex'));
  assert.deepEqual(profile, original, 'source role files remain unchanged');
});

test('bootstrap enforces UTF-8 bytes including wrappers and rejects missing identity or unauthorized output before staging', async () => {
  const base = renderAcpRoleBootstrap(profile, pin);
  const remaining = 32768 - Buffer.byteLength(base.content);
  const full = renderAcpRoleBootstrap({ ...profile, instructions: profile.instructions + 'x'.repeat(remaining) }, pin);
  assert.equal(Buffer.byteLength(full.content), 32768);
  assert.throws(() => renderAcpRoleBootstrap({ ...profile, instructions: profile.instructions + 'x'.repeat(remaining) + '中' }, pin), /TOO_LARGE/);
  assert.throws(() => renderAcpRoleBootstrap({ ...profile, identity: '' }, pin), /INVALID/);
  assert.throws(() => renderAcpRoleBootstrap(profile, { ...pin, packHash: 'unknown' }), /INVALID/);
  assert.throws(() => renderAcpRoleBootstrap(profile, { ...pin, outputs: [{ id: 'other', path: 'private/config' }] }), /WRITE_DENIED/);
  const stage = await realpath(await mkdtemp(path.join(tmpdir(), 'crewos-acp-bootstrap-')));
  try {
    const file = await stageAcpRoleBootstrap(stage, profile, pin);
    assert.equal(await readFile(file.file, 'utf8'), base.content);
    assert.equal((await stat(file.file)).mode & 0o777, 0o444);
    await assert.rejects(stageAcpRoleBootstrap(stage, { ...profile, identity: 'replacement' }, pin), /EEXIST/);
    assert.equal(await readFile(file.file, 'utf8'), base.content, 'an existing attempt is not overwritten');
  } finally { await chmod(path.join(stage, 'AGENTS.md'), 0o600).catch(() => {}); await rm(stage, { recursive: true, force: true }); }
});

test('production mount requires the exact readonly regular bootstrap; a pure OS probe does not invent a persona', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'crewos-acp-bootstrap-mount-')));
  const socket = path.join(root, 'broker.sock');
  const server = net.createServer(); await new Promise<void>(resolve => server.listen(socket, resolve));
  try {
    const mounts = Object.fromEntries(await Promise.all(['inputs', 'skills', 'wiki', 'outputs', 'scratch'].map(async k => {
      const p = path.join(root, k); await mkdir(p); return [k, p];
    }))) as Parameters<typeof linuxAcpArguments>[0]['mounts'];
    const modules = path.join(root, 'node_modules'); await mkdir(modules);
    const bridge = path.join(root, 'bridge.mjs'); await writeFile(bridge, 'export {};\n', {mode:0o600});
    const config = { profile: 'verified-outer-container-code-mode' as const, mounts, nodeModulesPath: modules,
      bridgeScript: bridge, socketPath: socket, capability: 'a'.repeat(64) };
    const name = 'crewos-acp-00000000-0000-0000-0000-000000000000';
    await assert.rejects(linuxAcpArguments(config, name), /ROLE_BOOTSTRAP_REQUIRED/);
    const roleBootstrap = await stageAcpRoleBootstrap(root, profile, pin);
    await assert.rejects(linuxAcpArguments({ ...config, roleBootstrap }, name), /BRIDGE_COPY_REQUIRED/);
    const staged = await stageAcpBridge(root, bridge);
    const production = {...config, bridgeScript:staged.file, bridgeSha256:staged.sha256, roleBootstrap};
    const args = await linuxAcpArguments(production, name);
    assert(args.includes(`type=bind,source=${staged.file},target=/opt/crewos/acp-bridge.mjs,readonly`));
    assert.equal(args.filter(a=>a.includes('target=/opt/crewos/acp-bridge.mjs')).length,1);
    await assert.rejects(linuxAcpArguments({...production,bridgeSha256:'0'.repeat(64)},name),/BRIDGE_COPY_UNVERIFIED/);
    await chmod(staged.file,0o644);
    await assert.rejects(linuxAcpArguments(production,name),/BRIDGE_COPY_UNVERIFIED/);await chmod(staged.file,0o444);
    assert(args.includes(`type=bind,source=${roleBootstrap.file},target=/work/AGENTS.md,readonly`));
    assert.equal(args.filter(a => a.includes('target=/work/AGENTS.md')).length, 1);
    const probe = await linuxAcpArguments({ ...config, probeScript: bridge }, name);
    assert(!probe.some(a => a.includes('/work/AGENTS.md')));
    const linked = path.join(root, 'role-link'); await symlink(roleBootstrap.file, linked);
    await assert.rejects(linuxAcpArguments({ ...production, roleBootstrap: { ...roleBootstrap, file: linked } }, name), /PATH_UNSAFE/);
    await chmod(roleBootstrap.file, 0o644); await writeFile(roleBootstrap.file, 'changed');
    await assert.rejects(linuxAcpArguments(production, name), /BOOTSTRAP_UNVERIFIED/);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true, force: true }); }
});
