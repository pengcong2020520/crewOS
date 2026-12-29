import test from 'node:test';
import assert from 'node:assert/strict';
import { publicFailureSummary } from '../apps/server/src/gateway/public-error.js';
import { attentionFixture } from './helpers/attention.js';
import { handleSlash } from '../apps/server/src/gateway/slash.js';

test('a blocked publication explains how to resume without exposing diagnostic text', () => {
  const message = publicFailureSummary('DOC_DELIVERY_CONFLICT: private detail');
  assert.match(message, /文档.*冲突/);
  assert.match(message, /两版|本地.*飞书/);
  assert.match(message, /负责人/);
  assert.doesNotMatch(message, /DOC_|private|自动重试/);
  const exhausted = publicFailureSummary(new Error('DOC_DELIVERY_RETRY_EXHAUSTED'));
  assert.match(exhausted, /暂停/);
  assert.doesNotMatch(exhausted, /DOC_|自动重试/);
});

test('after restart only the owner gets conflict recovery instructions from status', async t => {
  const f = await attentionFixture(t);
  await f.connect();
  const project = f.create('publication');
  f.state.db.raw.prepare("UPDATE projects SET status='failed',error_message='DOC_DELIVERY_CONFLICT' WHERE id=?").run(project.id);
  await f.restart();
  const status = (actorId: string) => handleSlash(f.state.db, f.state.lanes, { actorId, chatId: 'chat', text: '/status' }).text!;
  assert.match(status('owner'), /文档.*冲突.*两版.*核对.*重试/);
  assert.doesNotMatch(status('owner'), /DOC_|执行失败.*原话题核对后用/);
  assert.doesNotMatch(status('peer'), /DOC_|核对|重试|retry/);
});
