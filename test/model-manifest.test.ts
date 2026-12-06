import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { loadModelManifest, selectModel, validateModelManifest, type ModelManifest } from '../packages/protocol/src/model-manifest.js';

const manifestPath = path.resolve('config/models.json');
const copy = (manifest: ModelManifest): ModelManifest => structuredClone(manifest);

test('the committed manifest admits only one receipted model without fallback', async () => {
  const manifest = await loadModelManifest(manifestPath);
  assert.deepEqual(Object.keys(manifest.providers), ['opencode-go']);
  assert.deepEqual(Object.keys(manifest.models), ['opencode-go/gpt-6-luna']);
  assert.deepEqual(manifest.models['opencode-go/gpt-6-luna']?.fallbacks, []);
  assert.equal(manifest.providers['opencode-go']?.costReceipt?.source, 'provider_response');
  if (manifest.providers['opencode-go']?.costReceipt?.source === 'provider_response') {
    assert.equal(manifest.providers['opencode-go'].costReceipt.path, 'usage.opencode.list_cost');
  }
  assert.equal(manifest.roleModels['fullstack-builder'], 'opencode-go/gpt-6-luna');
  assert.equal((await readFile(manifestPath, 'utf8')).includes('sk-'), false);
});

test('invalid structures, unknown references and malformed dates are rejected', async () => {
  const base = await loadModelManifest(manifestPath);
  const noModels = copy(base); noModels.models = {};
  assert.throws(() => validateModelManifest(noModels), /models must be a nonempty object/);
  const wrongRoute = copy(base); wrongRoute.routes.chat = ['opencode-go/missing'];
  assert.throws(() => validateModelManifest(wrongRoute), /unknown model/);
  const noFallbackList = copy(base); delete (noFallbackList.models['opencode-go/gpt-6-luna'] as unknown as Record<string, unknown>).fallbacks;
  assert.throws(() => validateModelManifest(noFallbackList), /fallbacks required/);
  const badDate = copy(base); badDate.models['opencode-go/gpt-6-luna']!.verified = 'yesterday';
  assert.throws(() => validateModelManifest(badDate), /verified date/);
  const impossibleDate = copy(base); impossibleDate.models['opencode-go/gpt-6-luna']!.verified = '2026-02-30';
  assert.throws(() => validateModelManifest(impossibleDate), /verified date/);
});

test('providers accept vendor-neutral OpenAI-compatible endpoints while rejecting unsafe URLs, invalid receipts, or embedded secrets', async () => {
  const base = await loadModelManifest(manifestPath);
  const customProvider = copy(base);
  customProvider.providers.ollama = {
    type: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1',
    keyEnv: 'MODEL_API_KEY',
    wireApi: 'chat_completions',
    costReceipt: { source: 'unpriced_tokens', currency: 'USD' },
  };
  customProvider.models['ollama/qwen3:8b-local'] = { purposes: ['chat', 'coding'], fallbacks: [], verified: '2026-12-06' };
  assert.doesNotThrow(() => validateModelManifest(customProvider));

  const badUrl = copy(base);
  badUrl.providers['opencode-go']!.baseUrl = 'http://public-insecure.example/v1';
  assert.throws(() => validateModelManifest(badUrl), /invalid baseUrl/);

  const badReceipt = copy(base);
  badReceipt.providers['opencode-go']!.costReceipt = { source: 'provider_response', path: 'not_usage.cost', currency: 'USD' };
  assert.throws(() => validateModelManifest(badReceipt), /invalid provider_response costReceipt/);

  const badKeyEnv = copy(base);
  badKeyEnv.providers['opencode-go']!.keyEnv = 'lowercase_key';
  assert.throws(() => validateModelManifest(badKeyEnv), /invalid keyEnv/);

  const embeddedSecret = copy(base);
  (embeddedSecret.providers['opencode-go'] as unknown as Record<string, unknown>).apiKey = 'synthetic-secret';
  assert.throws(() => validateModelManifest(embeddedSecret), /unsupported fields/);
});

test('fallback must have the same purposes and cannot form a cycle', async () => {
  const base = await loadModelManifest(manifestPath);
  const mismatch = copy(base);
  mismatch.models['opencode-go/embedding'] = { purposes: ['embedding'], fallbacks: [], verified: '2026-12-05' };
  mismatch.models['opencode-go/gpt-6-luna']!.fallbacks = ['opencode-go/embedding'];
  assert.throws(() => validateModelManifest(mismatch), /differs in purpose/);
  const cycle = copy(base);
  cycle.models['opencode-go/alternate'] = { purposes: ['chat'], fallbacks: ['opencode-go/gpt-6-luna'], verified: '2026-12-05' };
  cycle.models['opencode-go/gpt-6-luna']!.fallbacks = ['opencode-go/alternate'];
  assert.throws(() => validateModelManifest(cycle), /fallback cycle/);
});

test('all existing roles resolve and fullstack-builder maps the legacy builder override', async () => {
  const manifest = await loadModelManifest(manifestPath);
  const pack = await loadCrewPack(path.resolve('crews/mvp-fullstack-crew'));
  assert.deepEqual(pack.manifest.roles.map((role) => role.id), [
    'coordinator', 'spec-architect', 'fullstack-builder', 'qa-security-auditor', 'docs-growth-specialist',
  ]);
  for (const role of pack.manifest.roles) {
    const selected = selectModel(manifest, { purpose: 'chat', role: role.id });
    assert.equal(selected.id, 'opencode-go/gpt-6-luna');
    assert.equal(selected.source, role.id === 'fullstack-builder' ? 'role' : 'route');
  }
  assert.deepEqual(selectModel(manifest, { purpose: 'chat', scene: 'standard', role: 'fullstack-builder' }), {
    id: 'opencode-go/gpt-6-luna', providerId: 'opencode-go', modelId: 'gpt-6-luna', source: 'scene',
  });
  assert.throws(() => selectModel(manifest, { purpose: 'chat', scene: 'unknown' }), /unknown scene/);
  assert.throws(() => selectModel(manifest, { purpose: 'embedding' }), /no model for purpose/);
});

test('scene overrides role, role overrides route, and scenes filter by purpose', async () => {
  const manifest = copy(await loadModelManifest(manifestPath));
  manifest.models['opencode-go/chat-scene'] = { purposes: ['chat'], fallbacks: [], verified: '2026-12-05' };
  manifest.models['opencode-go/chat-role'] = { purposes: ['chat'], fallbacks: [], verified: '2026-12-05' };
  manifest.models['opencode-go/embedding'] = { purposes: ['embedding'], fallbacks: [], verified: '2026-12-05' };
  manifest.scenes.standard = ['opencode-go/embedding', 'opencode-go/chat-scene'];
  manifest.roleModels['fullstack-builder'] = 'opencode-go/chat-role';
  manifest.routes.embedding = ['opencode-go/embedding'];
  validateModelManifest(manifest);
  assert.equal(selectModel(manifest, { purpose: 'chat', scene: 'standard', role: 'fullstack-builder' }).id, 'opencode-go/chat-scene');
  assert.equal(selectModel(manifest, { purpose: 'chat', role: 'fullstack-builder' }).id, 'opencode-go/chat-role');
  assert.equal(selectModel(manifest, { purpose: 'chat', role: 'coordinator' }).source, 'route');
  assert.equal(selectModel(manifest, { purpose: 'embedding', scene: 'standard' }).id, 'opencode-go/embedding');
});
