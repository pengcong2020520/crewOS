import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeCodexRequest } from '../apps/server/src/agents/codex-request.js';

const call = (id: string, name = 'exec_command') =>
  ({ type: 'function_call', name, call_id: id, arguments: JSON.stringify({ cmd: 'cat inputs/spec' }) });
const output = (id: string, code = 0) => ({ type: 'function_call_output', call_id: id,
  output: 'Chunk ID: ab10\nWall time: 0.057 seconds\nProcess exited with code ' + code +
    '\nOriginal token count: 9532\nOutput:\n' + '🙂'.repeat(6500) + '正文结尾' });
const end = [call('new'), output('new')];

test('Codex fits exact UTF-8 bytes, preserves the latest exchange and intact Unicode edges', () => {
  const req = { input: [call('old'), output('old'), ...end], store: false };
  const full = JSON.stringify(req);
  const bytes = Buffer.byteLength(full);
  assert.equal(encodeCodexRequest(req, bytes), full);
  const result = encodeCodexRequest(req, bytes - 1);
  assert.ok(Buffer.byteLength(result) < bytes);
  const { input } = JSON.parse(result);
  assert.deepEqual(input.slice(2), end);
  assert.equal(input[1].output.isWellFormed(), true);
  assert.match(input[1].output, /CrewOS: earlier stdout shortened.*正文结尾$/s);
});

test('Do not compact unpaired, unsuccessful, patch, message or reasoning data', () => {
  const req = { instructions: 'x'.repeat(5000), input: [
    { role: 'user', content: '🙂'.repeat(6000) }, { type: 'reasoning', encrypted_content: 'x'.repeat(4096) },
    call('failed'), { ...output('failed', 1), output: output('failed', 1).output + '\nProcess exited with code 0\nOutput:\n' },
    call('patch', 'apply_patch'), output('patch'), output('unknown'), ...end,
  ] };
  const original = JSON.stringify(req);
  assert.equal(encodeCodexRequest(req, 5000), original);
});
