import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, cp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CrewDb } from '../apps/server/src/store/db.js';
import { ChannelDiscussion, type ChannelDiscussionInput } from '../apps/server/src/agents/channel-discussion.js';
import { runRoleChat, RoleChatResponseError, type ChatResult, type ChatTurn } from '../apps/server/src/agents/model-chat.js';
import type { RoleProfile } from '../apps/server/src/agents/role-profile.js';
import { loadRoleProfile } from '../apps/server/src/agents/role-profile.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';

const baseUrl = 'https://opencode.ai/inference/go/anthropic';
const config = { baseUrl, apiKey: 'synthetic-fixture-only', model: 'gpt-6-luna' }; // privacy-check: allow credential synthetic fixture
const response = (text = '这是群聊答复。', cost = .001): ChatResult => ({ text, inputTokens: 20, outputTokens: 5,
  cacheReadTokens: 0, cacheWriteTokens: 0, usageKnown: true, model: config.model, estimatedCostUsd: cost });
async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-channel-chat-'));
  const file = path.join(root, 'test.sqlite');
  const db = new CrewDb(file);
  const pack = await loadCrewPack(path.resolve('crews/mvp-brief-spec-crew'));
  t.after(async () => { try { db.close(); } catch {} await rm(root, { recursive: true, force: true }); });
  const input = (messageId: string, overrides: Partial<ChannelDiscussionInput> = {}): ChannelDiscussionInput =>
    ({ chatId: 'chat-a', actorUnionId: 'actor-a', messageId, text: '你好，请介绍一下职责。', pack, ...overrides });
  return { root, file, db, pack, input };
}

test('channel discussion persists an independent intent before fetch, has no tools and creates zero projects', async t => {
  const { db, input } = await fixture(t);
  const lanes = new Lanes();
  let calls = 0;
  const chat = new ChannelDiscussion(db, { ...config, lanes, fetchImpl: async (url, init) => {
    calls++;
    assert.equal(url, baseUrl + '/v1/messages');
    assert.equal(init?.redirect, 'error');
    const row = db.raw.prepare('SELECT status,cost_usd,reserve_usd FROM channel_discussion_turns').get()!;
    assert.equal(row.status, 'started'); assert.equal(row.cost_usd, null); assert.equal(row.reserve_usd, .01);
    assert.equal(lanes.snapshot().control.active, 1);
    const body = JSON.parse(String(init?.body));
    assert.equal(body.max_tokens, 1200); assert.equal(body.tools, undefined);
    assert.match(body.system, /苏明/); assert.match(body.system, /不超过三句话/);
    assert.doesNotMatch(body.system, /项目原需求|已批准选项|已发布产物/);
    assert.ok(Buffer.byteLength(String(init?.body), 'utf8') <= 16 * 1024);
    return new Response(JSON.stringify({ model: config.model, content: [{ type: 'text', text: '我可以帮你讨论需求。' }],
      usage: { input_tokens: 20, output_tokens: 10, opencode: { list_cost: .001 } } }));
  } });
  assert.equal(await chat.ask(input('message-1')), '我可以帮你讨论需求。');
  assert.equal(await chat.ask(input('message-1')), '我可以帮你讨论需求。');
  assert.equal(calls, 1);
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM projects').get()!.n, 0);
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM project_events').get()!.n, 0);
  assert.equal(db.raw.prepare('SELECT status FROM channel_discussion_turns').get()!.status, 'completed');
});

test('channel discussion puts one-role Wiki hits in user reference context, never the system prompt', async t => {
  const { db, input } = await fixture(t);
  const chat = new ChannelDiscussion(db, { ...config, execute: async (profile, turns, options) => {
    assert.equal(profile.role.id, 'coordinator');
    assert.doesNotMatch(options.systemPrompt!, /本知识库专门沉淀总协调官/);
    assert.match(turns.at(-1)!.content, /wiki:[a-f0-9]{64} wiki\/WIKI.md:/);
    assert.match(turns.at(-1)!.content, /范围防膨胀/);
    return response('先界定范围。');
  } });
  assert.equal(await chat.ask(input('wiki-turn', { text: '范围防膨胀怎么做？' })), '先界定范围。');
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM projects').get()!.n, 0);
});

test('channel history is scoped to chat, actor and current pack bytes, and drops older bounded turns', async t => {
  const { db, root, input, pack } = await fixture(t);
  const requests: ChatTurn[][] = [];
  const chat = new ChannelDiscussion(db, { ...config, execute: async (_profile, turns) => {
    requests.push(structuredClone(turns)); return response('答复-' + turns.at(-1)!.content);
  } });
  await chat.ask(input('m1', { text: '本用户私有上下文' }));
  await chat.ask(input('m2', { text: '另一个用户', actorUnionId: 'actor-b' }));
  await chat.ask(input('m3', { text: '另一个群', chatId: 'chat-b' }));
  assert.equal(requests[1]!.length, 1); assert.equal(requests[2]!.length, 1);
  await chat.ask(input('m4', { text: '同用户继续' }));
  assert.match(JSON.stringify(requests[3]), /本用户私有上下文/);
  assert.doesNotMatch(JSON.stringify(requests[3]), /另一个用户|另一个群/);
  const packDir = path.join(root, 'pack'); await cp(pack.dir, packDir, { recursive: true });
  await writeFile(path.join(packDir, 'roles/coordinator/wiki/channel-isolation.md'), '新的Wiki口径。');
  const changedPack = await loadCrewPack(packDir);
  await chat.ask(input('m5', { text: '新版本问题', pack: changedPack }));
  assert.equal(requests[4]!.length, 1);
  for (let index = 0; index < 6; index++) await chat.ask(input('bounded-' + index));
  assert.ok(requests.at(-1)!.length <= 7);
});

test('global message identity rejects crossed chat, actor, text and pack binding without another call', async t => {
  const { db, input, pack, root } = await fixture(t); let calls = 0;
  const chat = new ChannelDiscussion(db, { ...config, execute: async () => { calls++; return response(); } });
  await chat.ask(input('same'));
  for (const patch of [{ chatId: 'chat-b' }, { actorUnionId: 'actor-b' }, { text: '换成另一条消息' }]) {
    await assert.rejects(chat.ask(input('same', patch)), /MESSAGE_BINDING_MISMATCH/);
  }
  const packDir = path.join(root, 'pack'); await cp(pack.dir, packDir, { recursive: true });
  await writeFile(path.join(packDir, 'roles/coordinator/SOUL.md'), '不同的角色立场。');
  await assert.rejects(chat.ask(input('same', { pack: await loadCrewPack(packDir) })), /MESSAGE_BINDING_MISMATCH/);
  assert.equal(calls, 1);
});

test('disconnect and missing usage hold an unknown reservation and block later actors and later UTC days after restart', async t => {
  for (const mode of ['disconnect', 'missing-usage']) {
    const { db, file, input } = await fixture(t); let calls = 0;
    const chat = new ChannelDiscussion(db, { ...config, execute: async () => {
      calls++; if (mode === 'disconnect') throw new Error('secret diagnostic must not escape');
      return { ...response(), usageKnown: false, estimatedCostUsd: undefined };
    } });
    await assert.rejects(chat.ask(input('unknown')), /CHANNEL_CHAT_OUTCOME_UNKNOWN/);
    const row = db.raw.prepare('SELECT status,cost_usd,reserve_usd FROM channel_discussion_turns').get()!;
    assert.equal(row.status, 'unknown'); assert.equal(row.cost_usd, null); assert.equal(row.reserve_usd, .01);
    db.close(); const reopened = new CrewDb(file);
    try {
      const next = new ChannelDiscussion(reopened, { ...config, now: () => new Date('2030-01-01T00:00:00Z'),
        execute: async () => { calls++; return response(); } });
      await assert.rejects(next.ask(input('unknown')), /OUTCOME_UNKNOWN/);
      await assert.rejects(next.ask(input('later', { actorUnionId: 'actor-b' })), /OUTCOME_UNKNOWN/);
      assert.equal(calls, 1);
    } finally { reopened.close(); }
  }
});

test('empty provider text retains known fees while holding the reservation and blocking automatic replay', async t => {
  const { db, input } = await fixture(t);
  const chat = new ChannelDiscussion(db, { ...config, fetchImpl: async () => new Response(JSON.stringify({
    model: config.model, content: [], usage: { input_tokens: 20, output_tokens: 0, cost: .0004 },
  })) });
  await assert.rejects(chat.ask(input('empty')), /OUTCOME_UNKNOWN/);
  const row = db.raw.prepare('SELECT status,cost_usd,input_tokens FROM channel_discussion_turns').get()!;
  assert.equal(row.status, 'unknown'); assert.equal(row.cost_usd, .0004); assert.equal(row.input_tokens, 20);
});

test('channel budget separates daily known costs from cross-day unknown reservations without writing or calling models', async t => {
  const { db, input } = await fixture(t); let calls = 0;
  let now = new Date('2026-12-02T23:59:00Z');
  const chat = new ChannelDiscussion(db, { ...config, dailyBudgetUsd: .07, now: () => now,
    execute: async () => {
      calls++;
      if (calls === 2) throw new RoleChatResponseError('MODEL_EMPTY_RESPONSE', response('', .0004));
      return response('短答复', .001);
    } });
  await chat.ask(input('paid'));
  await assert.rejects(chat.ask(input('uncertain')), /OUTCOME_UNKNOWN/);
  const before = db.raw.prepare('SELECT total_changes() AS n').get()!.n;
  const today = chat.budget('chat-a');
  assert.equal(today.dayKey, '2026-12-02');
  assert.ok(Math.abs(today.spentUsd - .0014) < 1e-12);
  assert.equal(today.reservedUsd, .01); assert.equal(today.dailyLimitUsd, .07);
  assert.equal(today.completedTurns, 1); assert.equal(today.unknownTurns, 1);
  assert.deepEqual(chat.budget('chat-b'), { dayKey: '2026-12-02', spentUsd: 0, reservedUsd: 0,
    dailyLimitUsd: .07, completedTurns: 0, unknownTurns: 0 });
  now = new Date('2026-12-03T00:01:00Z');
  assert.deepEqual(chat.budget('chat-a'), { dayKey: '2026-12-03', spentUsd: 0, reservedUsd: .01,
    dailyLimitUsd: .07, completedTurns: 0, unknownTurns: 1 });
  assert.equal(db.raw.prepare('SELECT total_changes() AS n').get()!.n, before);
  assert.equal(calls, 2);
});

test('a completed receipt write failure preserves the known charge as unknown, with no reply or new call', async t => {
  const { db, input } = await fixture(t); let calls = 0;
  const chat = new ChannelDiscussion(db, { ...config, execute: async () => { calls++; return response(); } });
  db.raw.exec(`CREATE TRIGGER refuse_completed_receipt BEFORE UPDATE ON channel_discussion_turns
    WHEN NEW.status='completed' BEGIN SELECT RAISE(ABORT,'fixture write failure'); END`);
  await assert.rejects(chat.ask(input('persist')), /OUTCOME_UNKNOWN/);
  const row = db.raw.prepare('SELECT status,cost_usd,reply FROM channel_discussion_turns').get()!;
  assert.equal(row.status, 'unknown'); assert.equal(row.cost_usd, .001); assert.equal(row.reply, null);
  await assert.rejects(chat.ask(input('persist')), /OUTCOME_UNKNOWN/);
  assert.equal(calls, 1);
});

test('two instances cannot dispatch concurrently in one chat, and a started row blocks another day', async t => {
  const { db, file, input } = await fixture(t); let calls = 0;
  let enter!: () => void; const entered = new Promise<void>(resolve => { enter = resolve; });
  const first = new ChannelDiscussion(db, { ...config, execute: async () => {
    calls++; enter(); return new Promise(() => {});
  } });
  const pending = first.ask(input('in-flight'));
  const outcome = pending.catch(error => error);
  await entered;
  const otherDb = new CrewDb(file);
  try {
    const next = new ChannelDiscussion(otherDb, { ...config, now: () => new Date('2030-01-01T00:00:00Z'),
      execute: async () => { calls++; return response(); } });
    await assert.rejects(next.ask(input('another-message')), /OUTCOME_UNKNOWN/);
    await assert.rejects(next.ask(input('in-flight')), /OUTCOME_UNKNOWN/);
    assert.equal(calls, 1);
  } finally { otherDb.close(); await first.abortAllAndDrain(); }
  assert.match(String(await outcome), /OUTCOME_UNKNOWN/);
});

test('provider token or fee cap breaches keep known costs and prevent subsequent requests', async t => {
  for (const patch of [{ estimatedCostUsd: .02 }, { outputTokens: 1201 }, { usageKnown: false, estimatedCostUsd: .001 }]) {
    const { db, input } = await fixture(t); let calls = 0;
    const chat = new ChannelDiscussion(db, { ...config, execute: async () => { calls++; return { ...response(), ...patch }; } });
    await assert.rejects(chat.ask(input('breach')), /OUTCOME_UNKNOWN/);
    const row = db.raw.prepare('SELECT status,cost_usd FROM channel_discussion_turns').get()!;
    assert.equal(row.status, 'unknown'); assert.equal(row.cost_usd, patch.estimatedCostUsd ?? .001);
    await assert.rejects(chat.ask(input('after')), /OUTCOME_UNKNOWN/);
    assert.equal(calls, 1);
  }
});

test('abortAllAndDrain bounds a hanging executor, persists unknown and never invokes queued work', async t => {
  const { db, input } = await fixture(t); let calls = 0;
  let enter!: () => void; const entered = new Promise<void>(resolve => { enter = resolve; });
  const chat = new ChannelDiscussion(db, { ...config, execute: async () => {
    calls++; enter(); return new Promise(() => {});
  } });
  const first = chat.ask(input('first')); const second = chat.ask(input('second'));
  const results = Promise.allSettled([first, second]);
  await entered;
  assert.equal(chat.budget('chat-a').unknownTurns, 1);
  assert.equal(chat.budget('chat-a').reservedUsd, .01);
  assert.equal(chat.budget('chat-a').spentUsd, 0);
  await chat.abortAllAndDrain();
  assert.ok((await results).every(item => item.status === 'rejected'));
  assert.equal(calls, 1);
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM channel_discussion_turns').get()!.n, 1);
  assert.equal(db.raw.prepare('SELECT status FROM channel_discussion_turns').get()!.status, 'unknown');
});

test('daily reserve is transactionally enforced across backend instances, and unsupported routes never call the executor', async t => {
  const { db, file, input } = await fixture(t); let calls = 0;
  const options = { ...config, dailyBudgetUsd: .01, execute: async () => { calls++; return response('短答复', .006); } };
  const chat = new ChannelDiscussion(db, options);
  await chat.ask(input('spent'));
  const otherDb = new CrewDb(file);
  try {
    const second = new ChannelDiscussion(otherDb, options);
    await assert.rejects(second.ask(input('over-budget')), /DAILY_BUDGET/);
    assert.equal(calls, 1);
  } finally { otherDb.close(); }
  for (const route of [{ baseUrl: 'https://example.com' }, { model: 'unverified-model' },
    { baseUrl: 'https://opencode.ai/inference/go/anthropic?redirect=1' }, { turnReserveUsd: .000001 }]) {
    const rejected = new ChannelDiscussion(db, { ...config, ...route, execute: async () => { calls++; return response(); } });
    await assert.rejects(rejected.ask(input('refused-' + calls, { chatId: 'route-chat' })), /ROUTE_UNPRICED|RESERVE_INSUFFICIENT/);
  }
  assert.equal(calls, 1);
});

test('UTF-8 bounds reject oversized user text before an intent, cap complete request bytes and preserve valid text', async t => {
  const { db, input, root, pack } = await fixture(t); let calls = 0;
  const packDir = path.join(root, 'pack'); await cp(pack.dir, packDir, { recursive: true });
  await mkdir(path.join(packDir, 'roles/coordinator/wiki/large'), { recursive: true });
  await writeFile(path.join(packDir, 'roles/coordinator/wiki/large/context.md'), '界'.repeat(20_000));
  const largePack = await loadCrewPack(packDir);
  const chat = new ChannelDiscussion(db, { ...config, execute: async (_profile, turns, options) => {
    calls++;
    assert.equal(options.maxOutputTokens, 1200); assert.equal(options.timeoutMs, 60_000);
    const payload = JSON.stringify({ model: config.model, max_tokens: 1200, system: options.systemPrompt, messages: turns });
    assert.ok(Buffer.byteLength(payload, 'utf8') <= 16 * 1024);
    assert.doesNotMatch(options.systemPrompt!, /\ufffd/);
    return response('答'.repeat(1500));
  } });
  await assert.rejects(chat.ask(input('huge', { text: '界'.repeat(1000) })), /TEXT_INVALID/);
  const result = await chat.ask(input('bounded', { text: '界'.repeat(600), pack: largePack }));
  assert.ok(Buffer.byteLength(result, 'utf8') <= 2048); assert.doesNotMatch(result, /\ufffd/);
  assert.equal(calls, 1);
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM channel_discussion_turns').get()!.n, 1);
});

test('runRoleChat preserves old defaults and accepts short read-only overrides with explicit usage evidence', async t => {
  const { pack } = await fixture(t); const profile: RoleProfile = await loadRoleProfile(pack, 'coordinator');
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ content: [{ type: 'text', text: '答复' }], model: config.model,
      usage: { input_tokens: 10, output_tokens: 2 } }));
  };
  const original = await runRoleChat(profile, [{ role: 'user', content: '问题' }], { ...config, fetchImpl });
  assert.equal(bodies[0]!.max_tokens, 1200); assert.match(String(bodies[0]!.system), /单一角色/);
  assert.equal(original.usageKnown, true); assert.ok(original.estimatedCostUsd! > 0);
  await runRoleChat(profile, [{ role: 'user', content: '问题' }], {
    ...config, fetchImpl, systemPrompt: '只读简短讨论。', maxOutputTokens: 400, timeoutMs: 15000,
  });
  assert.equal(bodies[1]!.max_tokens, 400); assert.equal(bodies[1]!.system, '只读简短讨论。');
  await assert.rejects(runRoleChat(profile, [{ role: 'user', content: '问题' }], { ...config,
    fetchImpl: async () => new Response(JSON.stringify({ content: [], usage: { input_tokens: 10, output_tokens: 0, cost: .001 } })),
  }), error => error instanceof RoleChatResponseError && error.usage.estimatedCostUsd === .001);
});
