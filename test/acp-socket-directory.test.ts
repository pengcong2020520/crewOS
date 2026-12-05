import assert from 'node:assert/strict';
import { appendFile, chmod, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { test } from 'node:test';
import path from 'node:path';
import { createPrivateAcpSocketDirectory } from '../apps/server/src/agents/acp-socket-directory.js';
import { claimModelBrokerSession, startModelResponseBroker, type ModelBrokerReceipt } from '../apps/server/src/agents/model-response-broker.js';

async function parent() { return realpath(await mkdtemp('/tmp/crewos-uds-unit-')); }
const uid = process.getuid!();

test('long durable attempt keeps claims/receipts while a short private UDS authenticates and closes without supplier access', async () => {
  const root = await parent();
  const stage = path.join(root, 'workspace', 'p'.repeat(100), 'roles', 'smoke-operator', 'scratch', '.acp-attempts', 'a'.repeat(64));
  await mkdir(stage, { recursive: true, mode: 0o700 });
  assert(Buffer.byteLength(path.join(stage, 'broker.sock')) > 108, 'the old workspace socket would fail');
  const sockets = await createPrivateAcpSocketDirectory(root, uid);
  const receiptFile = path.join(stage, 'receipts.jsonl'); const receipts: ModelBrokerReceipt[] = [];
  let localReplies = 0;
  const broker = await startModelResponseBroker({ apiKey: 'fixture-parent-only', sessionId: 'long-stage', unixSocketPath: sockets.socketPath,
    claimSession: () => claimModelBrokerSession(path.join(stage, 'session.claim')), readReceipts: async () => receipts,
    recordReceipt: async r => { receipts.push(r); await appendFile(receiptFile, JSON.stringify(r) + '\n', { mode: 0o600 }); },
    fetchImpl: async () => { localReplies++; return new Response(JSON.stringify({ status: 'completed', usage: {
      input_tokens: 1, output_tokens: 1, input_tokens_details: { cached_tokens: 0 }, opencode: { list_cost: 0 },
    } }), { headers: { 'content-type': 'application/json' } }); } });
  const request = (capability: string) => new Promise<number>((resolve, reject) => {
    const req = http.request({ socketPath: sockets.socketPath, method: 'POST', path: '/v1/responses',
      headers: { host: '127.0.0.1:4013', authorization: `Bearer ${capability}`, 'content-type': 'application/json' } }, res => {
      res.resume(); res.on('end', () => resolve(res.statusCode!));
    }); req.on('error', reject); req.end(JSON.stringify({ model: 'gpt-6-luna', input: 'fixture' }));
  });
  try {
    assert(Buffer.byteLength(sockets.socketPath) < 108);
    assert.equal((await lstat(sockets.directory)).mode & 0o7777, 0o700);
    assert.equal((await lstat(sockets.socketPath)).mode & 0o777, 0o666);
    assert.equal(await request('wrong'), 401); assert.equal(localReplies, 0);
    assert.equal(await sockets.cleanup({ brokerClosed: false, containerClean: true }), false);
    assert.equal(await request(broker.capability), 200); assert.equal(localReplies, 1, 'only an injected local reply; no external fetch');
    assert.equal(broker.snapshot().unknown, 0);
    await broker.close();
    assert.equal(await sockets.cleanup({ brokerClosed: true, containerClean: false }), false);
    assert((await lstat(sockets.directory)).isDirectory(), 'uncertain container closure retains the exact private directory');
    assert.equal(await sockets.cleanup({ brokerClosed: true, containerClean: true }), true);
    await assert.rejects(lstat(sockets.directory), { code: 'ENOENT' });
    assert.equal((await readFile(receiptFile, 'utf8')).trim().split('\n').length, 2);
    assert((await readFile(path.join(stage, 'session.claim'), 'utf8')).length > 0);
  } finally { await broker.close(); await sockets.cleanup({ brokerClosed: true, containerClean: true }); await rm(root, { recursive: true, force: true }); }
});

test('unsafe runtime parents, overlong roots and replaced directories are refused without removing other assets', async () => {
  const root = await parent();
  try {
    await chmod(root, 0o755);
    await assert.rejects(createPrivateAcpSocketDirectory(root, uid), /RUNTIME_UNSAFE/);
    await chmod(root, 0o700);
    await assert.rejects(createPrivateAcpSocketDirectory(root, uid + 1), /RUNTIME_UNSAFE/);
    const linked = root + '-link'; await symlink(root, linked);
    try { await assert.rejects(createPrivateAcpSocketDirectory(linked, uid), /RUNTIME_UNSAFE/); }
    finally { await rm(linked); }
    const long = path.join(root, 'z'.repeat(100)); await mkdir(long, { mode: 0o700 });
    await assert.rejects(createPrivateAcpSocketDirectory(long, uid), /PATH_TOO_LONG/);
    const sockets = await createPrivateAcpSocketDirectory(root, uid);
    await writeFile(path.join(sockets.directory, 'do-not-delete'), 'private evidence', { mode: 0o600 });
    await assert.rejects(sockets.cleanup({ brokerClosed: true, containerClean: true }), /DIRECTORY_UNSAFE/);
    assert.equal(await readFile(path.join(sockets.directory, 'do-not-delete'), 'utf8'), 'private evidence');
    await rm(path.join(sockets.directory, 'do-not-delete'));
    assert.equal(await sockets.cleanup({ brokerClosed: true, containerClean: true }), true);
    const replaced = await createPrivateAcpSocketDirectory(root, uid);
    const original = replaced.directory + '-original'; await rename(replaced.directory, original);
    await mkdir(replaced.directory, { mode: 0o700 });
    await assert.rejects(replaced.cleanup({ brokerClosed: true, containerClean: true }), /DIRECTORY_UNSAFE/);
    assert((await lstat(original)).isDirectory());
    await rm(replaced.directory, { recursive: true }); await rename(original, replaced.directory);
    assert.equal(await replaced.cleanup({ brokerClosed: true, containerClean: true }), true);
  } finally { await rm(root, { recursive: true, force: true }); }
});
