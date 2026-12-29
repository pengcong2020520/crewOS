import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleSlash } from '../apps/server/src/gateway/slash.js';
import { attentionFixture, deferred, getConsole as get } from './helpers/attention.js';

test('two owners and ten active projects: group, topic, explicit reference, permissions and ordering', async t => {
  const f = await attentionFixture(t);
  await f.connect();
  const { db, runner } = f.state;
  const scope = f.create('album');
  await runner.resume(scope.id);
  const peer = f.create('book', 'peer');
  await runner.resume(peer.id);
  f.settings.cost = .5;
  const paused = f.create('poster');
  await runner.resume(paused.id);
  const foreign = f.create('private', 'owner', 'other-chat');
  for (let i = 0; i < 7; i++) f.create('queue-' + i, i % 2 ? 'peer' : 'owner');
  db.raw.prepare("UPDATE projects SET created_at='2025-01-01',updated_at='2025-01-01' WHERE id IN (?,?,?)")
    .run(scope.id, peer.id, paused.id);
  const query = async (id: string, text: string, root?: string, actor = 'owner') => {
    const before = f.messages.length;
    await f.send(id, text, root, actor);
    assert.equal(f.messages.length, before + 1);
    const sent = f.messages.at(-1)!;
    assert.deepEqual(sent.options, { replyTo: root ?? id, replyInThread: Boolean(root) });
    return sent.text;
  };
  const group = await query('overview', '/status');
  assert.match(group, /10 个活动项目/);
  assert.match(group, /合成项目album.*(待你确认|等你确认|你负责)/);
  assert.match(group, /合成项目poster.*预算暂停/);
  assert.match(group, /合成项目book.*负责人确认/);
  assert.doesNotMatch(group, /合成项目book.*等你确认|合成项目private|执行中/);
  assert.ok(group.indexOf('album') < group.indexOf('book') && group.indexOf('poster') < group.indexOf('book'));
  assert.equal((group.match(/排队/g) ?? []).length, 7);
  assert.match(group, /等待.*(分钟|小时|天)/);
  const other = await query('other', '/status', undefined, 'peer');
  assert.match(other, /合成项目book.*(待你确认|等你确认|你负责)/);
  assert.ok(other.indexOf('book') < other.indexOf('album'));
  for (const [index, command] of ['/status', '/status ' + db.projectCode(scope.id), '/status ' + scope.id].entries()) {
    const result = await query('thread-' + index, command, 'album');
    assert.match(result, /合成项目album/);
    assert.doesNotMatch(result, /合成项目book|合成项目poster|queue-|private/);
  }
  assert.match(await query('cross', '/status ' + db.projectCode(peer.id), 'album'), /本话题/);
  assert.match(await query('foreign', '/status ' + db.projectCode(foreign.id)), /未找到|本群没有/);
  assert.match(await query('bad-ref', '/status P-00000000'), /未找到|本群没有/);
  const specified = await query('named', '/status ' + db.projectCode(paused.id));
  assert.match(specified, /合成项目poster.*预算暂停/);
  assert.doesNotMatch(specified, /queue-|album|book/);
  const viewed = await query('view', '/status ' + peer.id);
  assert.doesNotMatch(viewed, /等你确认|待你确认|你负责|\/approve/);
  assert.equal(f.settings.executions, 3);
  assert.equal(db.getProject(scope.id)?.status, 'waiting_gate');
});

test('summary lookups address the original topic and a non-owner never receives a personal approval instruction', async t => {
  const f = await attentionFixture(t);
  await f.connect();
  await f.send('root', '/new 制作画册');
  await f.connection.drain();
  assert.match(JSON.stringify(f.summaries.get('summary-root')), /负责人/);
  assert.doesNotMatch(JSON.stringify(f.summaries.get('summary-root')), /\*\*等你确认\*\*/);
  assert.match(JSON.stringify(f.summaries.get('summary-root')), /\*\*等待负责人确认\*\*/);
  const before = f.messages.length;
  await f.click('summary-root', 'peer', 'status');
  await f.click('summary-root', 'peer', 'budget');
  assert.equal(f.messages.length, before + 2);
  for (const result of f.messages.slice(before)) {
    assert.deepEqual(result.options, { replyTo: 'root', replyInThread: true });
    assert.doesNotMatch(result.text, /等你确认|待你确认|\/approve/);
  }
  assert.match(f.messages[before]!.text, /负责人确认/);
  assert.equal(f.settings.executions, 1);
});

test('an occupied role lane marks only its executing project, never the waiter or another queued item', async t => {
  const f = await attentionFixture(t);
  const { lanes, runner, db } = f.state;
  const hold = deferred(), entered = deferred();
  const fillers = Array.from({ length: lanes.snapshot().standard.capacity - 1 },
    () => lanes.runInLane('standard', () => hold.promise));
  f.settings.beforeOutput = async () => { entered.resolve(); await hold.promise; };
  const running = f.create('working'), blocked = f.create('blocked');
  f.create('untouched');
  const first = runner.resume(running.id);
  await entered.promise;
  const second = runner.resume(blocked.id);
  try {
    await new Promise<void>(resolve => {
      if (lanes.snapshot().standard.waiting) return resolve();
      const off = lanes.subscribe(() => { if (lanes.snapshot().standard.waiting) { off(); resolve(); } });
    });
    const text = handleSlash(db, lanes, { text: '/status', chatId: 'chat', actorId: 'owner' }).text!;
    assert.match(text, /working.*执行中/);
    assert.match(text, /blocked.*排队/);
    assert.match(text, /untouched.*排队/);
    const api = await get(f, '/api/snapshot', 'owner');
    assert.equal(api.body.projects.find((row: { id: string }) => row.id === running.id).status, 'running');
    assert.equal(api.body.projects.find((row: { id: string }) => row.id === blocked.id).status, 'queued');
  } finally { hold.resolve(); await Promise.all([...fillers, first, second]); }
  assert.equal(lanes.snapshot().standard.active, 0);
});

test('paired console includes old decisions before the recent limit, does not leak identities, and scopes detail', async t => {
  const f = await attentionFixture(t);
  const { db } = f.state;
  const first = f.create('first', 'private-alice');
  const other = f.create('second', 'private-bob');
  const foreign = f.create('outside', 'private-alice', 'other-chat');
  for (const project of [first, other]) {
    db.setProjectState(project.id, 'gate_kickoff', 'waiting_gate');
    db.raw.prepare("UPDATE projects SET updated_at='2025-01-01' WHERE id=?").run(project.id);
  }
  for (let i = 0; i < 206; i++) db.setProjectState(f.create('history-' + i).id, 'done', i % 2 ? 'done' : 'stopped');
  for (const [actor, own, peer] of [['private-alice', first, other], ['private-bob', other, first]] as const) {
    const api = await get(f, '/api/snapshot', actor);
    assert.equal(api.status, 200);
    assert.equal(api.body.projects[0].id, own.id);
    assert.equal(api.body.projects[0].owner, true);
    assert.equal(api.body.projects.find((row: { id: string }) => row.id === peer.id).owner, false);
    assert.doesNotMatch(api.content, /private-alice|private-bob|outside|other-chat/);
    const detail = await get(f, '/api/projects/' + peer.id, actor);
    assert.equal(detail.body.project.owner, false);
    assert.equal(detail.body.controls.owner, false);
    assert.equal((await get(f, '/api/projects/' + foreign.id, actor)).status, 404);
  }
  const readOnly = await get(f, '/api/snapshot');
  assert.ok(readOnly.body.projects.every((row: { owner: boolean }) => row.owner === false));
  assert.equal((await get(f, '/api/snapshot', 'private-alice', false)).status, 401);
});

test('all personal waits remain reachable beyond one reply and two hundred active projects', async t => {
  const f = await attentionFixture(t);
  const { db, lanes } = f.state;
  const codes = Array.from({ length: 205 }, (_, i) => {
    const p = f.create('pending-' + i);
    db.setProjectState(p.id, 'gate_kickoff', 'waiting_gate');
    return db.projectCode(p.id);
  });
  const seen = new Set<string>();
  for (let page = 1; page <= 30; page++) {
    const text = handleSlash(db, lanes, { text: page === 1 ? '/status' : '/status ' + page,
      actorId: 'owner', chatId: 'chat' }).text!;
    for (const code of text.match(/P-\d+/g) ?? []) seen.add(code);
    if (seen.size === codes.length) break;
    assert.ok(text.includes('/status ' + (page + 1)), 'include a usable continuation');
  }
  assert.deepEqual(seen, new Set(codes));
  const api = await get(f, '/api/snapshot', 'owner');
  assert.equal(api.body.projects.filter((row: { owner: boolean }) => row.owner).length, codes.length);
});

test('legacy pauses keep the original wait time through later input and a second restart', async t => {
  const f = await attentionFixture(t);
  const p = f.create();
  const { db } = f.state;
  db.setProjectState(p.id, 'clarify_scope', 'budget_paused');
  db.emitEvent(p.id, 'budget_paused', { nodeId: 'clarify_scope', spentUsd: 0 });
  const since = '2026-01-01T00:00:00.000Z';
  db.raw.prepare("UPDATE project_events SET created_at=? WHERE project_id=? AND kind='budget_paused'").run(since, p.id);
  db.raw.exec('ALTER TABLE projects DROP COLUMN waiting_since');
  await f.restart();
  await f.send('note', '仅供讨论', 'root', 'peer');
  await f.restart();
  assert.equal(f.state.db.getProject(p.id)?.waiting_since, since);
  assert.equal(f.settings.executions, 0);
});
