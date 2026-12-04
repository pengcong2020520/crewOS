import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { doctorCheckEnv, doctorCheckExecution, runtimeCapabilities, type HostEnvironment } from '../packages/cli/src/doctor.js';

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
