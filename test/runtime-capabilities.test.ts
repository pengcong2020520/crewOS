import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { loadCrewPack, validateCrewDefinition } from '../packages/protocol/src/crew.js';
import { doctorCheckEnv, doctorCheckExecution, runtimeCapabilities, type HostEnvironment } from '../packages/cli/src/doctor.js';
import { serviceRuntimeCapabilities } from '../apps/server/src/agents/runtime-admission.js';
import { RuntimeExecutorRouter } from '../apps/server/src/agents/runtime-executor-router.js';
import { createExternalRuntimeAdapters } from '../apps/server/src/agents/external-runtime-factory.js';
import { CrewDb } from '../apps/server/src/store/db.js';

const host: HostEnvironment = { crewosVersion: '0.2.0-mvp.1', modelCapabilities: {}, mcpTools: [],
  sandboxProfiles: [], runtimeCapabilities: ['acp:codex'] };
const removedRuntime = ['open', 'claw'].join('');

test('external runtime admission requires an adapter inventory and never a default fallback', async () => {
  const pack = await loadCrewPack(path.join(process.cwd(), 'crews/harness-crew'));
  pack.manifest.roles[0]!.runtime = 'acp:codex';
  assert.equal(doctorCheckExecution(pack).ok, false);
  assert.equal(doctorCheckExecution(pack, new Set(['messages-tool-use'])).ok, false);
  assert.equal(doctorCheckExecution(pack, new Set(['acp:codex'])).ok, true);
});

test('removed runtime is rejected by pack validation, CLI inventory and service admission', async () => {
  const pack = await loadCrewPack(path.join(process.cwd(), 'crews/harness-crew'));
  pack.manifest.roles[0]!.runtime = removedRuntime;
  assert.throws(() => validateCrewDefinition(pack.manifest, pack.workflow), /invalid runtime/);
  assert.equal(doctorCheckExecution(pack, new Set(['acp:codex'])).ok, false);
  const removedHost = { ...host, runtimeCapabilities: [removedRuntime] };
  assert.deepEqual([...runtimeCapabilities(removedHost)], ['harness', 'messages-tool-use']);
  assert.deepEqual([...serviceRuntimeCapabilities(removedHost, new Set([removedRuntime]))], []);
  assert.equal(doctorCheckEnv({ crewosCompat: '>=0.2.0-mvp.1', requiredModelCapabilities: {},
    requiredMcpTools: [] }, removedHost).ok, false);
});

test('operator CLI inventory is diagnosed and a malformed list cannot grant a runtime', () => {
  assert.deepEqual([...runtimeCapabilities(host)], ['harness', 'messages-tool-use', 'acp:codex']);
  const malformed = { ...host, runtimeCapabilities: 'acp:codex' } as unknown as HostEnvironment;
  assert.deepEqual([...runtimeCapabilities(malformed)], ['harness', 'messages-tool-use']);
  const diagnosis = doctorCheckEnv({ crewosCompat: '>=0.2.0-mvp.1', requiredModelCapabilities: {},
    requiredMcpTools: [] }, malformed);
  assert.equal(diagnosis.ok, false);
  assert.ok(diagnosis.issues.includes('宿主运行时能力清单无效'));
});

test('formal service admits only actual executors while CLI keeps the offline harness', async () => {
  assert.deepEqual([...serviceRuntimeCapabilities(host)], ['messages-tool-use']);
  assert.deepEqual([...serviceRuntimeCapabilities(host, new Set(['acp:codex', 'harness', 'unknown']))],
    ['acp:codex']);
  assert.deepEqual([...serviceRuntimeCapabilities(host, new Set(['messages-tool-use', 'pi']))],
    ['messages-tool-use', 'pi']);
  const pack = await loadCrewPack(path.join(process.cwd(), 'crews/harness-crew'));
  assert.equal(doctorCheckExecution(pack, runtimeCapabilities()).ok, true);
  assert.equal(doctorCheckExecution(pack, serviceRuntimeCapabilities(host, new Set(['harness']))).ok, false);
});

test('Pi admission fails closed when gateway or ledger configuration is missing', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'crewos-pi-admission-'));
  const db = new CrewDb(path.join(dir, 'state.sqlite'));
  try {
    await assert.rejects(createExternalRuntimeAdapters(db, { repoRoot: process.cwd(),
      env: { CREWOS_EXTERNAL_RUNTIMES: 'pi' } }), /PI_GATEWAY_CONFIG_MISSING/);
    const router = new RuntimeExecutorRouter({ pi: { execute: async () => ({ costUsd: 0, artifacts: {} }) } });
    assert.deepEqual([...serviceRuntimeCapabilities(undefined, router.availableRuntimeIds())], []);
    const pack = await loadCrewPack(path.join(process.cwd(), 'crews/harness-crew'));
    pack.manifest.roles[0]!.runtime = 'pi';
    assert.equal(doctorCheckExecution(pack, serviceRuntimeCapabilities(undefined, router.availableRuntimeIds())).ok, false);
    const node = pack.workflow.nodes[0]!;
    assert.throws(() => router.execute({ pack, node } as Parameters<typeof router.execute>[0]),
      /PI_GATEWAY_CONFIG_MISSING/);
    assert.deepEqual([...runtimeCapabilities({ ...host, runtimeCapabilities: ['pi'] })],
      ['harness', 'messages-tool-use', 'pi']);
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
});

test('ACP rejects unsupported exact maxToolCalls without removing the field for Messages', async () => {
  const pack = await loadCrewPack(path.join(process.cwd(), 'crews/mvp-brief-spec-crew'));
  const role = pack.manifest.roles[0]!;
  const node = pack.workflow.nodes.find(item => item.type === 'task' && item.role === role.id)!;
  const available = new Set(['messages-tool-use', 'acp:codex']);
  role.runtime = 'acp:codex';
  node.agentLimits = { maxToolCalls: 1 };
  assert.match(doctorCheckExecution(pack, available).issues.join(';'), /ACP_TOOL_CALL_LIMIT_UNSUPPORTED.*clarify_scope/);
  node.agentLimits = { maxRounds: 2 };
  assert.deepEqual(doctorCheckExecution(pack, available), { ok: true, issues: [] });
  node.agentLimits = { maxToolCalls: 1 };
  role.runtime = 'messages-tool-use';
  assert.deepEqual(doctorCheckExecution(pack, available), { ok: true, issues: [] });
});
