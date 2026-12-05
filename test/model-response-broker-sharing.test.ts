import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { modelToolDefinitionHash, startModelResponseBroker, type ModelBrokerPolicy,
  type ModelBrokerReceipt } from '../apps/server/src/agents/model-response-broker.js';

test('ACP and OpenClaw production paths use the same parent broker and fixed supplier route', async () => {
  const acp = await readFile(new URL('../apps/server/src/agents/acp-codex-executor.js', import.meta.url), 'utf8');
  const factory = await readFile(new URL('../apps/server/src/agents/external-runtime-factory.js', import.meta.url), 'utf8');
  assert.match(acp, /from ['"]\.\/model-response-broker\.js['"]/);
  assert.match(acp, /broker = await startModelResponseBroker\(/);
  assert.match(factory, /from ['"]\.\/model-response-broker\.js['"]/);
  assert.match(factory, /startBroker: async \(?brokerOptions\)? => startModelResponseBroker\(/);

  const namespace = { type: 'namespace', name: 'functions', tools: [{ type: 'custom', name: 'exec' }] };
  const fileTool = { type: 'function', name: 'read', parameters: { type: 'object', properties: {} } };
  const variants: { runtime: string; policy: ModelBrokerPolicy; request: Record<string, unknown> }[] = [
    { runtime: 'acp:codex', policy: { mode: 'native-tools', protocol: 'codex-responses-lite',
      toolDefinitionHashes: [modelToolDefinitionHash(namespace)] }, request: { model: 'gpt-6-luna',
      input: [{ type: 'additional_tools', id: 'at_00000000-0000-0000-0000-000000000000', role: 'developer', tools: [namespace] },
        { type: 'message', role: 'user', content: 'synthetic' }] } },
    { runtime: 'openclaw', policy: { mode: 'native-tools', toolDefinitionHashes: [modelToolDefinitionHash(fileTool)] },
      request: { model: 'gpt-6-luna', input: 'synthetic', tools: [fileTool] } },
  ];
  for (const { runtime, policy, request } of variants) {
    const receipts: ModelBrokerReceipt[] = [];
    let forwarded = 0;
    const broker = await startModelResponseBroker({ apiKey: 'parent-only-synthetic-key',
      sessionId: runtime.replace(':', '-'), policy, claimSession: async () => {},
      readReceipts: async () => receipts, recordReceipt: async receipt => { receipts.push(receipt); },
      fetchImpl: async (url, init) => {
        forwarded++;
        assert.equal(url, 'https://opencode.ai/inference/go/openai/v1/responses');
        assert.equal((init?.headers as Record<string, string>).authorization, 'Bearer parent-only-synthetic-key');
        assert.equal(JSON.parse(String(init?.body)).model, 'gpt-6-luna');
        return new Response(JSON.stringify({ status: 'completed', usage: { input_tokens: 10, output_tokens: 2,
          input_tokens_details: { cached_tokens: 1 }, cost: 0, opencode: { list_cost: .0003 } } }));
      } });
    try {
      assert.doesNotMatch(broker.baseUrl + broker.capability, /parent-only-synthetic-key/);
      const response = await fetch(`${broker.baseUrl}/responses`, { method: 'POST',
        headers: { authorization: `Bearer ${broker.capability}`, 'content-type': 'application/json' },
        body: JSON.stringify(request) });
      assert.equal(response.status, 200, runtime);
      assert.equal(forwarded, 1, runtime);
      assert.deepEqual(receipts.map(receipt => receipt.status), ['started', 'completed'], runtime);
      assert.equal(receipts[1]?.costUsd, .0003, runtime);
      assert.equal(receipts[1]?.usageSource, 'vendor_list_cost', runtime);
    } finally { await broker.close(); }
  }
});
