import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { runRoleChat } from '../apps/server/src/agents/model-chat.js';
import { modelToolDefinitionHash, startModelResponseBroker } from '../apps/server/src/agents/model-response-broker.js';
import { loadRoleProfile } from '../apps/server/src/agents/role-profile.js';
import { isOpenCodeGoEndpoint } from '../apps/server/src/gateway/opencode-session.js';
import { executeEvalBridgeTurn } from '../packages/cli/src/eval-bridge.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';

const go = 'https://opencode.ai/inference/go/openai/v1';
const other = 'https://example.org/v1';
const model = 'deepseek-v4.1-flash';

test('direct chat and eval correlate Go requests without exposing the thread or attaching headers elsewhere', async () => {
  assert.equal(isOpenCodeGoEndpoint('https://opencode.ai/zen/go/v1/messages'), true);
  for (const url of ['https://opencode.ai/zen/v1/messages', 'https://opencode.ai/inference/go-other/a',
    'https://opencode.ai.example.org/inference/go/a', 'http://opencode.ai/inference/go/a',
    'https://opencode.ai:444/inference/go/a', other]) assert.equal(isOpenCodeGoEndpoint(url), false);
  const seen: (string | null)[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    assert.equal(init?.redirect, 'error');
    seen.push(new Headers(init?.headers).get('x-opencode-session'));
    return Response.json({ model, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
      usage: { prompt_tokens: 3, completion_tokens: 1, opencode: { list_cost: .00001 } } });
  };
  const profile = await loadRoleProfile(await loadCrewPack(path.resolve('crews/mvp-fullstack-crew')), 'coordinator');
  for (const baseUrl of [go, other]) {
    const result = await runRoleChat(profile, [{ role: 'user', content: 'hello' }], {
      baseUrl, model, apiKey: 'synthetic', wireApi: 'chat_completions', fetchImpl,
    });
    assert.equal(result.text, 'ok');
    for (const threadId of ['private-thread', 'private-thread', 'another-thread']) {
      const response = await executeEvalBridgeTurn({ step: 'scope', prompt: 'hello', threadId }, {
        mode: 'live', fetchImpl, env: {
          MODEL_API_KEY: 'synthetic', MODEL_NAME: model, MODEL_WIRE_API: 'chat_completions', MODEL_BASE_URL: baseUrl,
        },
      });
      assert.equal(response.usage.estimatedCost, .00001);
    }
  }
  assert.match(seen[0]!, /^crewos-[\da-f-]+$/);
  assert.match(seen[1]!, /^crewos-eval-[\da-f]{32}$/);
  assert.equal(seen[1], seen[2]);
  assert.notEqual(seen[1], seen[3]);
  assert.deepEqual(seen.slice(4), [null, null, null, null]);
});

test('native broker accepts SSE framing above 1 MiB and still stops at the egress limit', async () => {
  const tool = { type: 'function', name: 'write_file', parameters: { type: 'object' } };
  for (const length of [1_200_000, 8 * 1024 * 1024]) {
    const payload = { type: 'response.completed', response: {
      id: 'resp_fixture', object: 'response', status: 'completed', model, output: [],
      usage: { input_tokens: 10, output_tokens: 40, opencode: { list_cost: .001 } },
    } };
    const body = `: ${'x'.repeat(length)}\n\nevent: response.completed\ndata: ${JSON.stringify(payload)}\n\n`;
    const broker = await startModelResponseBroker({
      apiKey: 'synthetic', sessionId: 'large-response', modelId: model,
      policy: { mode: 'native-tools', protocol: 'pi-responses', toolDefinitionHashes: [modelToolDefinitionHash(tool)] },
      maxRequests: 1, budgetUsd: .1, maxOutputTokens: 8192,
      claimSession: async () => {}, readReceipts: async () => [], recordReceipt: async () => {},
      fetchImpl: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    });
    try {
      const r = await fetch(broker.baseUrl + '/responses', {
        method: 'POST', headers: { authorization: 'Bearer ' + broker.capability, 'content-type': 'application/json' },
        body: JSON.stringify({ model, input: 'hello', tools: [tool], stream: true }),
      });
      const text = await r.text();
      if (length === 1_200_000) {
        assert.equal(r.status, 200);
        assert.equal(text.length, body.length);
        assert.equal(broker.snapshot().completed, 1);
        assert.equal(broker.snapshot().costUsd, .001);
      } else {
        assert.equal(r.status, 502);
        assert.equal(broker.snapshot().unknown, 1);
        assert.equal(broker.snapshot().completed, 0);
      }
    } finally { await broker.close(); }
  }
});
