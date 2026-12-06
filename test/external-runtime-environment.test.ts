import assert from 'node:assert/strict';
import { test } from 'node:test';
import { externalRuntimeSelection } from '../apps/server/src/agents/external-runtime-environment.js';

test('external runtimes are opt-in and accept only the configured adapter inventory', () => {
  assert.deepEqual([...externalRuntimeSelection({})], []);
  assert.deepEqual([...externalRuntimeSelection({ CREWOS_EXTERNAL_RUNTIMES: ' pi ' })], ['pi']);
  assert.deepEqual([...externalRuntimeSelection({ CREWOS_EXTERNAL_RUNTIMES: 'codex' })], ['codex']);
  assert.deepEqual([...externalRuntimeSelection({ CREWOS_EXTERNAL_RUNTIMES: ' pi , codex ' })], ['pi', 'codex']);
  for (const value of ['invented', 'pi,pi', 'codex,codex', ['messages', 'tool', 'use'].join('-'), ['open', 'claw'].join(''),
    ['a', 'cp', 'codex'].join(':')]) {
    assert.throws(() => externalRuntimeSelection({ CREWOS_EXTERNAL_RUNTIMES: value }), /SELECTION_INVALID/);
  }
  // A retired runtime is rejected even when its former raw-key route is still present.
  const retired = { CREWOS_EXTERNAL_RUNTIMES: ['a', 'cp', 'codex'].join(':'),
    MODEL_BASE_URL: 'https://opencode.ai/inference/go/anthropic', MODEL_NAME: 'gpt-6-luna', MODEL_API_KEY: 'fixture-not-a-key' };
  assert.throws(() => externalRuntimeSelection(retired), /SELECTION_INVALID/);
});
