import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { CrewDb } from '../apps/server/src/store/db.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';
import { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { PackRuntimeRegistry } from '../apps/server/src/engine/pack-runtime-registry.js';
import { BusinessActions } from '../apps/server/src/gateway/business-actions.js';
import { ChannelConfiguration } from '../apps/server/src/gateway/channel-configuration.js';
import type { ConsoleActor, ConsoleCommand } from '../apps/server/src/web/console-sessions.js';

type ConfigCommand = Extract<ConsoleCommand, { action: 'channel_config' }>;
const actor: ConsoleActor = { actorUnionId: 'config-admin', chatId: 'chat' };

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-business-config-recovery-'));
  const packId = 'mvp-brief-spec-crew';
  await cp(path.resolve('crews', packId), path.join(root, 'crews', packId), { recursive: true });
  const databaseFile = path.join(root, 'data/state.sqlite');
  let db = new CrewDb(databaseFile), modelCalls = 0;
  const services = () => {
    const runtimes = new PackRuntimeRegistry(db, root, pack => new WorkflowRunner(db, root, pack, { execute: async () => {
      modelCalls++; throw new Error('RECOVERY_MUST_NOT_EXECUTE_MODEL');
    } }), undefined, new Set(['pi']));
    const configuration = new ChannelConfiguration(db, runtimes, {
      allowedChatIds: new Set(['chat']), adminUnionIds: new Set([actor.actorUnionId]),
    });
    const actions = new BusinessActions(db, configuration, runtimes, new Lanes());
    return { runtimes, configuration, actions };
  };
  let current = services();
  current.runtimes.seedChannel('chat', 'feishu', '合成配置群', packId, 2, .4);
  await current.runtimes.forChat('chat');
  const command: ConfigCommand = { action: 'channel_config', requestId: 'recover-config-0001', defaultPackId: packId,
    defaultBudgetCents: 300, stepBudgetCents: 50, context: '已确认的合成背景。',
    expectedConfigHash: current.configuration.snapshot('chat').configHash };
  const reserve = () => {
    // Persist exactly the pre-await intent boundary, then close the connection as a crashed process would.
    const digest = createHash('sha256').update(JSON.stringify([actor, command])).digest('hex');
    db.raw.prepare(`INSERT INTO business_action_receipts
      (request_id,actor_union_id,chat_id,payload_sha256,result_json,created_at,state,command_json)
      VALUES(?,?,?,?,?,?,'pending',?)`).run(command.requestId, actor.actorUnionId, actor.chatId, digest,
      JSON.stringify({ ok: false, message: '这条配置正在处理，请稍后刷新。' }), new Date().toISOString(), JSON.stringify(command));
  };
  const reopen = () => { db.close(); db = new CrewDb(databaseFile); current = services(); return current; };
  const count = () => (db.raw.prepare('SELECT count(*) AS n FROM channel_config_changes').get() as { n: number }).n;
  const assertRecovered = async () => {
    const before = count();
    assert.equal((await current.actions.execute({ ...actor, actorUnionId: 'different-person' }, command)).ok, false);
    assert.equal((await current.actions.execute(actor, { action: 'stop', projectId: '11111111-1111-4111-8111-111111111111',
      requestId: command.requestId })).ok, false);
    assert.equal(count(), before, 'A conflicting actor/action cannot settle or execute the pending configuration');
    await current.actions.recoverPendingConfigurations();
    const snapshot = current.configuration.snapshot('chat');
    assert.equal(snapshot.context, command.context);
    assert.equal(snapshot.projectBudgetUsd, 3); assert.equal(snapshot.stepBudgetUsd, .5);
    assert.equal(snapshot.version, 1); assert.equal(count(), 1);
    const receipt = db.raw.prepare('SELECT state,result_json FROM business_action_receipts WHERE request_id=?')
      .get(command.requestId) as { state: string; result_json: string };
    assert.equal(receipt.state, 'complete'); assert.equal(JSON.parse(receipt.result_json).ok, true);
    await current.actions.recoverPendingConfigurations();
    assert.equal((await current.actions.execute(actor, command)).ok, true);
    assert.equal(count(), 1); assert.equal(current.configuration.snapshot('chat').version, 1);
    assert.equal((await current.actions.execute({ ...actor, actorUnionId: 'different-person' }, command)).ok, false);
    assert.equal((await current.actions.execute(actor, { action: 'stop', projectId: '11111111-1111-4111-8111-111111111111',
      requestId: command.requestId })).ok, false);
    assert.equal(count(), 1); assert.equal(current.configuration.snapshot('chat').context, command.context);
  };
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); assert.equal(modelCalls, 0); });
  return { reserve, reopen, command, actor, services: () => current, count, assertRecovered };
}

test('a reserved configuration intent resumes after reopening the database without duplicate configuration changes', async t => {
  const f = await fixture(t);
  f.reserve(); assert.equal(f.count(), 0);
  f.reopen();
  await f.assertRecovered();
});

test('a configuration committed before its business receipt settles is reconciled once after reopening the database', async t => {
  const f = await fixture(t);
  f.reserve();
  await f.services().configuration.update({ ...f.command, ...f.actor });
  assert.equal(f.count(), 1);
  f.reopen();
  await f.assertRecovered();
});
