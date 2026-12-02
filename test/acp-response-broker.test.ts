import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { claimAcpBrokerSession, startAcpResponseBroker, type AcpBrokerReceipt, type AcpResponseBroker } from '../apps/server/src/agents/acp-response-broker.js';

function response(cost = .001): Response {
  return new Response(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: {
    id: 'response-one', usage: { input_tokens: 40, output_tokens: 5, cost: 0,
      opencode: { list_cost: cost }, input_tokens_details: { cached_tokens: 20 } },
  } })}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
}
function request(broker: AcpResponseBroker, body: unknown = { model: 'gpt-6-luna', input: 'synthetic task' },
  extra: RequestInit = {}): Promise<Response> {
  return fetch(`${broker.baseUrl}/responses`, { method: 'POST',
    headers: { authorization: `Bearer ${broker.capability}`, 'content-type': 'application/json' },
    body: JSON.stringify(body), ...extra });
}

test('ACP broker binds one loopback capability to a fixed vendor and records trusted Responses usage', async () => {
  const receipts: AcpBrokerReceipt[] = [];
  let calls = 0;
  const broker = await startAcpResponseBroker({ claimSession: async () => {}, apiKey: 'test-provider-secret', sessionId: 'synthetic-role-session', readReceipts: async () => receipts,
    recordReceipt: async (receipt) => { receipts.push(receipt); },
    fetchImpl: async (url, init) => {
      calls++;
      assert.equal(receipts[0]?.status, 'started');
      assert.equal(String(url), 'https://opencode.ai/inference/go/openai/v1/responses');
      assert.equal(init?.redirect, 'error');
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('authorization'), 'Bearer test-provider-secret');
      assert.equal(headers.get('x-opencode-session'), 'synthetic-role-session');
      const body = JSON.parse(String(init?.body));
      assert.equal(body.max_output_tokens, 512);
      assert.equal(body.store, false);
      assert.equal(body.tool_choice, 'none');
      assert.equal(body.parallel_tool_calls, false);
      assert.equal(body.client_metadata, undefined);
      assert.deepEqual(body.include, ['reasoning.encrypted_content']);
      return response();
    } });
  try {
    assert.equal((await request(broker, { model: 'gpt-6-luna', input: 'synthetic task',
      include: ['reasoning.encrypted_content'], client_metadata: { diagnostic: 'synthetic client only' } })).status, 200);
    assert.equal(calls, 1);
    assert.equal(receipts[1]?.status, 'completed');
    assert.equal(receipts[1]?.costUsd, .001);
    assert.equal(receipts[1]?.balanceCostUsd, 0);
    assert.equal(receipts[1]?.inputTokens, 40);
    assert.equal(receipts[1]?.cacheReadTokens, 20);
    assert.deepEqual(broker.snapshot(), { attempted: 1, completed: 1, unknown: 0, costUsd: .001 });
    assert.equal(JSON.stringify(receipts).includes('test-provider-secret'), false);
  } finally { await broker.close(); }
});

test('ACP broker refuses wrong capability, routes, model, remote tools and oversized input before vendor traffic', async () => {
  let calls = 0;
  const broker = await startAcpResponseBroker({ claimSession: async () => {}, apiKey: 'test-secret', sessionId: 'test', readReceipts: async () => [],
    recordReceipt: async () => {}, fetchImpl: async () => { calls++; return response(); } });
  try {
    assert.equal((await request(broker, undefined, { headers: { authorization: 'Bearer wrong' } })).status, 401);
    assert.equal((await fetch(`${broker.baseUrl}/models`, {
      headers: { authorization: `Bearer ${broker.capability}` } })).status, 403);
    for (const body of [
      { model: 'other', input: 'task' },
      { model: 'gpt-6-luna', input: 'task', tools: [{ type: 'web_search' }] },
      { model: 'gpt-6-luna', input: 'task', max_output_tokens: 513 },
      { model: 'gpt-6-luna', input: 'task', previous_response_id: 'external' },
      { model: 'gpt-6-luna', input: 'task', prompt: { id: 'saved-vendor-template' } },
      { model: 'gpt-6-luna', input: 'task', service_tier: 'priority' },
      ...[null, 'reasoning.encrypted_content', ['other'], ['reasoning.encrypted_content', 'other'],
        ['reasoning.encrypted_content', 'reasoning.encrypted_content']].map(include => ({ model: 'gpt-6-luna', input: 'task', include })),
      { model: 'gpt-6-luna', input: 'task', client_metadata: { value: 42 } },
      { model: 'gpt-6-luna', input: 'task', client_metadata: { value: 'x'.repeat(1025) } },
      { model: 'gpt-6-luna', input: [{ type: 'input_image', image_url: 'https://example.test/' }] },
      { model: 'gpt-6-luna', input: 'x'.repeat(16 * 1024) },
    ]) assert.equal((await request(broker, body)).status, 400);
    assert.equal(calls, 0);
  } finally { await broker.close(); }
});

test('ACP broker refuses a restarted session with any persisted intent', async () => {
  let calls = 0;
  await assert.rejects(startAcpResponseBroker({ claimSession: async () => {}, apiKey: 'test-secret', sessionId: 'reused',
    readReceipts: async () => [{ requestId: 'pending-before-crash', ordinal: 1, status: 'started' }],
    recordReceipt: async () => {}, fetchImpl: async () => { calls++; return response(); } }),
  /ACP_BROKER_SESSION_HAS_HISTORY/);
  assert.equal(calls, 0);
});

test('ACP broker preserves cost from an incomplete terminal response and blocks repeats', async () => {
  const receipts: AcpBrokerReceipt[] = [];
  const broker = await startAcpResponseBroker({ claimSession: async () => {}, apiKey: 'test-secret', sessionId: 'incomplete',
    readReceipts: async () => [], recordReceipt: async (receipt) => { receipts.push(receipt); },
    fetchImpl: async () => new Response(`data: ${JSON.stringify({ type: 'response.incomplete', response: {
      status: 'incomplete', usage: { input_tokens: 30, output_tokens: 512, cost: 0,
        opencode: { list_cost: .002 } },
    } })}\n\n`, { headers: { 'content-type': 'text/event-stream' } }) });
  try {
    assert.equal((await request(broker)).status, 502);
    assert.equal(broker.snapshot().costUsd, .002);
    assert.equal(broker.snapshot().unknown, 0);
    assert.equal(receipts.at(-1)?.errorCode, 'ACP_BROKER_VENDOR_INCOMPLETE');
    assert.equal((await request(broker)).status, 409);
  } finally { await broker.close(); }
});

test('ACP broker close destroys a slow chunked incoming body before it can reach the vendor', async () => {
  let calls = 0;
  const broker = await startAcpResponseBroker({ claimSession: async () => {}, apiKey: 'test-secret', sessionId: 'slow-body',
    readReceipts: async () => [], recordReceipt: async () => {},
    fetchImpl: async () => { calls++; return response(); } });
  const url = new URL(`${broker.baseUrl}/responses`);
  const req = http.request(url, { method: 'POST', headers: {
    authorization: `Bearer ${broker.capability}`, 'content-type': 'application/json',
    'transfer-encoding': 'chunked',
  } });
  req.on('error', () => {});
  req.write('{"model":');
  await new Promise<void>((resolve) => setTimeout(resolve, 20));
  const started = Date.now();
  await broker.close();
  assert.ok(Date.now() - started < 500);
  assert.equal(calls, 0);
  req.destroy();
});

test('ACP broker holds an unknown vendor result and refuses automatic repeats', async () => {
  let calls = 0;
  const receipts: AcpBrokerReceipt[] = [];
  const broker = await startAcpResponseBroker({ claimSession: async () => {}, apiKey: 'test-secret', sessionId: 'test', readReceipts: async () => [],
    recordReceipt: async (receipt) => { receipts.push(receipt); },
    fetchImpl: async () => { calls++; return new Response('{"output":[]}'); } });
  try {
    assert.equal((await request(broker)).status, 502);
    assert.equal(receipts.at(-1)?.status, 'unknown');
    assert.equal((await request(broker)).status, 409);
    assert.equal(calls, 1);
    assert.equal(broker.snapshot().unknown, 1);
  } finally { await broker.close(); }
});

test('ACP broker caps attempts and reserves the next maximum request before forwarding', async () => {
  for (const budgetUsd of [.03, .01]) {
    let calls = 0;
    const broker = await startAcpResponseBroker({ claimSession: async () => {}, apiKey: 'test-secret', sessionId: 'test', readReceipts: async () => [], budgetUsd,
      recordReceipt: async () => {}, fetchImpl: async () => { calls++; return response(.001); } });
    try {
      assert.equal((await request(broker)).status, 200);
      if (budgetUsd === .03) {
        assert.equal((await request(broker)).status, 200);
        assert.equal((await request(broker)).status, 200);
      }
      assert.equal((await request(broker)).status, 409);
      assert.equal(calls, budgetUsd === .03 ? 3 : 1);
    } finally { await broker.close(); }
  }
});

test('ACP broker times out an in-flight upstream and records unknown without leaking raw errors', async () => {
  let signal: AbortSignal | null | undefined;
  const broker = await startAcpResponseBroker({ claimSession: async () => {}, apiKey: 'test-secret', sessionId: 'test', readReceipts: async () => [], timeoutMs: 40,
    recordReceipt: async () => {}, fetchImpl: async (_url, init) => {
      signal = init?.signal;
      return new Promise<Response>((_resolve, reject) => signal?.addEventListener('abort',
        () => reject(new Error('synthetic private upstream diagnostic')), { once: true }));
    } });
  try {
    const result = await request(broker);
    assert.equal(result.status, 502);
    assert.equal(signal?.aborted, true);
    assert.equal((await result.text()).includes('private upstream'), false);
    assert.equal(broker.snapshot().unknown, 1);
  } finally { await broker.close(); }
});

test('ACP broker atomically claims a session across concurrent instances and never releases on close', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'crewos-acp-claim-'));
  let calls = 0;
  const options = { apiKey: 'test-secret', sessionId: 'single-campaign',
    claimSession: () => claimAcpBrokerSession(path.join(directory, 'session.claim')),
    readReceipts: async () => [], recordReceipt: async () => {},
    fetchImpl: async () => { calls++; return response(); } };
  const results = await Promise.allSettled([startAcpResponseBroker(options), startAcpResponseBroker(options)]);
  try {
    assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
    assert.equal(results.filter(item => item.status === 'rejected').length, 1);
    for (const item of results) if (item.status === 'fulfilled') await item.value.close();
    await assert.rejects(startAcpResponseBroker(options), /ACP_BROKER_SESSION_ALREADY_CLAIMED/);
    assert.equal(calls, 0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('ACP broker preserves known usage when final receipt persistence fails', async () => {
  const receipts: AcpBrokerReceipt[] = [];
  const broker = await startAcpResponseBroker({ claimSession: async () => {}, apiKey: 'test-secret', sessionId: 'receipt-failure',
    readReceipts: async () => [], recordReceipt: async (receipt) => {
      if (receipt.status === 'completed') throw new Error('synthetic persistence failure');
      receipts.push(receipt);
    }, fetchImpl: async () => response(.002) });
  try {
    assert.equal((await request(broker)).status, 502);
    assert.equal(broker.snapshot().costUsd, .002);
    assert.equal(receipts.at(-1)?.status, 'unknown');
    assert.equal(receipts.at(-1)?.costUsd, .002);
    assert.equal(receipts.at(-1)?.inputTokens, 40);
    assert.equal((await request(broker)).status, 409);
  } finally { await broker.close(); }
});

test('ACP broker accepts only its exact absolute-form proxy target and refuses CONNECT', async () => {
  let calls = 0;
  const broker = await startAcpResponseBroker({ claimSession: async () => {}, apiKey: 'test-secret', sessionId: 'proxy-form',
    readReceipts: async () => [], recordReceipt: async () => {},
    fetchImpl: async () => { calls++; return response(); } });
  const url = new URL(broker.baseUrl);
  const send = (target: string, host = url.host, capability = broker.capability, method = 'POST') =>
    new Promise<number>((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: url.port, path: target, method, headers: {
        authorization: `Bearer ${capability}`, host, 'content-type': 'application/json',
      } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      req.once('error', reject);
      req.end(JSON.stringify({ model: 'gpt-6-luna', input: 'synthetic' }));
    });
  try {
    for (const target of ['http://evil.example/v1/responses', 'http://127.0.0.1:1/v1/responses',
      `http://user@${url.host}/v1/responses`, `http://[::1]:${url.port}/v1/responses`,
      `http://${url.host}/v1/%72esponses`, `http://${url.host}/v1/responses?extra=1`]) {
      assert.equal(await send(target), 403);
    }
    assert.equal(await send(`${broker.baseUrl}/responses`, 'evil.example'), 403);
    assert.equal(await send(`${broker.baseUrl}/responses`, url.host, 'wrong'), 401);
    await assert.rejects(send(url.host, url.host, broker.capability, 'CONNECT'));
    assert.equal(calls, 0);
    assert.equal(await send(`${broker.baseUrl}/responses`), 200);
    assert.equal(calls, 1);
  } finally { await broker.close(); }
});

test('ACP broker observes a rejected receipt even if its writer synchronously cancels the request', async () => {
  let calls = 0;
  let broker: AcpResponseBroker;
  broker = await startAcpResponseBroker({ claimSession: async () => {}, apiKey: 'test-secret', sessionId: 'receipt-abort',
    readReceipts: async () => [], recordReceipt: (receipt) => {
      if (receipt.status === 'started') void broker.close();
      return Promise.reject(new Error('synthetic writer rejection'));
    }, fetchImpl: async () => { calls++; return response(); } });
  await assert.rejects(request(broker));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(calls, 0);
});

test('ACP broker accepts the 57KiB single-request reserve boundary and rejects one more byte', async () => {
  let calls = 0;
  const options = { claimSession: async () => {}, apiKey: 'test-secret', sessionId: 'byte-boundary',
    readReceipts: async () => [], recordReceipt: async () => {}, maxRequests: 1, budgetUsd: .03,
    requestReserveUsd: .03, maxRequestBytes: 57 * 1024,
    fetchImpl: async () => { calls++; return response(); } };
  const broker = await startAcpResponseBroker(options);
  const base = { model: 'gpt-6-luna', input: '', tool_choice: 'none', parallel_tool_calls: false, max_output_tokens: 512, store: false };
  const overhead = Buffer.byteLength(JSON.stringify(base));
  const body = (bytes: number) => ({ ...base, input: 'x'.repeat(bytes - overhead) });
  try {
    assert.equal((await request(broker, body(57 * 1024 + 1))).status, 400);
    assert.equal(calls, 0);
    assert.equal((await request(broker, body(57 * 1024))).status, 200);
    assert.equal(calls, 1);
    assert.equal((await request(broker)).status, 409);
  } finally { await broker.close(); }
  await assert.rejects(startAcpResponseBroker({ ...options, maxRequestBytes: 57 * 1024 + 1 }), /ACP_BROKER_CONFIG_INVALID/);
  await assert.rejects(startAcpResponseBroker({ ...options, requestReserveUsd: .01 }), /ACP_BROKER_CONFIG_INVALID/);
});
