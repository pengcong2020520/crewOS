import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { loadRoleProfile, roleSystemPrompt } from '../apps/server/src/agents/role-profile.js';
import { runRoleChat } from '../apps/server/src/agents/model-chat.js';

test('five role identities load only their declared skills and private wiki', async () => {
  const pack = await loadCrewPack(path.join(process.cwd(), 'crews/fullstack-product-crew'));
  const profiles = await Promise.all(pack.manifest.roles.map((role) => loadRoleProfile(pack, role.id)));
  assert.equal(profiles.length, 5);
  assert.equal(new Set(profiles.map((profile) => profile.name)).size, 5);
  for (const profile of profiles) {
    assert.deepEqual(profile.skills.map((item) => item.id), profile.role.skills);
    assert.ok(profile.wiki.length > 0);
    assert.ok(profile.wiki.every((item) => item.path.startsWith('wiki/')));
    const prompt = roleSystemPrompt(profile);
    assert.ok(prompt.includes(profile.soul));
    assert.ok(prompt.includes(profile.skills[0]!.content));
    assert.ok(!prompt.includes(profiles.find((other) => other !== profile)!.soul));
  }
});

test('model adapter sends scoped role prompt, bounded turns and records usage', async () => {
  const pack = await loadCrewPack(path.join(process.cwd(), 'crews/fullstack-product-crew'));
  const profile = await loadRoleProfile(pack, 'coordinator');
  const fetchImpl: typeof fetch = async (_url, request) => {
    const body = JSON.parse(String(request?.body)) as { system: string; messages: Array<{ content: string }> };
    assert.ok(body.system.includes(profile.soul));
    assert.ok(body.system.includes('scope-clarify-and-dispatch'));
    assert.equal(body.messages.at(-1)?.content, '请帮我明确范围');
    return Response.json({ content: [{ type: 'thinking', thinking: 'internal' }, { type: 'text', text: '先明确目标用户与验收标准。' }], usage: { input_tokens: 10, output_tokens: 20, opencode: { list_cost: 0.0012 } }, model: 'test-model' });
  };
  const result = await runRoleChat(profile, [{ role: 'user', content: '请帮我明确范围' }],
    { baseUrl: 'https://example.invalid', apiKey: 'test-only', model: 'model', fetchImpl });
  assert.equal(result.text, '先明确目标用户与验收标准。');
  assert.equal(result.inputTokens, 10);
  assert.equal(result.outputTokens, 20);
  assert.equal(result.estimatedCostUsd, 0.0012);
});
