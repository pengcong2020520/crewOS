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

test('the pinned OpenAI Responses call|fc ID pairs one real file-tool result without persisting its ID', () => {
  const ids = [
    `call_${'a'.repeat(32)}|fc_${'b'.repeat(50)}`,
    `call_${'a'.repeat(59)}|fc_${'b'.repeat(61)}`,
  ];
  for (const id of ids) {
    const started = projectOpenClawToolAudit({ phase: 'start', name: 'read', toolCallId: id,
      args: { path: '/private/sentinel' } }, new Map());
    assert.deepEqual(started.audit, { tool: 'read', phase: 'start', status: 'started' });
    assert.equal(started.pending.get(id), 'read');
    const completed = projectOpenClawToolAudit({ phase: 'result', name: 'read', toolCallId: id,
      isError: false, result: { content: 'secret-sentinel' } }, started.pending);
    assert.deepEqual(completed.audit, { tool: 'read', phase: 'result', status: 'succeeded' });
    assert.equal(completed.pending.size, 0);
    assert.doesNotMatch(JSON.stringify([started.audit, completed.audit]), /call_|fc_|private|secret-sentinel/);
  }
});

test('malformed composite IDs and unpaired run, call or name remain observed', () => {
  const valid = 'call_valid|fc_valid';
  for (const id of ['call_a|fc_b|extra', 'call_a|fc_b\n', 'call_a|other_b',
    'call_a|fc_', 'call_|fc_b', `call_${'a'.repeat(60)}|fc_b`,
    `call_a|fc_${'b'.repeat(62)}`, 'call_a|fc_非ASCII']) {
    const projected = projectOpenClawToolAudit({ phase: 'start', name: 'read', toolCallId: id }, new Map());
    assert.equal(projected.audit.status, 'observed');
    assert.equal(projected.pending.size, 0);
  }
  const started = projectOpenClawToolAudit({ phase: 'start', name: 'read', toolCallId: valid }, new Map());
  assert.equal(started.audit.status, 'started');
  assert.equal(projectOpenClawToolAudit({ phase: 'result', name: 'read', toolCallId: valid,
    isError: false }, new Map()).audit.status, 'observed'); // a different run has no start
  assert.equal(projectOpenClawToolAudit({ phase: 'result', name: 'read', toolCallId: 'call_other|fc_valid',
    isError: false }, started.pending).audit.status, 'observed');
  assert.equal(projectOpenClawToolAudit({ phase: 'result', name: 'write', toolCallId: valid,
    isError: false }, started.pending).audit.status, 'observed');
  assert.equal(projectOpenClawToolAudit({ phase: 'result', name: 'read', toolCallId: valid,
    isError: undefined }, started.pending).audit.status, 'observed');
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
