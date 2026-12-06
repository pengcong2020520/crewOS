import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { CrewDb } from '../apps/server/src/store/db.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';
import { PackRuntimeRegistry } from '../apps/server/src/engine/pack-runtime-registry.js';
import type { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { ChannelConfiguration, type UpdateChannelConfig } from '../apps/server/src/gateway/channel-configuration.js';
import { BusinessActions } from '../apps/server/src/gateway/business-actions.js';
import { ingestBusinessMessage } from '../apps/server/src/gateway/feishu-ingress.js';

const briefId = 'mvp-brief-spec-crew';
const fullId = 'mvp-fullstack-crew';
async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-channel-config-'));
  for (const id of [briefId, fullId]) {
    await cp(path.resolve('crews', id), path.join(root, 'crews', id), { recursive: true });
  }
  // A structurally complete harness pack proves the explicit runtime exclusion,
  // rather than accidentally passing because the small repository harness lacks assets.
  const harnessDir = path.join(root, 'crews', 'harness-crew');
  await cp(path.resolve('crews', briefId), harnessDir, { recursive: true });
  const harnessFile = path.join(harnessDir, 'crew.yaml');
  const harness = YAML.parse(await readFile(harnessFile, 'utf8')) as { id: string; roles: Array<{ runtime: string }> };
  harness.id = 'harness-crew';
  for (const role of harness.roles) role.runtime = 'harness';
  await writeFile(harnessFile, YAML.stringify(harness));
  const file = path.join(root, 'state.sqlite');
  const db = new CrewDb(file);
  const aborts: string[] = [];
  const runtimes = new PackRuntimeRegistry<WorkflowRunner>(db, root, () => ({ repoRoot: root,
    abort: (id: string) => { aborts.push(id); }, resume: async () => { throw new Error('NO_MODEL_OR_WORKFLOW_IN_THIS_FIXTURE'); },
  }) as unknown as WorkflowRunner, undefined, new Set(['messages-tool-use', 'pi']));
  runtimes.seedChannel('chat-a', 'feishu', 'A', briefId, 2, .4);
  runtimes.seedChannel('chat-b', 'feishu', 'B', fullId, 3, .5);
  runtimes.seedChannel('not-allowed', 'feishu', 'Private', briefId, 1, .2);
  const policy = { allowedChatIds: new Set(['chat-a', 'chat-b']), adminUnionIds: new Set(['admin', 'admin-two']) };
  const configuration = new ChannelConfiguration(db, runtimes, policy);
  const input = (requestId: string, patch: Partial<UpdateChannelConfig> = {}): UpdateChannelConfig => ({
    chatId: 'chat-a', actorUnionId: 'admin', requestId, expectedConfigHash: configuration.snapshot('chat-a').configHash,
    defaultPackId: briefId, defaultBudgetCents: 250, stepBudgetCents: 45, context: '合成业务背景', ...patch,
  });
  const lanes = new Lanes();
  const create = async (chatId: string, messageId: string, actorUnionId = 'owner') => {
    const runtime = await runtimes.forChat(chatId);
    const result = ingestBusinessMessage(db, lanes, { allowedGroupChats: policy.allowedChatIds,
      pack: runtime.pack, packHash: runtime.packHash, projectBudgetUsd: runtime.channel.default_budget_usd,
      stepBudgetUsd: runtime.channel.step_budget_usd }, {
      domain: 'feishu', chatId, chatType: 'group', messageId, senderUnionId: actorUnionId,
      mentionedBusinessBot: false, text: '/new 合成需求',
    });
    assert.equal(result.kind, 'project');
    if (result.kind !== 'project') throw new Error('EXPECTED_PROJECT');
    return result.project;
  };
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  return { root, file, db, runtimes, configuration, input, create, policy, lanes, aborts };
}

test('channel configuration requires both an allowed group and a configured administrator', async t => {
  const { db, configuration, input } = await fixture(t);
  assert.equal(configuration.canConfigure('chat-a', 'admin'), true);
  for (const [chatId, actorUnionId] of [['chat-a', 'ordinary'], ['not-allowed', 'admin'], ['absent', 'admin']]) {
    assert.equal(configuration.canConfigure(chatId!, actorUnionId!), false);
    await assert.rejects(configuration.update(input('forbidden', { chatId, actorUnionId })), /CHANNEL_CONFIG_FORBIDDEN/);
  }
  assert.throws(() => configuration.snapshot('not-allowed'), /CHANNEL_NOT_ALLOWED/);
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM channel_config_changes').get()!.n, 0);
  assert.equal(configuration.snapshot('chat-a').version, 0);
});

test('channel configuration validates integer cents, relation, context and request identity without writes', async t => {
  const { db, configuration, input } = await fixture(t);
  const before = configuration.snapshot('chat-a');
  const invalid: Array<Partial<UpdateChannelConfig>> = [
    { defaultBudgetCents: 0 }, { defaultBudgetCents: 1001 }, { defaultBudgetCents: 2.5 },
    { defaultBudgetCents: NaN }, { defaultBudgetCents: Infinity }, { stepBudgetCents: 0 },
    { stepBudgetCents: 201 }, { stepBudgetCents: 2.5 }, { defaultBudgetCents: 100, stepBudgetCents: 101 },
    { context: 'x'.repeat(1001) }, { context: 'hidden\0context' }, { context: 123 as unknown as string },
    { context: null as unknown as string }, { defaultPackId: '../outside' },
    { requestId: 'with spaces' }, { requestId: 'r'.repeat(161) }, { expectedConfigHash: 'bad' },
  ];
  for (let index = 0; index < invalid.length; index++) {
    await assert.rejects(configuration.update(input('bad-' + index, invalid[index])), /CHANNEL_CONFIG_INVALID/);
  }
  assert.deepEqual(configuration.snapshot('chat-a'), before);
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM channel_config_changes').get()!.n, 0);
  const smallest = await configuration.update(input('smallest', { defaultBudgetCents: 1, stepBudgetCents: 1, context: '' }));
  assert.equal(smallest.snapshot.projectBudgetUsd, .01); assert.equal(smallest.snapshot.stepBudgetUsd, .01);
  const largest = await configuration.update(input('largest', { defaultBudgetCents: 1000, stepBudgetCents: 200,
    context: '界'.repeat(1000) }));
  assert.equal(largest.snapshot.projectBudgetUsd, 10); assert.equal(largest.snapshot.stepBudgetUsd, 2);
});

test('configuration CAS rejects stale writers and ABA even when all editable values are restored', async t => {
  const { configuration, input } = await fixture(t);
  const original = configuration.snapshot('chat-a');
  const changed = await configuration.update(input('to-b', { defaultPackId: fullId }));
  assert.equal(changed.snapshot.version, 1);
  const restored = await configuration.update(input('to-a', { defaultPackId: original.defaultPackId,
    defaultBudgetCents: original.projectBudgetUsd * 100, stepBudgetCents: original.stepBudgetUsd * 100,
    context: original.context }));
  assert.equal(restored.snapshot.version, 2);
  assert.equal(restored.snapshot.defaultPackId, original.defaultPackId);
  assert.equal(restored.snapshot.projectBudgetUsd, original.projectBudgetUsd);
  assert.equal(restored.snapshot.context, original.context);
  assert.notEqual(restored.snapshot.configHash, original.configHash);
  await assert.rejects(configuration.update(input('stale-cas', { expectedConfigHash: original.configHash })), /CHANNEL_CONFIG_CHANGED/);
  assert.equal(configuration.snapshot('chat-a').version, 2);
});

test('configuration rechecks administrator and group permission after asynchronous pack validation', async t => {
  for (const revoke of ['admin', 'chat'] as const) {
    const { configuration, input, db, runtimes, policy } = await fixture(t);
    const original = runtimes.forPackId.bind(runtimes);
    let entered!: () => void, release!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    runtimes.forPackId = async id => { const runtime = await original(id); entered(); await held; return runtime; };
    const before = configuration.snapshot('chat-a');
    const changing = configuration.update(input('revoke-during-load', { defaultPackId: fullId }));
    await ready;
    if (revoke === 'admin') policy.adminUnionIds.delete('admin'); else policy.allowedChatIds.delete('chat-a');
    release();
    await assert.rejects(changing, /CHANNEL_CONFIG_FORBIDDEN/);
    const current = db.raw.prepare('SELECT default_pack_id,default_budget_usd,step_budget_usd FROM channels WHERE chat_id=?').get('chat-a')!;
    assert.equal(current.default_pack_id, before.defaultPackId);
    assert.equal(current.default_budget_usd, before.projectBudgetUsd);
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM channel_config_changes').get()!.n, 0);
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM channel_config_versions').get()!.n, 0);
  }
});

test('same configuration request is durable and idempotent, while altered actor, chat or payload is rejected', async t => {
  const { configuration, input, db, file, runtimes, root, policy } = await fixture(t);
  const request = input('durable-request');
  const first = await configuration.update(request);
  assert.equal(first.duplicate, false);
  const replay = await configuration.update(request);
  assert.equal(replay.duplicate, true); assert.equal(replay.snapshot.version, 1);
  for (const patch of [{ context: 'changed' }, { actorUnionId: 'admin-two' }, { chatId: 'chat-b' },
    { defaultBudgetCents: 300 }, { expectedConfigHash: first.snapshot.configHash }]) {
    await assert.rejects(configuration.update({ ...request, ...patch }), /CHANNEL_CONFIG_REPLAY_CONFLICT/);
  }
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM channel_config_changes').get()!.n, 1);
  const secondDb = new CrewDb(file);
  try {
    const restarted = new ChannelConfiguration(secondDb,
      new PackRuntimeRegistry(secondDb, root, runtimes.createRunner, undefined, new Set(['messages-tool-use', 'pi'])), policy);
    assert.equal((await restarted.update(request)).duplicate, true);
    assert.equal(restarted.snapshot('chat-a').version, 1);
    assert.equal(secondDb.raw.prepare('SELECT count(*) AS n FROM channel_config_changes').get()!.n, 1);
  } finally { secondDb.close(); }
});

test('a replay after later configuration changes never restores the earlier defaults', async t => {
  const { configuration, input, db } = await fixture(t);
  const request = input('original'); await configuration.update(request);
  const later = await configuration.update(input('later', { defaultPackId: fullId, defaultBudgetCents: 600, stepBudgetCents: 100 }));
  assert.equal((await configuration.update(request)).duplicate, true);
  assert.deepEqual(configuration.snapshot('chat-a'), later.snapshot);
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM channel_config_changes').get()!.n, 2);
});

test('new defaults affect only new roots; existing project pack, hash and limits remain pinned', async t => {
  const { configuration, input, db, runtimes, create } = await fixture(t);
  const original = await create('chat-a', 'old-root');
  const oldRuntime = await runtimes.forProject(original.id);
  const foreignBefore = configuration.snapshot('chat-b');
  await configuration.update(input('switch-team', { defaultPackId: fullId, defaultBudgetCents: 650, stepBudgetCents: 125,
    context: '只影响以后新项目的背景' }));
  const fresh = await create('chat-a', 'new-root');
  assert.equal(fresh.pack_id, fullId); assert.equal(fresh.budget_limit_usd, 6.5); assert.equal(fresh.step_limit_usd, 1.25);
  const pinned = await runtimes.forProject(original.id);
  assert.equal(pinned.pack.manifest.id, briefId); assert.equal(pinned.packHash, oldRuntime.packHash);
  assert.deepEqual(db.getProject(original.id), original);
  assert.deepEqual(configuration.snapshot('chat-b'), foreignBefore);
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM projects').get()!.n, 2);
});

test('selectable teams exclude harness and failed harness/missing selections leave the binding unchanged', async t => {
  const { configuration, input, db, runtimes } = await fixture(t);
  const choices = await configuration.packs();
  assert.deepEqual(choices.map(pack => pack.id).sort(), [briefId, fullId].sort());
  const before = configuration.snapshot('chat-a');
  const registeredBefore = (db.raw.prepare("SELECT count(*) AS n FROM crew_packs WHERE pack_id='harness-crew'")
    .get() as { n: number }).n;
  await assert.rejects(runtimes.forPackId('harness-crew'), /PACK_NOT_EXECUTABLE.*harness/);
  await assert.rejects(configuration.update(input('harness', { defaultPackId: 'harness-crew' })), /PACK_NOT_EXECUTABLE.*harness/);
  await assert.rejects(configuration.update(input('missing', { defaultPackId: 'missing-crew' })));
  assert.deepEqual(configuration.snapshot('chat-a'), before);
  assert.equal((db.raw.prepare("SELECT count(*) AS n FROM crew_packs WHERE pack_id='harness-crew'")
    .get() as { n: number }).n, registeredBefore);
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM channel_config_changes').get()!.n, 0);
});

test('audit failure rolls back channel values, CAS version and request receipt atomically', async t => {
  const { configuration, input, db } = await fixture(t);
  const before = configuration.snapshot('chat-a');
  db.raw.exec(`CREATE TRIGGER refuse_config_audit BEFORE INSERT ON channel_config_changes
    BEGIN SELECT RAISE(ABORT,'synthetic audit failure'); END`);
  await assert.rejects(configuration.update(input('audit-failure', { defaultPackId: fullId })));
  assert.deepEqual(configuration.snapshot('chat-a'), before);
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM channel_config_changes').get()!.n, 0);
});

test('business actions use one request identity across configuration and project mutations', async t => {
  const { configuration, input, db, runtimes, lanes, create } = await fixture(t);
  const project = await create('chat-a', 'owned-root', 'admin');
  const actions = new BusinessActions(db, configuration, runtimes, lanes);
  const request = input('one-business-request');
  const { chatId, actorUnionId, ...payload } = request;
  const applied = await actions.execute({ chatId, actorUnionId }, { action: 'channel_config', ...payload });
  assert.equal(applied.ok, true);
  const crossed = await actions.execute({ chatId, actorUnionId }, {
    action: 'stop', projectId: project.id, requestId: request.requestId,
  });
  assert.equal(crossed.ok, false);
  assert.equal(db.getProject(project.id)!.status, 'queued');
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='project_stopped'").get()!.n, 0);
});

test('pending configuration recovery scans bounded pages past malformed records without losing the 101st request', async t => {
  const { configuration, input, db, runtimes, lanes } = await fixture(t);
  const actions = new BusinessActions(db, configuration, runtimes, lanes);
  const insert = db.raw.prepare(`INSERT INTO business_action_receipts
    (request_id,actor_union_id,chat_id,payload_sha256,result_json,created_at,state,command_json)
    VALUES(?,?,?,?,?,?,'pending',?)`);
  const actor = { actorUnionId: 'admin', chatId: 'chat-a' };
  insert.run('malformed-first', actor.actorUnionId, actor.chatId, '0'.repeat(64), '{}', 'now', '{broken');
  for (let index = 0; index < 101; index++) {
    const { chatId: _chat, actorUnionId: _actor, ...value } = input(`recover-${index}`);
    const command = { action: 'channel_config' as const, ...value };
    const digest = createHash('sha256').update(JSON.stringify([actor, command])).digest('hex');
    insert.run(command.requestId, actor.actorUnionId, actor.chatId, digest, '{}', 'now', JSON.stringify(command));
  }
  await actions.recoverPendingConfigurations();
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM business_action_receipts WHERE state='complete'").get()!.n, 101);
  assert.equal(db.raw.prepare("SELECT state FROM business_action_receipts WHERE request_id='recover-100'").get()!.state, 'complete');
  assert.equal(db.raw.prepare("SELECT state FROM business_action_receipts WHERE request_id='malformed-first'").get()!.state, 'pending');
  assert.equal(configuration.snapshot('chat-a').version, 1);
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM channel_config_changes').get()!.n, 1);
  await actions.recoverPendingConfigurations();
  assert.equal(configuration.snapshot('chat-a').version, 1);
});

test('recovery with revoked permissions cannot execute a pending change or revert an already committed one', async t => {
  for (const committed of [false, true]) {
    const { configuration, input, db, runtimes, lanes, policy } = await fixture(t);
    const actions = new BusinessActions(db, configuration, runtimes, lanes);
    const value = input('revoked-recovery');
    const { chatId, actorUnionId, ...payload } = value;
    const actor = { actorUnionId, chatId };
    const command = { action: 'channel_config' as const, ...payload };
    db.raw.prepare(`INSERT INTO business_action_receipts
      (request_id,actor_union_id,chat_id,payload_sha256,result_json,created_at,state,command_json)
      VALUES(?,?,?,?,?,?,'pending',?)`).run(command.requestId, actorUnionId, chatId,
        createHash('sha256').update(JSON.stringify([actor, command])).digest('hex'), '{}', 'now', JSON.stringify(command));
    if (committed) await configuration.update(value);
    const before = configuration.snapshot(chatId);
    policy.adminUnionIds.delete(actorUnionId);
    await actions.recoverPendingConfigurations();
    assert.deepEqual(configuration.snapshot(chatId), before);
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM channel_config_changes').get()!.n, committed ? 1 : 0);
    assert.equal((await actions.execute(actor, command)).ok, false);
  }
});
