import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EgressLeaseStore, type LeaseApplication } from '../apps/server/src/gateway/egress-lease-store.js';
import { parseVendorUsage, startEgressLedgerProxy } from '../apps/server/src/gateway/egress-ledger-proxy.js';

const application = (suffix: string, extra: Partial<LeaseApplication> = {}): LeaseApplication => ({
  callerType: 'attempt', projectId: 'P-001', nodeId: 'build', attemptId: suffix,
  projectRemainingUsd: 2, maxRequests: 3, maxOutputTokens: 1024,
  maxRequestBytes: 4096, allowedModels: ['gpt-6-luna'], ...extra,
});
const completed = (costUsd: number) => ({ status: 'completed' as const, costUsd,
  balanceCostUsd: 0, inputTokens: 17, outputTokens: 4, cacheReadTokens: 2,
  rawSha256: 'a'.repeat(64), errorCode: null });
const vendorBody = (costUsd: number) => ({ id: 'resp_synthetic', status: 'completed', model: 'gpt-6-luna',
  output: [], usage: { input_tokens: 17, output_tokens: 4,
    input_tokens_details: { cached_tokens: 2 }, cost: 0, opencode: { list_cost: costUsd } } });

test('FULL WAL intent, dispatched CAS, exact charge once and recovery lock', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'crewos-egress-store-'));
  const file = path.join(dir, 'ledger.sqlite');
  let store = new EgressLeaseStore(file, .8);
  try {
    assert.deepEqual(store.durability(), { journalMode: 'wal', synchronous: 2 });
    const lease = store.register(application('a', { projectStepLimitUsd: .7, projectRemainingUsd: .6,
      nodeLimitUsd: .5 }));
    assert.equal(lease.budgetUsd, .5);
    assert.throws(() => store.register({ ...application('hidden'), budgetUsd: 20 } as LeaseApplication),
      /EGRESS_LEASE_INVALID/);
    assert.equal(lease.token.length, 64);
    assert.equal(store.getByToken(lease.token)?.attemptId, 'a');
    const rotated = store.register(application('a', { projectStepLimitUsd: .7,
      projectRemainingUsd: .6, nodeLimitUsd: .5 }));
    assert.equal(rotated.id, lease.id);
    assert.equal(store.getByToken(lease.token), undefined);
    assert.equal(store.getByToken(rotated.token)?.id, lease.id);
    const intent = store.beginRequest(rotated.id);
    assert.throws(() => store.register(application('a')), /EGRESS_LEASE_ALREADY_USED/);
    assert.equal(intent.status, 'started');
    assert.equal(intent.dispatched, 0);
    assert.throws(() => store.beginRequest(lease.id), /EGRESS_LEASE_BUSY/);
    store.markDispatched(intent.requestId);
    assert.equal(store.getReceipt(intent.requestId)?.dispatched, 1);
    assert.equal(store.finalizeReceipt(intent.requestId, completed(.012345)).chargeDeltaUsd, .012345);
    assert.equal(store.finalizeReceipt(intent.requestId, completed(.012345)).chargeDeltaUsd, 0);
    assert.equal(store.getLease(lease.id)?.spentUsd, .012345);
    assert.throws(() => store.finalizeReceipt(intent.requestId, completed(.03)), /EGRESS_RECEIPT_CONFLICT/);
    const incomplete = store.beginRequest(lease.id);
    store.markDispatched(incomplete.requestId);
    store.close();
    store = new EgressLeaseStore(file, .8);
    assert.equal(store.getReceipt(incomplete.requestId)?.status, 'unknown');
    assert.equal(store.getLease(lease.id)?.lockedReason, 'EGRESS_RECOVERY_UNKNOWN');
    assert.throws(() => store.beginRequest(lease.id), /EGRESS_LEASE_BLOCKED/);
    const low = store.register(application('low', { projectRemainingUsd: .001 }));
    assert.throws(() => store.beginRequest(low.id), /EGRESS_BUDGET_BLOCKED/);
    const raised = store.register(application('raised', { projectStepLimitUsd: .9, projectRemainingUsd: 2 }));
    assert.equal(raised.budgetUsd, .8);
    const defaultStep = store.register(application('default'));
    assert.equal(defaultStep.budgetUsd, .45);
    assert.equal(store.register(application('chat', { callerType: 'chat', nodeId: 'discussion' })).callerType, 'chat');
    assert.equal(store.register(application('eval', { callerType: 'eval', nodeId: 'job' })).callerType, 'eval');
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});

test('raw JSON and SSE settle 3-tier cost honestly while failing closed on malformed or incomplete frames', () => {
  const json = Buffer.from(JSON.stringify(vendorBody(.012345)));
  assert.equal(parseVendorUsage(json, 'application/json').costUsd, .012345);
  assert.equal(parseVendorUsage(json, 'application/json').costSource, 'vendor_receipt');
  assert.equal(parseVendorUsage(json, 'application/json').balanceCostUsd, 0);
  const stream = Buffer.from(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created' })}\n\n`
    + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: vendorBody(.023456) })}\n\n`
    + 'data: [DONE]\n\n');
  assert.equal(parseVendorUsage(stream, 'text/event-stream').costUsd, .023456);
  // Malformed opencode receipt fails closed
  assert.throws(() => parseVendorUsage(Buffer.from(JSON.stringify({ ...vendorBody(.01),
    usage: { input_tokens: 17, output_tokens: 4, input_tokens_details: { cached_tokens: 2 }, cost: 0, opencode: {} } })),
  'application/json'), /EGRESS_USAGE_UNKNOWN/);
  // Standard OpenAI usage without opencode settles honestly as unpriced_tokens ($0) or configured_rate
  const standardJson = Buffer.from(JSON.stringify({
    id: 'resp_std', status: 'completed', model: 'qwen3:8b-local', output: [],
    usage: { input_tokens: 1000, output_tokens: 500 },
  }));
  const unpriced = parseVendorUsage(standardJson, 'application/json');
  assert.equal(unpriced.costUsd, 0);
  assert.equal(unpriced.costSource, 'unpriced_tokens');
  assert.equal(unpriced.inputTokens, 1000);
  assert.equal(unpriced.outputTokens, 500);
  const rated = parseVendorUsage(standardJson, 'application/json', {
    rates: { inputCostPerMillion: 2, outputCostPerMillion: 6 },
  });
  assert.equal(rated.costUsd, 0.005);
  assert.equal(rated.costSource, 'configured_rate');
  // Missing terminal frame or non-max_output_tokens incomplete still fails closed
  assert.throws(() => parseVendorUsage(Buffer.from('data: {"type":"response.created"}\n\n'),
    'text/event-stream'), /EGRESS_VENDOR_INCOMPLETE/);
  assert.throws(() => parseVendorUsage(Buffer.from(JSON.stringify({ ...vendorBody(.01), status: 'incomplete' })),
    'application/json'), /EGRESS_VENDOR_INCOMPLETE/);
  // Clean max_output_tokens truncation settles with finishReason='length' and incompleteReason='max_output_tokens'
  const truncated = parseVendorUsage(Buffer.from(JSON.stringify({
    ...vendorBody(.01), status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
  })), 'application/json');
  assert.equal(truncated.finishReason, 'length');
  assert.equal(truncated.incompleteReason, 'max_output_tokens');
  assert.equal(truncated.costUsd, .01);
});

test('proxy persists completed receipt before response and closes EOF as unknown 502', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'crewos-egress-proxy-'));
  const store = new EgressLeaseStore(path.join(dir, 'ledger.sqlite'));
  let hits = 0;
  const supplier = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { max_output_tokens: number; store: boolean };
    assert.equal(body.max_output_tokens, 1024);
    assert.equal(body.store, false);
    hits++;
    if (req.headers['x-synthetic-mode'] === 'eof') { req.socket.destroy(); return; }
    if (['cancel', 'timeout'].includes(String(req.headers['x-synthetic-mode']))) return;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(vendorBody(.012345)));
  });
  await new Promise<void>(resolve => supplier.listen(0, '127.0.0.1', resolve));
  const supplierPort = (supplier.address() as { port: number }).port;
  const key = 'synthetic-supplier-key';
  const internal = 'synthetic-internal-token-32-bytes';
  const admin = 'synthetic-admin-token-32-bytes--';
  const proxy = await startEgressLedgerProxy({ store, apiKey: key, internalToken: internal, adminToken: admin,
    upstreamBaseUrl: `http://127.0.0.1:${supplierPort}`, port: 0, timeoutMs: 1000,
    fetchImpl: (url, init) => {
      const body = JSON.parse(Buffer.from(init?.body as Uint8Array).toString('utf8')) as { input?: string };
      const headers = new Headers(init?.headers);
      headers.set('x-synthetic-mode', ['eof', 'cancel', 'timeout'].includes(body.input ?? '') ? body.input! : 'ok');
      return fetch(url, { ...init, headers });
    } });
  const register = async (suffix: string) => {
    const response = await fetch(`${proxy.baseUrl}/admin/leases`, { method: 'POST',
      headers: { 'x-crewos-admin-token': admin, 'content-type': 'application/json' },
      body: JSON.stringify(application(suffix)) });
    assert.equal(response.status, 201);
    return response.json() as Promise<{ id: string; token: string }>;
  };
  const send = (token: string, input: string) => fetch(`${proxy.baseUrl}/v1/responses`, { method: 'POST',
    headers: { authorization: `Bearer ${internal}`, 'content-type': 'application/json', 'x-crewos-lease': token },
    body: JSON.stringify({ model: 'gpt-6-luna', input }) });
  try {
    const one = await register('success');
    const answer = await send(one.token, 'ok');
    assert.equal(answer.status, 200);
    assert.equal((await answer.json() as { usage: { opencode: { list_cost: number } } }).usage.opencode.list_cost,
      .012345);
    assert.equal(store.receipts(one.id)[0]?.status, 'completed');
    assert.equal(store.getLease(one.id)?.spentUsd, .012345);
    const remote = await fetch(`${proxy.baseUrl}/v1/responses`, { method: 'POST',
      headers: { authorization: `Bearer ${internal}`, 'content-type': 'application/json',
        'x-crewos-lease': one.token },
      body: JSON.stringify({ model: 'gpt-6-luna', input: [{ type: 'input_image', image_url: 'https://example.invalid/x' }] }) });
    assert.equal(remote.status, 400); await remote.body?.cancel();
    assert.equal(store.receipts(one.id).length, 1);
    const two = await register('eof');
    const failure = await send(two.token, 'eof');
    assert.equal(failure.status, 502);
    assert.match(await failure.text(), /EGRESS_VENDOR_INTERRUPTED/);
    assert.equal(store.receipts(two.id)[0]?.status, 'unknown');
    const again = await send(two.token, 'ok');
    assert.equal(again.status, 409);
    assert.equal(hits, 2);
    const cancelled = await register('cancel');
    const pending = send(cancelled.token, 'cancel');
    for (let i = 0; hits < 3 && i < 200; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(hits, 3);
    const stop = await fetch(`${proxy.baseUrl}/admin/leases/${cancelled.id}/cancel`, { method: 'POST',
      headers: { 'x-crewos-admin-token': admin } });
    assert.equal(stop.status, 200); await stop.body?.cancel();
    assert.equal((await pending).status, 502);
    assert.equal(store.receipts(cancelled.id)[0]?.status, 'unknown');
    const timedOut = await register('timeout');
    assert.equal((await send(timedOut.token, 'timeout')).status, 502);
    assert.equal(store.receipts(timedOut.id)[0]?.status, 'unknown');
    assert.equal(hits, 4);
  } finally {
    await proxy.close();
    supplier.closeAllConnections();
    await new Promise<void>(resolve => supplier.close(() => resolve()));
    store.close(); await rm(dir, { recursive: true, force: true });
  }
});

test('only the Go egress carries a stable session, with a lease-scoped fallback', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'crewos-egress-session-'));
  const store = new EgressLeaseStore(path.join(dir, 'ledger.sqlite'));
  const internal = 'synthetic-internal-token-32-bytes';
  try {
    for (const [i, base] of ['https://opencode.ai/inference/go/openai/v1', 'https://example.org/v1'].entries()) {
      const seen: Array<string | null> = [];
      const proxy = await startEgressLedgerProxy({
        store, apiKey: 'synthetic-supplier-key', internalToken: internal, adminToken: 'synthetic-admin-token-32-bytes--', // privacy-check: allow credential synthetic fixture
        upstreamBaseUrl: base, port: 0, fetchImpl: async (_url, init) => {
          seen.push(new Headers(init?.headers).get('x-opencode-session'));
          return Response.json(vendorBody(.002));
        },
      });
      try {
        const lease = store.register(application('sid-' + i, { maxRequests: 4 }));
        for (const headers of [{ 'x-opencode-session': 'crew-a' }, { 'x-bf-eh-x-opencode-session': 'crew-b' },
          { 'x-opencode-session': 'invalid value' }, {}] as Record<string, string>[]) {
          const r = await fetch(proxy.baseUrl + '/v1/responses', { method: 'POST',
            headers: { authorization: 'Bearer ' + internal, 'content-type': 'application/json',
              'x-crewos-lease': lease.token, ...headers },
            body: JSON.stringify({ model: 'gpt-6-luna', input: 'ok' }) });
          assert.equal(r.status, 200);
          await r.text();
        }
        const fallback = 'crewos-' + lease.id;
        assert.deepEqual(seen, i === 0 ? ['crew-a', 'crew-b', fallback, fallback] : [null, null, null, null]);
        assert.equal(store.receipts(lease.id).length, 4);
      } finally { await proxy.close(); }
    }
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});
