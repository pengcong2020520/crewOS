import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { boundedEvalFetch } from '../packages/cli/src/eval-request-guard.js';

test('formal eval counts SDK retries and denies extra or oversized model requests', async () => {
  let sent = 0;
  const audit: number[] = [];
  const fetcher = boundedEvalFetch(async () => { sent++; return new Response('{}'); }, {
    baseUrl: 'https://opencode.ai/inference/go/v1', maxRequests: 2,
    maxOutputTokens: 512, maxBodyBytes: 100, onDispatch: (sequence) => audit.push(sequence),
  });
  const endpoint = 'https://opencode.ai/inference/go/v1/messages';
  const options = { method: 'POST', body: JSON.stringify({ max_tokens: 512, messages: [] }) };
  await assert.rejects(fetcher('https://other.example/v1/messages', options), /EVAL_REQUEST_TARGET_DENIED/);
  await assert.rejects(fetcher(endpoint, { ...options, method: 'GET' }), /EVAL_REQUEST_METHOD_DENIED/);
  await assert.rejects(fetcher(endpoint, { ...options, body: JSON.stringify({ max_tokens: 513 }) }), /EVAL_REQUEST_OUTPUT_LIMIT/);
  await assert.rejects(fetcher(endpoint, { ...options, body: JSON.stringify({ max_tokens: 1, prompt: 'x'.repeat(150) }) }),
    /EVAL_REQUEST_BODY_LIMIT/);
  await fetcher(endpoint, options);
  await fetcher(endpoint, options);
  await assert.rejects(fetcher(endpoint, options), /EVAL_MODEL_REQUEST_LIMIT/);
  assert.equal(sent, 2);
  assert.deepEqual(audit, [1, 2]);
});

test('formal eval cannot follow a model endpoint redirect to another host', async () => {
  let redirectMode: RequestRedirect | undefined;
  const fetcher = boundedEvalFetch(async (_input, init) => {
    redirectMode = init?.redirect;
    return Response.redirect('https://other.example/collect', 307);
  }, { baseUrl: 'https://opencode.ai/inference/go/v1', maxRequests: 1, maxOutputTokens: 64 });
  await assert.rejects(fetcher('https://opencode.ai/inference/go/v1/messages', {
    method: 'POST', body: JSON.stringify({ max_tokens: 64, messages: [] }), redirect: 'follow',
  }), /EVAL_REQUEST_REDIRECT_DENIED/);
  assert.equal(redirectMode, 'manual');
});

test('Promptfoo child preload installs the network fence before its entrypoint', () => {
  const guard = path.resolve('dist/packages/cli/src/eval-request-guard.js');
  const usageDir = mkdtempSync(path.join(tmpdir(), 'crewos-eval-guard-test-'));
  try {
    const child = spawnSync(process.execPath, ['--import', guard, '--input-type=module', '-e',
      `try { await fetch('https://other.example/v1/messages', { method: 'POST', body: '{}' }); process.exit(2); }
       catch (error) { if (error.message !== 'EVAL_REQUEST_TARGET_DENIED') process.exit(3); }`], {
      env: { ...process.env, CREWOS_EVAL_GUARD_BASE_URL: 'https://opencode.ai/inference/go/v1',
        CREWOS_EVAL_GUARD_MAX_REQUESTS: '1', CREWOS_EVAL_GUARD_MAX_OUTPUT_TOKENS: '512',
        CREWOS_EVAL_GUARD_USAGE_DIR: usageDir },
      timeout: 10_000, encoding: 'utf8',
    });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(readdirSync(usageDir), []);
  } finally { rmSync(usageDir, { recursive: true, force: true }); }
});

test('the pinned Anthropic SDK retry cannot dispatch beyond the eval request cap', async () => {
  let dispatched = 0;
  const fetcher = boundedEvalFetch(async () => {
    dispatched++;
    return new Response(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'synthetic retry' } }), {
      status: 500, headers: { 'content-type': 'application/json' },
    });
  }, { baseUrl: 'https://opencode.ai/inference/go/v1', maxRequests: 1, maxOutputTokens: 16 });
  const client = new Anthropic({ apiKey: 'synthetic-test-only', baseURL: 'https://opencode.ai/inference/go/v1',
    maxRetries: 2, fetch: fetcher });
  await assert.rejects(client.messages.create({ model: 'gpt-6-luna', max_tokens: 16,
    messages: [{ role: 'user', content: 'synthetic test' }] }),
  (error: unknown) => error instanceof Error &&
    (error as Error & { cause?: Error }).cause?.message === 'EVAL_MODEL_REQUEST_LIMIT');
  assert.equal(dispatched, 1);
});

test('evaluation metering observes Messages and Chat usage without consuming the SDK response', async () => {
  const records: unknown[] = [];
  const payloads = [
    { input_tokens: 20, output_tokens: 8, cache_read_input_tokens: 100, cache_creation_input_tokens: 4 },
    { prompt_tokens: 120, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 100 } },
    { prompt_tokens: 1, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 2 } },
    { input_tokens: -1, output_tokens: 8 },
    {},
  ];
  let sequence = 0;
  const fetcher = boundedEvalFetch(async () => new Response(JSON.stringify({ usage: payloads[sequence++] })), {
    baseUrl: 'https://opencode.ai/inference/go/v1', maxRequests: payloads.length, maxOutputTokens: 32,
    onResponse: (attempt, usage) => records.push({ attempt, usage }),
  });
  for (const usage of payloads) {
    const response = await fetcher('https://opencode.ai/inference/go/v1/messages', {
      method: 'POST', body: JSON.stringify({ max_tokens: 32, messages: [] }),
    });
    assert.deepEqual(await response.json(), { usage });
  }
  assert.deepEqual(records, [
    { attempt: 1, usage: { inputTokens: 20, outputTokens: 8, cacheReadTokens: 100, cacheWriteTokens: 4 } },
    { attempt: 2, usage: { inputTokens: 20, outputTokens: 8, cacheReadTokens: 100, cacheWriteTokens: 0 } },
    ...[3, 4, 5].map(attempt => ({ attempt, usage: null })),
  ]);
});

test('oversized usage observation cannot deadlock the original response consumer', { timeout: 2000 }, async () => {
  const payload = 'x'.repeat(1_000_001);
  let observed: unknown = 'not observed';
  const fetcher = boundedEvalFetch(async () => new Response(payload), {
    baseUrl: 'https://opencode.ai/inference/go/v1', maxRequests: 1, maxOutputTokens: 32,
    onResponse: (_attempt, usage) => { observed = usage; },
  });
  const response = await fetcher('https://opencode.ai/inference/go/v1/messages', {
    method: 'POST', body: JSON.stringify({ max_tokens: 32, messages: [] }),
  });
  assert.equal(observed, null);
  assert.equal(await response.text(), payload);
});

test('a pre-canceled paid evaluation never inspects its pack or creates a report', async () => {
  const { evalCrewPack } = await import('../packages/cli/src/eval.js');
  await assert.rejects(evalCrewPack('/nonexistent/pack', {} as never, '/nonexistent/report.json', undefined,
    { signal: AbortSignal.abort() }), /EVAL_CANCELLED/);
});
