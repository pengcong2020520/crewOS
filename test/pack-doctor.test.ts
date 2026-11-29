import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, cp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { doctorCheckEnv, validatePackAssets } from '../packages/cli/src/doctor.js';

test('the source sample passes anti-hollow asset checks', async () => {
  const pack = await loadCrewPack(path.join(process.cwd(), 'crews/fullstack-product-crew'));
  assert.deepEqual(await validatePackAssets(pack), { ok: true, issues: [] });
});

test('doctor reports missing abstract capabilities without spending model tokens', async () => {
  const pack = await loadCrewPack(path.join(process.cwd(), 'crews/fullstack-product-crew'));
  const empty = doctorCheckEnv(pack.manifest.environmentContract, {
    crewosVersion: '0.1.0', modelCapabilities: {}, mcpTools: [], sandboxProfiles: [],
  });
  assert.equal(empty.ok, false);
  assert.ok(empty.issues.some((issue) => issue.includes('vision')));
  assert.ok(empty.issues.some((issue) => issue.includes('sandbox')));
  const ready = doctorCheckEnv(pack.manifest.environmentContract, {
    crewosVersion: '1.2.0',
    modelCapabilities: { default: ['tool_use', 'structured_output'], strong: ['tool_use', 'vision', 'structured_output'], critic: ['tool_use', 'reasoning'] },
    mcpTools: ['safe_public_fetch', 'sandbox_exec'], sandboxProfiles: ['py-node-calc'],
  });
  assert.deepEqual(ready, { ok: true, issues: [] });
});

test('doctor accepts a compatible prerelease but rejects a prerelease below the floor', () => {
  const contract = { crewosCompat: '>=0.1.0', requiredModelCapabilities: { default: ['tool_use'] }, requiredMcpTools: [] };
  const host = { crewosVersion: '0.1.1-mvp.1', modelCapabilities: { default: ['tool_use'] }, mcpTools: [], sandboxProfiles: [] };
  assert.deepEqual(doctorCheckEnv(contract, host), { ok: true, issues: [] });
  assert.equal(doctorCheckEnv(contract, { ...host, crewosVersion: '0.1.0-rc.1' }).ok, false);
});

test('short placeholder skills fail the anti-hollow gate', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-doctor-'));
  const dir = path.join(root, 'fullstack-product-crew');
  await cp(path.join(process.cwd(), 'crews/fullstack-product-crew'), dir, { recursive: true });
  await writeFile(path.join(dir, 'roles/coordinator/skills/scope-clarify-and-dispatch/SKILL.md'), '# TODO: later');
  const pack = await loadCrewPack(dir);
  const result = await validatePackAssets(pack);
  assert.equal(result.ok, false);
  assert.ok(result.issues.some((issue) => issue.includes('少于 500 字符')));
});

test('unlisted role skills cannot bypass anti-hollow checks', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-unlisted-'));
  const dir = path.join(root, 'fullstack-product-crew');
  await cp(path.join(process.cwd(), 'crews/fullstack-product-crew'), dir, { recursive: true });
  const stray = path.join(dir, 'roles/coordinator/skills/hidden');
  await mkdir(stray, { recursive: true });
  await writeFile(path.join(stray, 'SKILL.md'), '# hidden');
  const result = await validatePackAssets(await loadCrewPack(dir));
  assert.ok(result.issues.some((issue) => issue.includes('未声明技能')));
});
