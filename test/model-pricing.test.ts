import assert from 'node:assert/strict';
import { test } from 'node:test';
import { priceOpenCodeGoUsage } from '../apps/server/src/agents/model-pricing.js';

const go = 'https://opencode.ai/inference/go/anthropic';

test('official OpenCode Go fallback prices input, output, cache read and cache write', () => {
  const priced = priceOpenCodeGoUsage(go, 'kimi-k3.1-pro', {
    input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 5000, cache_creation_input_tokens: 100,
  });
  assert.ok(priced);
  assert.equal(priced.costUsd, (1000 * 2 + 200 * 10 + 5000 * .2 + 100 * 2) / 1_000_000);
  assert.equal(priced.cacheReadTokens, 5000);
  assert.equal(priceOpenCodeGoUsage(go, 'gpt-6-luna', { input_tokens: 272000, output_tokens: 100 })?.costUsd,
    (272000 * .1 + 100 * .5) / 1_000_000);
  assert.equal(priceOpenCodeGoUsage(go, 'gpt-6-luna', { input_tokens: 272000, cache_read_input_tokens: 1, output_tokens: 100 })?.costUsd,
    (272000 * .2 + 1 * .02 + 100 * .75) / 1_000_000);
  assert.equal(priceOpenCodeGoUsage(go, 'gpt-6-luna', {
    input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 20,
  })?.costUsd, (100 * .1 + 10 * .5 + 20 * .25) / 1_000_000);
  assert.equal(priceOpenCodeGoUsage(go, 'gpt-6-luna', {
    input_tokens: 272000, output_tokens: 10, cache_creation_input_tokens: 20,
  })?.costUsd, (272000 * .2 + 10 * .75 + 20 * .5) / 1_000_000);
});

test('fallback refuses unknown model, other provider and missing or malformed usage', () => {
  const usage = { input_tokens: 10, output_tokens: 20 };
  assert.equal(priceOpenCodeGoUsage(go, 'unknown-model', usage), undefined);
  assert.equal(priceOpenCodeGoUsage(go, 'toString', usage), undefined);
  assert.equal(priceOpenCodeGoUsage('https://other.example/inference/go/anthropic', 'kimi-k3.1-pro', usage), undefined);
  assert.equal(priceOpenCodeGoUsage(go, 'kimi-k3.1-pro', { output_tokens: 20 }), undefined);
  assert.equal(priceOpenCodeGoUsage(go, 'kimi-k3.1-pro', { input_tokens: -1, output_tokens: 20 }), undefined);
  assert.equal(priceOpenCodeGoUsage(go, 'kimi-k3.1-pro', { input_tokens: 10.5, output_tokens: 20 }), undefined);
});
