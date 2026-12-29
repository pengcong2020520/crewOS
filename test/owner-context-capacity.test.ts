import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attentionFixture } from './helpers/attention.js';

test('owner corrections acknowledged before restart stay available and overflow is explicitly declined once', async t => {
  const f = await attentionFixture(t);
  await f.connect();
  const project = f.create();
  for (let n = 0; n < 6; n++) {
    await f.send('change-' + n, '纠偏：封面要求' + n, 'root');
    await f.send('note-' + n, '补充：正文要求' + n, 'root');
  }
  for (let n = 0; n < 18; n++) await f.send('chat-' + n, '普通讨论' + n, 'root', 'peer');
  assert.equal(f.messages.filter(m => /已记/.test(m.text)).length, 12);
  const long = '纠偏：请保留页眉' + '字'.repeat(2100);
  for (let i = 0; i < 2; i++) await f.send('long', long, 'root');
  assert.equal(f.messages.filter(m => /未收录/.test(m.text)).length, 1);
  for (let i = 0; i < 9; i++) await f.send('full-' + i, '补充：长文' + i + '字'.repeat(1950), 'root');
  assert.match(f.messages.at(-1)!.text, /未收录/);
  assert.equal(f.state.db.getProject(project.id)?.status, 'queued');
  assert.equal(f.settings.executions, 0);
  await f.restart();
  await f.connection.drain();
  const context = f.state.db.projectConversation(project.id).map(x => x.content).join('\n');
  for (let n = 0; n < 6; n++) {
    assert.ok(context.includes('封面要求' + n));
    assert.ok(context.includes('正文要求' + n));
  }
  assert.match(context, /长文0/);
  assert.doesNotMatch(context, /请保留页眉|长文8/);
  assert.equal(f.state.db.getProject(project.id)?.status, 'waiting_gate');
  assert.equal(f.sends.length, 1);
});
