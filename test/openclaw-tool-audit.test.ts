import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectOpenClawToolAudit } from '../apps/server/src/agents/openclaw-gateway-executor.js';

test('pinned tool start/result pair records only a completed file-tool enum', () => {
  let pending: ReadonlyMap<string, string> = new Map();
  for (const name of ['read', 'write', 'edit', 'apply_patch']) {
    const started = projectOpenClawToolAudit({ phase: 'start', name, toolCallId: `call_${name}`,
      args: { path: '/private/secret', content: 'credential-sentinel' } }, pending);
    assert.deepEqual(started.audit, { tool: name, phase: 'start', status: 'started' });
    pending = started.pending;
    const completed = projectOpenClawToolAudit({ phase: 'result', name, toolCallId: `call_${name}`,
      isError: false, result: 'credential-sentinel', meta: { path: '/private/secret' } }, pending);
    assert.deepEqual(completed.audit, { tool: name, phase: 'result', status: 'succeeded' });
    pending = completed.pending;
  }
  assert.equal(pending.size, 0);
});

test('failed, unpaired, duplicate, unknown and update events cannot claim a successful read', () => {
  const empty = new Map<string, string>();
  const unpaired = projectOpenClawToolAudit({ phase: 'result', name: 'read', toolCallId: 'call_a', isError: false }, empty);
  assert.equal(unpaired.audit.status, 'observed');
  const started = projectOpenClawToolAudit({ phase: 'start', name: 'read', toolCallId: 'call_a' }, empty);
  const duplicate = projectOpenClawToolAudit({ phase: 'start', name: 'read', toolCallId: 'call_a' }, started.pending);
  assert.equal(duplicate.audit.status, 'observed');
  const update = projectOpenClawToolAudit({ phase: 'update', name: 'read', toolCallId: 'call_a',
    partialResult: 'secret' }, started.pending);
  assert.equal(update.audit.status, 'observed');
  const wrongName = projectOpenClawToolAudit({ phase: 'result', name: 'write', toolCallId: 'call_a', isError: false }, update.pending);
  assert.equal(wrongName.audit.status, 'observed');
  assert.equal(wrongName.pending.size, 0);
  const failed = projectOpenClawToolAudit({ phase: 'result', name: 'read', toolCallId: 'call_a', isError: true }, started.pending);
  assert.deepEqual(failed.audit, { tool: 'read', phase: 'result', status: 'failed' });
  for (const raw of [null, [], { phase: 'result', name: 'read', toolCallId: 'call_a' },
    { phase: 'result', name: 'exec', toolCallId: 'call_a', isError: false },
    { phase: 'result', name: 'read', toolCallId: 'call_a\nsecret', isError: false },
    { phase: 'input_delta', name: 'read', toolCallId: 'call_a', isError: false }]) {
    assert.equal(projectOpenClawToolAudit(raw, started.pending).audit.status, 'observed');
  }
});

test('the persisted projection excludes tool arguments, results, paths, IDs and secrets', () => {
  const secret = 'supplier-key-sentinel';
  const start = projectOpenClawToolAudit({ phase: 'start', name: 'read', toolCallId: 'call_private',
    args: { path: '/home/private/.env', token: secret } }, new Map());
  const result = projectOpenClawToolAudit({ phase: 'result', name: 'read', toolCallId: 'call_private',
    isError: false, result: { token: secret, path: '/home/private/.env' },
    meta: { trace: secret }, toolErrorSummary: secret }, start.pending);
  const persisted = JSON.stringify([start.audit, result.audit]);
  assert.deepEqual(JSON.parse(persisted), [
    { tool: 'read', phase: 'start', status: 'started' },
    { tool: 'read', phase: 'result', status: 'succeeded' },
  ]);
  assert.doesNotMatch(persisted, /supplier-key-sentinel|\.env|call_private|"(?:args|result|meta|toolCallId)"\s*:/);
});
