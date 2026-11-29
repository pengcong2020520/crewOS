import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, cp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import YAML from 'yaml';
import { doctorCheckEnv, doctorCheckExecution, validatePackAssets } from '../packages/cli/src/doctor.js';

test('the source sample passes anti-hollow asset checks', async () => {
  const pack = await loadCrewPack(path.join(process.cwd(), 'crews/fullstack-product-crew'));
  assert.deepEqual(await validatePackAssets(pack), { ok: true, issues: [] });
  assert.equal(doctorCheckExecution(pack).ok, false);
  assert.match(doctorCheckExecution(pack).issues.join(' '), /reference-only/);
  const mvp = await loadCrewPack(path.join(process.cwd(), 'crews/mvp-fullstack-crew'));
  assert.deepEqual(doctorCheckExecution(mvp), { ok: true, issues: [] });
});

test('active packs reject ACP ids without a router while reference packs retain design declarations', async () => {
  const reference = await loadCrewPack(path.join(process.cwd(), 'crews/fullstack-product-crew'));
  assert.equal(reference.manifest.executionMode, 'reference-only');
  assert.match(doctorCheckExecution(reference).issues.join(' '), /acp:hermes 尚未实现/);
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-runtime-contract-'));
  const dir = path.join(root, 'mvp-fullstack-crew');
  await cp(path.join(process.cwd(), 'crews/mvp-fullstack-crew'), dir, { recursive: true });
  const file = path.join(dir, 'crew.yaml');
  const manifest = YAML.parse(await readFile(file, 'utf8')) as { roles: Array<{ runtime: string }> };
  manifest.roles[0]!.runtime = 'acp:hermes';
  await writeFile(file, YAML.stringify(manifest));
  await assert.rejects(loadCrewPack(dir), /runtime acp:hermes is not implemented for active role/);
  manifest.roles[0]!.runtime = 'acp:codex';
  await writeFile(file, YAML.stringify(manifest));
  const candidate = await loadCrewPack(dir);
  assert.match(doctorCheckExecution(candidate).issues.join(' '), /acp:codex 已有候选适配器.*外部验收尚未完成/);
  assert.match(doctorCheckExecution(candidate, { purpose: 'runtime-test' }).issues.join(' '), /acp:codex 未在候选服务中启用/);
  assert.deepEqual(doctorCheckExecution(candidate,
    { purpose: 'runtime-test', availableRuntimes: new Set(['messages-tool-use', 'acp:codex']) }), { ok: true, issues: [] });
  assert.deepEqual(doctorCheckExecution(candidate, { purpose: 'offline-eval' }), { ok: true, issues: [] });
  manifest.roles[0]!.runtime = 'harness';
  await writeFile(file, YAML.stringify(manifest));
  const offline = await loadCrewPack(dir);
  assert.match(doctorCheckExecution(offline).issues.join(' '), /harness 仅供 CLI eval/);
  assert.match(doctorCheckExecution(offline,
    { purpose: 'runtime-test', availableRuntimes: new Set(['harness']) }).issues.join(' '), /harness 仅供 CLI eval/);
  assert.deepEqual(doctorCheckExecution(offline, { purpose: 'offline-eval' }), { ok: true, issues: [] });
});

test('pack parser rejects missing validator outputs and invalid release evidence before execution', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-contract-'));
  const dir = path.join(root, 'mvp-fullstack-crew');
  await cp(path.join(process.cwd(), 'crews/mvp-fullstack-crew'), dir, { recursive: true });
  const file = path.join(dir, 'workflow.yaml');
  const source = await readFile(file, 'utf8');
  const workflow = YAML.parse(source) as { nodes: Array<Record<string, unknown>> };
  const clarify = workflow.nodes.find((node) => node.id === 'clarify_scope')!;
  clarify.outputs = ['scope_brief'];
  await writeFile(file, YAML.stringify(workflow));
  await assert.rejects(loadCrewPack(dir), /max_three_clarify_questions requires a declared output artifactId/);

  const invalidRelease = YAML.parse(source) as { nodes: Array<Record<string, unknown>> };
  const gate = invalidRelease.nodes.find((node) => node.id === 'gate_release_accept')!;
  gate.releaseEvidence = { ...(gate.releaseEvidence as object), auditArtifactId: 'scope_brief' };
  await writeFile(file, YAML.stringify(invalidRelease));
  await assert.rejects(loadCrewPack(dir), /release audit artifact invalid/);

  const unknownValidator = YAML.parse(source) as { nodes: Array<Record<string, unknown>> };
  unknownValidator.nodes.find((node) => node.id === 'clarify_scope')!.validators = ['unknown_validator'];
  await writeFile(file, YAML.stringify(unknownValidator));
  await assert.rejects(loadCrewPack(dir), /unknown validator/);

  const noAutoRetry = YAML.parse(source) as { nodes: Array<Record<string, unknown>> };
  const review = noAutoRetry.nodes.find((node) => node.id === 'independent_audit')!;
  review.maxAutoRetries = 0;
  await writeFile(file, YAML.stringify(noAutoRetry));
  assert.equal((await loadCrewPack(dir)).workflow.nodes.find((node) => node.id === 'independent_audit')?.maxAutoRetries, 0);
  for (const invalid of [-1, 1.5]) {
    review.maxAutoRetries = invalid;
    await writeFile(file, YAML.stringify(noAutoRetry));
    await assert.rejects(loadCrewPack(dir), /invalid maxAutoRetries/);
  }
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
