import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { test } from 'node:test';
import { FeishuGateCards } from '../apps/server/src/gateway/feishu-gate-cards.js';
import { attentionFixture, deferred, newScope, oldScope } from './helpers/attention.js';

type Fixture = Awaited<ReturnType<typeof attentionFixture>>;
const decisions = (f: Fixture) => f.state.db.raw.prepare("SELECT payload_json FROM project_events WHERE kind='gate_decision' ORDER BY seq")
  .all().map(row => JSON.parse(String(row.payload_json)));
const openCards = (f: Fixture) => f.state.db.raw.prepare("SELECT message_id FROM feishu_gate_cards WHERE state='open'").all()
  .map(row => row.message_id);
const reply = { replyTo: 'root', replyInThread: true as const };

test('boot delivers the waiting round missed before card preparation without repeating a step or charge', async t => {
  const f = await attentionFixture(t);
  const p = f.create();
  await f.state.experience.sync(p.id, f.channel);
  const waiting = await f.state.runner.resume(p.id);
  assert.equal(waiting.status, 'waiting_gate');
  assert.equal(f.sends.length, 0);
  await f.restart();
  assert.deepEqual(openCards(f), ['gate-1']);
  assert.deepEqual(f.sends[0]!.options, reply);
  assert.match(JSON.stringify(f.cards.get('gate-1')), new RegExp(oldScope));
  await f.restart();
  assert.equal(f.settings.executions, 1);
  assert.equal(f.state.db.getProject(p.id)?.spent_usd, waiting.spent_usd);
  assert.equal(f.sends.length, 1);
  assert.equal(f.messages.length, 0);
  await f.click('gate-1', 'peer');
  assert.equal(decisions(f).length, 0);
  await f.click('gate-1');
  assert.equal(f.state.db.getProject(p.id)?.status, 'done');
  assert.equal(decisions(f).length, 1);
});

for (const scenario of ['normal', 'recoveredBeforeRevision', 'listedOnRevision', 'listedOnlyAfterRestart']) {
  test('same gate and choice keys after rework only accept the revised card: ' + scenario, async t => {
    const f = await attentionFixture(t);
    f.settings.loseFirstReceipt = scenario !== 'normal';
    f.settings.listed = scenario !== 'listedOnlyAfterRestart';
    await f.connect();
    await f.send('root', '/new 制作画册');
    await f.connection.drain();
    const p = f.state.db.getProjectByThread('chat', 'root')!;
    assert.equal(p.status, 'waiting_gate');
    assert.equal(f.sends.length, 1);
    assert.match(JSON.stringify(f.cards.get('gate-1')), new RegExp(oldScope));
    if (scenario === 'recoveredBeforeRevision') await f.restart();
    assert.deepEqual(openCards(f), ['normal', 'recoveredBeforeRevision'].includes(scenario) ? ['gate-1'] : []);

    f.settings.scope = newScope;
    await f.send('note', newScope, 'root');
    await f.send('return', '/reject', 'root');
    await f.connection.drain();
    assert.match(await readFile(path.join(f.root, 'workspace', p.id, 'artifacts/brief/scope-brief.md'), 'utf8'), new RegExp(newScope));
    assert.equal(f.settings.executions, 2);
    assert.deepEqual(decisions(f).map(event => event.decision), ['reject']);
    assert.deepEqual(openCards(f), ['gate-2']);
    if (scenario !== 'listedOnlyAfterRestart') assert.match(JSON.stringify(f.cards.get('gate-1')), /已打回/);
    f.settings.listed = true;
    await f.restart();
    await f.restart();
    assert.equal(f.sends.length, 2);
    assert.ok(f.sends.every(send => send.chat === 'chat' && send.options?.replyTo === 'root' && send.options.replyInThread));
    assert.equal(f.settings.executions, 2);
    assert.equal(f.state.db.getProject(p.id)?.spent_usd, .02);
    assert.deepEqual(openCards(f), ['gate-2']);
    assert.match(JSON.stringify(f.cards.get('gate-1')), /已打回/);
    assert.doesNotMatch(JSON.stringify(f.cards.get('gate-1')), /crewos_gate/);
    assert.match(JSON.stringify(f.cards.get('gate-2')), new RegExp(newScope));
    assert.doesNotMatch(JSON.stringify(f.cards.get('gate-2')), new RegExp(oldScope));
    await f.click('gate-1');
    assert.equal(f.state.db.getProject(p.id)?.status, 'waiting_gate');
    assert.equal(decisions(f).length, 1);
    await f.click('gate-2');
    await f.click('gate-2');
    assert.deepEqual(decisions(f).map(event => event.decision), ['reject', 'approve']);
    assert.equal(f.state.db.getProject(p.id)?.status, 'done');
  });
}

test('no remote match keeps exactly one unresolved send across restarts, then rebinds the original', async t => {
  const f = await attentionFixture(t);
  f.settings.loseFirstReceipt = true;
  f.settings.listed = false;
  await f.connect();
  await f.send('root', '/new 制作画册');
  await f.connection.drain();
  await f.restart();
  await f.restart();
  assert.deepEqual(openCards(f), []);
  assert.equal(f.sends.length, 1);
  assert.ok(f.settings.lookups >= 2);
  f.settings.listed = true;
  await f.restart();
  assert.equal(f.sends.length, 1);
  assert.deepEqual(openCards(f), ['gate-1']);
  assert.equal(f.settings.executions, 1);
});

test('a committed round after progress retirement is described from the authenticated artifacts', async t => {
  const f = await attentionFixture(t);
  const p = f.create();
  await f.state.runner.resume(p.id);
  f.state.db.raw.prepare("DELETE FROM project_events WHERE project_id=? AND kind='agent_tool_call'").run(p.id);
  await f.restart();
  assert.deepEqual(openCards(f), ['gate-1']);
  const card = JSON.stringify(f.cards.get('gate-1'));
  assert.match(card, /范围书待确认/);
  assert.doesNotMatch(card, /请勿批准|缺少真实/);
  await f.click('gate-1');
  assert.equal(f.state.db.getProject(p.id)?.status, 'done');
});

test('an expired wait is never renewed or presented as valid by a restart', async t => {
  const f = await attentionFixture(t);
  await f.connect();
  await f.send('root', '/new 画册');
  await f.connection.drain();
  f.state.db.raw.prepare('UPDATE feishu_gate_cards SET issued_at=?')
    .run(new Date(Date.now() - 15 * 86_400_000).toISOString());
  await f.restart();
  await f.send('status', '/status', 'root');
  assert.match(f.messages.at(-1)!.text, /卡片已过期.*\/approve/);
  await f.click('gate-1');
  assert.equal(decisions(f).length, 0);
  assert.equal(f.sends.length, 1);
  assert.equal(f.settings.executions, 1);
});

test('a receipt after the first thousand replies is recovered without posting a second card', async t => {
  const f = await attentionFixture(t);
  f.settings.loseFirstReceipt = true;
  f.settings.receiptVariant = 'longThread';
  await f.connect();
  await f.send('root', '/new 长话题');
  await f.connection.drain();
  await f.restart();
  assert.deepEqual(openCards(f), ['gate-1']);
  assert.equal(f.sends.length, 1);
  assert.equal(f.settings.executions, 1);
});

for (const variant of ['conflictingRoot', 'wrongNode', 'duplicate', 'incomplete', 'cursorLoop']) {
  test('receipt lookup cannot adopt a mismatched or ambiguous message: ' + variant, async t => {
    const f = await attentionFixture(t);
    f.settings.loseFirstReceipt = true;
    f.settings.receiptVariant = variant;
    await f.connect();
    await f.send('root', '/new 画册');
    await f.connection.drain();
    await f.restart();
    assert.deepEqual(openCards(f), []);
    if (variant === 'cursorLoop') assert.ok(f.settings.lookups <= 4);
    assert.equal(f.sends.length, 1);
    await f.click('gate-1');
    assert.equal(decisions(f).length, 0);
    f.settings.receiptVariant = '';
    await f.restart();
    assert.deepEqual(openCards(f), ['gate-1']);
    assert.equal(f.sends.length, 1);
    assert.equal(f.settings.executions, 1);
  });
}

for (const origin of ['web', 'summary']) {
  test('owner stop from ' + origin + ' retires the remote button immediately', async t => {
    const f = await attentionFixture(t);
    await f.connect();
    await f.send('root', '/new 画册');
    await f.connection.drain();
    const id = f.state.db.getProjectByThread('chat', 'root')!.id;
    if (origin === 'summary') await f.click('summary-root', 'owner', 'stop');
    else {
      const result = await f.connection.executeControl({ actorUnionId: 'owner', chatId: 'chat' },
        { requestId: 'stop-on-web', action: 'stop', projectId: id });
      assert.equal(result.ok, true);
    }
    await f.connection.drain();
    assert.equal(f.state.db.getProject(id)?.status, 'stopped');
    assert.deepEqual(openCards(f), []);
    assert.match(JSON.stringify(f.cards.get('gate-1')), /已停止/);
    await f.click('gate-1');
    assert.equal(decisions(f).length, 0);
    assert.equal(f.settings.executions, 1);
  });
}

test('unconfirmed delivery is visible to the owner and late discovery only closes a retired card without restart', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await attentionFixture(t);
  f.settings.loseFirstReceipt = true;
  f.settings.listed = false;
  await f.connect();
  await f.send('root', '/new 合成文案');
  await f.connection.drain();
  await f.send('where', '/status', 'root');
  assert.match(f.messages.at(-1)!.text, /卡片.*(核对|确认).*\/(approve|reject)/);
  await f.send('return', '/reject', 'root');
  await f.connection.drain();
  f.settings.listed = true;
  const before = f.messages.length;
  t.mock.timers.tick(60_000);
  await f.connection.drain();
  assert.equal(f.messages.length, before);
  assert.deepEqual(openCards(f), ['gate-2']);
  assert.equal(f.sends.length, 2);
  assert.match(JSON.stringify(f.cards.get('gate-1')), /已打回/);
  assert.equal(decisions(f).length, 1);
});

test('late send completion cannot replace the active token even for identical rework bytes', async t => {
  const f = await attentionFixture(t);
  const p = f.create();
  const { db, runner, pack } = f.state;
  await runner.resume(p.id);
  const entered = deferred(), release = deferred();
  f.settings.beforeReceipt = async () => { entered.resolve(); await release.promise; };
  const first = new FeishuGateCards(db, f.appId, f.root);
  const second = new FeishuGateCards(db, f.appId, f.root);
  const pending = first.publish(p.id, pack, oldScope, f.channel, reply);
  try {
    await entered.promise;
    runner.submitGate(p.id, 'owner', 'reject');
    await runner.resume(p.id);
    await second.publish(p.id, pack, oldScope, f.channel, reply);
  } finally { release.resolve(); await pending; }
  assert.deepEqual(openCards(f), ['gate-2']);
  const active = db.raw.prepare('SELECT message_id FROM projects JOIN feishu_gate_cards ON card_token=active_card_token WHERE projects.id=?').get(p.id);
  assert.equal(active?.message_id, 'gate-2');
  assert.equal(decisions(f).length, 1);
  await f.restart();
  assert.deepEqual(openCards(f), ['gate-2']);
  assert.match(JSON.stringify(f.cards.get('gate-1')), /已打回/);
});

test('a deterministic preparation failure is recoverable and never counted as an ambiguous send', async t => {
  const f = await attentionFixture(t);
  const p = f.create();
  await f.state.runner.resume(p.id);
  const questionFile = path.join(f.root, 'workspace', p.id, 'artifacts/brief/questions.json');
  const bytes = await readFile(questionFile);
  await writeFile(questionFile, '{');
  await f.restart();
  assert.equal(f.sends.length, 0);
  assert.equal(f.state.db.raw.prepare("SELECT count(*) n FROM feishu_gate_cards WHERE state='sending'").get()!.n, 0);
  await writeFile(questionFile, bytes);
  await f.restart();
  assert.deepEqual(openCards(f), ['gate-1']);
  assert.equal(f.settings.executions, 1);
});

test('changing the committed question meaning behind the same choice key cannot approve a different publication', async t => {
  const f = await attentionFixture(t);
  await f.connect();
  await f.send('root', '/new 制作画册');
  await f.connection.drain();
  const { db } = f.state;
  const p = db.getProjectByThread('chat', 'root')!;
  const file = path.join(f.root, 'workspace', p.id, 'artifacts/brief/questions.json');
  const replacement = (await readFile(file, 'utf8')).replace(oldScope, newScope);
  await writeFile(file, replacement);
  db.raw.prepare(`INSERT INTO artifact_revisions
    SELECT project_id,artifact_id,version+1,rel_path,?,snapshot_path,upstream_hashes,created_by_agent,trigger_reason,created_at
    FROM artifact_revisions WHERE project_id=? AND artifact_id='clarify_questions'`)
    .run(createHash('sha256').update(replacement).digest('hex'), p.id);
  await f.click('gate-1');
  assert.equal(db.getProject(p.id)?.status, 'waiting_gate');
  assert.equal(decisions(f).length, 0);
  await f.send('stale-approval', '/approve Q1=A', 'root');
  assert.equal(decisions(f).length, 0);
  assert.equal(f.settings.executions, 1);
});

test('the waiting record and the decision identify the same round, including after identical output', async t => {
  const f = await attentionFixture(t);
  const p = f.create();
  const { runner, db } = f.state;
  for (const decision of ['reject', 'approve'] as const) {
    await runner.resume(p.id);
    await runner.resume(p.id);
    runner.submitGate(p.id, 'owner', decision, decision === 'approve' ? { Q1: 'A' } : {});
  }
  const waiting = db.raw.prepare("SELECT payload_json FROM project_events WHERE kind='gate_waiting' ORDER BY seq")
    .all().map(row => JSON.parse(String(row.payload_json)));
  assert.equal(waiting.length, 2);
  assert.notEqual(waiting[0].round, waiting[1].round);
  for (const [index, event] of decisions(f).entries()) {
    assert.match(event.artifactSha256, /^[0-9a-f]{64}$/);
    assert.equal(event.artifactSha256, waiting[index].artifactSha256);
    assert.equal(event.round, waiting[index].round);
  }
});

test('a stopped unknown send can only close when found, never regain approval authority', async t => {
  const f = await attentionFixture(t);
  f.settings.loseFirstReceipt = true;
  f.settings.listed = false;
  await f.connect();
  await f.send('root', '/new 画册');
  await f.connection.drain();
  await f.send('stop', '/stop', 'root');
  f.settings.listed = true;
  await f.restart();
  await f.click('gate-1');
  assert.match(JSON.stringify(f.cards.get('gate-1')), /已停止/);
  assert.equal(f.sends.length, 1);
  assert.deepEqual(openCards(f), []);
  assert.equal(decisions(f).length, 0);
  assert.equal(f.state.db.getProjectByThread('chat', 'root')?.status, 'stopped');
});

for (const delivered of [true, false]) {
  test('a pre-round database retains history and replaces only a reconciled, disabled legacy card: ' + delivered, async t => {
    const f = await attentionFixture(t);
    f.settings.loseFirstReceipt = !delivered;
    f.settings.listed = delivered;
    await f.connect();
    await f.send('root', '/new 制作画册');
    await f.connection.drain();
    const { db } = f.state;
    const p = db.getProjectByThread('chat', 'root')!;
    const code = db.projectCode(p.id);
    const token = db.raw.prepare('SELECT card_token FROM feishu_gate_cards').get()!.card_token;
    // Recreate the actual v1 shape in this fixture's private database.
    db.raw.exec(`DROP INDEX IF EXISTS idx_gate_cards_round;
      ALTER TABLE projects DROP COLUMN gate_round;
      ALTER TABLE projects DROP COLUMN gate_artifact_sha256;
      ALTER TABLE projects DROP COLUMN waiting_since;
      ALTER TABLE feishu_gate_cards DROP COLUMN app_id;
      ALTER TABLE feishu_gate_cards DROP COLUMN gate_round;
      ALTER TABLE feishu_gate_cards DROP COLUMN artifact_sha256;
      UPDATE project_events SET payload_json='{"nodeId":"gate_kickoff"}',dedup_key='legacy-wait' WHERE kind='gate_waiting'`);
    await f.restart();
    if (!delivered) {
      assert.equal(f.sends.length, 1);
      assert.deepEqual(openCards(f), []);
      f.settings.listed = true;
      await f.restart();
    }
    await f.click('gate-1');
    await f.restart();
    assert.equal(decisions(f).length, 0);
    assert.equal(f.sends.length, 2);
    assert.deepEqual(openCards(f), ['gate-2']);
    assert.equal(f.settings.executions, 1);
    assert.equal(f.state.db.projectCode(p.id), code);
    assert.equal(f.state.db.raw.prepare('SELECT state FROM feishu_gate_cards WHERE card_token=?').get(token!)?.state, 'used');
    assert.match(JSON.stringify(f.cards.get('gate-1')), /已失效/);
    assert.deepEqual(f.state.db.raw.prepare('PRAGMA foreign_key_check').all(), []);
    await f.click('gate-2');
    assert.equal(f.state.db.getProject(p.id)?.status, 'done');
  });
}

test('two simultaneous publishers of one wait cannot create two usable messages', async t => {
  const f = await attentionFixture(t);
  const { db, runner, pack } = f.state;
  const p = f.create();
  await runner.resume(p.id);
  const results = await Promise.all([1, 2].map(() =>
    new FeishuGateCards(db, f.appId, f.root).publish(p.id, pack, oldScope, f.channel, reply)));
  assert.equal(results.filter(value => value === 'sent').length, 1);
  assert.deepEqual(openCards(f), ['gate-1']);
  assert.equal(f.sends.length, 1);
});

test('a failed waiting write rolls back the round and boot resumes from the committed publication', async t => {
  const f = await attentionFixture(t);
  const p = f.create();
  const { db, runner } = f.state;
  db.raw.exec(`CREATE TRIGGER fail_wait BEFORE INSERT ON project_events WHEN NEW.kind='gate_waiting'
    BEGIN SELECT RAISE(ABORT,'TEST_POWER_LOSS'); END`);
  await assert.rejects(runner.resume(p.id), /TEST_POWER_LOSS/);
  assert.equal(db.getProject(p.id)?.status, 'queued');
  assert.equal(db.getProject(p.id)?.gate_round, 0);
  db.raw.exec('DROP TRIGGER fail_wait');
  await f.restart();
  assert.deepEqual(openCards(f), ['gate-1']);
  assert.equal(f.settings.executions, 1);
});
