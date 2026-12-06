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
  sandboxProfiles: [], runtimeCapabilities: ['pi'] };
const retiredRuntime = ['a', 'cp', 'codex'].join(':');
const removedRuntimes = [['open', 'claw'].join(''), ['messages', 'tool', 'use'].join('-'), retiredRuntime];

test('external runtime admission requires an adapter inventory and never a default fallback', async () => {
  const pack = await loadCrewPack(path.join(process.cwd(), 'crews/harness-crew'));
  pack.manifest.roles[0]!.runtime = 'pi';
  assert.equal(doctorCheckExecution(pack).ok, false);
  assert.equal(doctorCheckExecution(pack, new Set(['pi'])).ok, true);
  assert.equal(doctorCheckExecution(pack, new Set<string>()).ok, false);
});

test('removed runtimes are rejected by pack validation, CLI inventory and service admission', async () => {
  for (const removedRuntime of removedRuntimes) {
    const pack = await loadCrewPack(path.join(process.cwd(), 'crews/harness-crew'));
    pack.manifest.roles[0]!.runtime = removedRuntime;
    assert.throws(() => validateCrewDefinition(pack.manifest, pack.workflow), /invalid runtime/);
    assert.equal(doctorCheckExecution(pack, new Set(['pi'])).ok, false);
    const removedHost = { ...host, runtimeCapabilities: [removedRuntime] };
    assert.deepEqual([...runtimeCapabilities(removedHost)], ['harness']);
    assert.deepEqual([...serviceRuntimeCapabilities(removedHost, new Set([removedRuntime]))], []);
    assert.equal(doctorCheckEnv({ crewosCompat: '>=0.2.0-mvp.1', requiredModelCapabilities: {},
      requiredMcpTools: [] }, removedHost).ok, false);
  }
});

test('operator CLI inventory is diagnosed and a malformed list cannot grant a runtime', () => {
  assert.deepEqual([...runtimeCapabilities(host)], ['harness', 'pi']);
  const malformed = { ...host, runtimeCapabilities: 'pi' } as unknown as HostEnvironment;
  assert.deepEqual([...runtimeCapabilities(malformed)], ['harness']);
  const diagnosis = doctorCheckEnv({ crewosCompat: '>=0.2.0-mvp.1', requiredModelCapabilities: {},
    requiredMcpTools: [] }, malformed);
  assert.equal(diagnosis.ok, false);
  assert.ok(diagnosis.issues.includes('宿主运行时能力清单无效'));
});

test('formal service admits only actual executors while CLI keeps the offline harness', async () => {
  assert.deepEqual([...serviceRuntimeCapabilities(host)], []);
  assert.deepEqual([...serviceRuntimeCapabilities(host, new Set(['pi', 'harness', 'unknown']))],
    ['pi']);
  assert.deepEqual([...serviceRuntimeCapabilities(host, new Set(['pi']))], ['pi']);
  const pack = await loadCrewPack(path.join(process.cwd(), 'crews/harness-crew'));
  assert.equal(doctorCheckExecution(pack, runtimeCapabilities()).ok, true);
  assert.equal(doctorCheckExecution(pack, serviceRuntimeCapabilities(host, new Set(['harness']))).ok, false);
});

test('Pi admission fails closed when gateway or ledger configuration is missing', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'crewos-pi-admission-'));
  const db = new CrewDb(path.join(dir, 'state.sqlite'));
  try {
    await assert.rejects(createExternalRuntimeAdapters(db, {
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
      ['harness', 'pi']);
    assert.deepEqual([...runtimeCapabilities({ ...host, runtimeCapabilities: ['pi', 'codex'] })],
      ['harness', 'pi', 'codex']);
    const codexRouter = new RuntimeExecutorRouter({ codex: { execute: async () => ({ costUsd: 0, artifacts: {} }) } });
    assert.deepEqual([...serviceRuntimeCapabilities({ ...host, runtimeCapabilities: ['pi', 'codex'] }, codexRouter.availableRuntimeIds())], []);
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
});

test('Pi keeps the generic maxToolCalls field and the retired runtime is rejected everywhere', async () => {
  const pack = await loadCrewPack(path.join(process.cwd(), 'crews/mvp-brief-spec-crew'));
  const role = pack.manifest.roles[0]!;
  const node = pack.workflow.nodes.find(item => item.type === 'task' && item.role === role.id)!;
  assert.equal(role.runtime, 'pi');
  node.agentLimits = { maxToolCalls: 1 };
  assert.deepEqual(doctorCheckExecution(pack, new Set(['pi'])), { ok: true, issues: [] });
  role.runtime = retiredRuntime;
  assert.throws(() => validateCrewDefinition(pack.manifest, pack.workflow), /invalid runtime/);
  assert.deepEqual([...runtimeCapabilities({ ...host, runtimeCapabilities: [retiredRuntime] })], ['harness']);
  assert.deepEqual([...serviceRuntimeCapabilities({ ...host, runtimeCapabilities: [retiredRuntime] },
    new Set([retiredRuntime]))], []);
  assert.equal(doctorCheckEnv({ crewosCompat: '>=0.2.0-mvp.1', requiredModelCapabilities: {},
    requiredMcpTools: [] }, { ...host, runtimeCapabilities: [retiredRuntime] }).ok, false);
});
