import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { doctorCheckEnv, doctorCheckExecution, runtimeCapabilities, type HostEnvironment } from '../packages/cli/src/doctor.js';
import { serviceRuntimeCapabilities } from '../apps/server/src/agents/runtime-admission.js';

test('external runtime admission requires an explicit adapter inventory and never a default fallback', async () => {
  const pack = await loadCrewPack(path.join(process.cwd(), 'crews/harness-crew'));
  pack.manifest.roles[0]!.runtime = 'openclaw';
  assert.equal(doctorCheckExecution(pack).ok, false);
  assert.equal(doctorCheckExecution(pack, new Set(['messages-tool-use'])).ok, false);
  assert.equal(doctorCheckExecution(pack, new Set(['openclaw'])).ok, true);
  pack.manifest.roles[0]!.runtime = 'acp:codex';
  assert.equal(doctorCheckExecution(pack, new Set(['openclaw'])).ok, false);
  assert.equal(doctorCheckExecution(pack, new Set(['acp:codex'])).ok, true);
});

test('operator CLI inventory is diagnosed and a malformed list does not accidentally grant a runtime', () => {
  const host: HostEnvironment = { crewosVersion: '0.2.0-mvp.1', modelCapabilities: {}, mcpTools: [], sandboxProfiles: [],
    runtimeCapabilities: ['openclaw', 'acp:codex'] };
  assert.deepEqual([...runtimeCapabilities(host)], ['harness', 'messages-tool-use', 'openclaw', 'acp:codex']);
  const malformed = { ...host, runtimeCapabilities: 'openclaw' } as unknown as HostEnvironment;
  assert.deepEqual([...runtimeCapabilities(malformed)], ['harness', 'messages-tool-use']);
  const diagnosis = doctorCheckEnv({ crewosCompat: '>=0.2.0-mvp.1', requiredModelCapabilities: {}, requiredMcpTools: [] }, malformed);
  assert.equal(diagnosis.ok, false);
  assert.ok(diagnosis.issues.includes('宿主运行时能力清单无效'));
});

test('formal service admits only its actual executor inventory while CLI keeps the offline harness', async () => {
  const host: HostEnvironment = { crewosVersion: '0.2.0-mvp.1', modelCapabilities: {}, mcpTools: [], sandboxProfiles: [],
    runtimeCapabilities: ['openclaw', 'acp:codex'] };
  assert.deepEqual([...runtimeCapabilities(host)], ['harness', 'messages-tool-use', 'openclaw', 'acp:codex']);
  assert.deepEqual([...serviceRuntimeCapabilities(host)], ['messages-tool-use']);
  assert.deepEqual([...serviceRuntimeCapabilities(host, new Set(['openclaw', 'harness', 'unknown']))],
    ['messages-tool-use', 'openclaw']);
  const pack = await loadCrewPack(path.join(process.cwd(), 'crews/harness-crew'));
  assert.equal(doctorCheckExecution(pack, runtimeCapabilities()).ok, true);
  assert.equal(doctorCheckExecution(pack, serviceRuntimeCapabilities(host, new Set(['harness']))).ok, false);
});

test('external runtimes reject unsupported exact maxToolCalls without removing the field for Messages', async () => {
  const pack = await loadCrewPack(path.join(process.cwd(), 'crews/mvp-brief-spec-crew'));
  const role = pack.manifest.roles[0]!;
  const node = pack.workflow.nodes.find(item => item.type === 'task' && item.role === role.id)!;
  const available = new Set(['messages-tool-use', 'openclaw', 'acp:codex']);
  role.runtime = 'openclaw';
  node.agentLimits = { maxToolCalls: 1 };
  assert.match(doctorCheckExecution(pack, available).issues.join(';'), /GATEWAY_MAX_TOOL_CALLS_UNSUPPORTED.*clarify_scope/);
  node.agentLimits = { maxRounds: 2 };
  assert.deepEqual(doctorCheckExecution(pack, available), { ok: true, issues: [] });
  node.agentLimits = { maxToolCalls: 1 };
  role.runtime = 'acp:codex';
  assert.match(doctorCheckExecution(pack, available).issues.join(';'), /ACP_TOOL_CALL_LIMIT_UNSUPPORTED.*clarify_scope/);
  role.runtime = 'messages-tool-use';
  assert.deepEqual(doctorCheckExecution(pack, available), { ok: true, issues: [] });
});
