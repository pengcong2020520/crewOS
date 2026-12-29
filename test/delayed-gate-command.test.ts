import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attentionFixture, newScope } from './helpers/attention.js';

test('unseen delayed text commands and missing creation times cannot decide a newer round', async t => {
  const f = await attentionFixture(t);
  await f.connect();
  await f.send('root', '/new 制作画册');
  await f.connection.drain();
  const p = f.state.db.getProjectByThread('chat', 'root')!;
  const sent = Date.now();
  f.settings.scope = newScope;
  await f.send('return', '/reject', 'root');
  await f.connection.drain();
  await f.restart();
  const { db } = f.state;
  const current = db.getProject(p.id)!;
  assert.equal(current.gate_round, 2);
  assert.ok(Date.parse(current.waiting_since!) > sent);
  for (const [id, cmd, when] of [['late', '/approve Q1=A', sent], ['rework', '/reject', sent],
    ['invalid', '/approve Q1=A', 0]] as const) {
    await f.send(id, cmd, 'root', 'owner', 'chat', when);
    await f.connection.drain();
    assert.equal(db.getProject(p.id)?.status, 'waiting_gate');
    assert.equal(db.getProject(p.id)?.gate_round, 2);
    assert.match(f.messages.at(-1)!.text, /本轮.*未执行/);
  }
  await f.send('valid', '/approve Q1=A', 'root');
  await f.connection.drain();
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='gate_decision'").get()!.n, 2);
});
