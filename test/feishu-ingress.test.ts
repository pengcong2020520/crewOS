import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CrewDb } from '../apps/server/src/store/db.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';
import { ingestBusinessMessage, type InboundGroupMessage } from '../apps/server/src/gateway/feishu-ingress.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';

test('group roots are independent projects; retries, replies and commands stay on their own thread', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-feishu-'));
  const db = new CrewDb(path.join(root, 'db.sqlite'));
  try {
    const pack = await loadCrewPack(path.join(process.cwd(), 'crews/harness-crew'));
    const config = { allowedGroupChats: new Set(['chat-a']), pack, packHash: await hashPack(pack.dir) };
    const lanes = new Lanes();
    const msg: InboundGroupMessage = {
      domain: 'feishu', chatId: 'chat-a', chatType: 'group', messageId: 'm-1',
      senderUnionId: 'owner-1', mentionedBusinessBot: true, text: '制作一个范围说明',
    };
    const first = ingestBusinessMessage(db, lanes, config, msg);
    const retry = ingestBusinessMessage(db, lanes, config, msg);
    const second = ingestBusinessMessage(db, lanes, config, { ...msg, messageId: 'm-2', senderUnionId: 'owner-2', text: '制作另一个方案' });
    const sameOwner = ingestBusinessMessage(db, lanes, config, { ...msg, messageId: 'm-3', text: '同一负责人的第三项需求' });
    assert.equal(first.kind, 'project');
    assert.equal(retry.kind, 'project');
    assert.equal(second.kind, 'project');
    if (first.kind !== 'project' || retry.kind !== 'project' || second.kind !== 'project' || sameOwner.kind !== 'project') return;
    assert.equal(first.project.id, retry.project.id);
    assert.notEqual(first.project.id, second.project.id);
    assert.notEqual(first.project.id, sameOwner.project.id);
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM projects').get()!.n, 3);

    const reply = { ...msg, messageId: 'r-1', rootId: 'm-1', text: '补充约束' };
    ingestBusinessMessage(db, lanes, config, { ...reply, mentionedBusinessBot: false });
    ingestBusinessMessage(db, lanes, config, { ...reply, mentionedBusinessBot: false });
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='thread_message'").get()!.n, 1);
    const directReply = ingestBusinessMessage(db, lanes, config, { ...msg, messageId: 'r-2', rootId: undefined, replyToMessageId: 'm-3', mentionedBusinessBot: false, text: '第三项补充' });
    assert.equal(directReply.kind, 'project');
    if (directReply.kind === 'project') assert.equal(directReply.project.id, sameOwner.project.id);
    assert.deepEqual(ingestBusinessMessage(db, lanes, config, { ...reply, rootId: 'unknown' }), { kind: 'ignored', reason: 'UNKNOWN_THREAD' });

    const status = ingestBusinessMessage(db, lanes, config, { ...msg, messageId: 's-1', rootId: 'm-1', text: '/status' });
    assert.equal(status.kind, 'slash');
    const denied = ingestBusinessMessage(db, lanes, config, { ...msg, messageId: 's-2', rootId: 'm-1', senderUnionId: 'other', text: '/stop' });
    assert.equal(denied.kind, 'slash');
    assert.equal(db.getProject(first.project.id)?.status, 'queued');
    ingestBusinessMessage(db, lanes, config, { ...msg, messageId: 's-3', rootId: 'm-1', text: '/stop' });
    assert.equal(db.getProject(first.project.id)?.status, 'stopped');
    assert.equal(db.getProject(second.project.id)?.status, 'queued');
  } finally { db.close(); }
});

test('ingress fails closed on untrusted chats, private messages, absent mention and identity', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-feishu-'));
  const db = new CrewDb(path.join(root, 'db.sqlite'));
  try {
    const pack = await loadCrewPack(path.join(process.cwd(), 'crews/harness-crew'));
    const config = { allowedGroupChats: new Set(['chat-a']), pack, packHash: await hashPack(pack.dir) };
    const lanes = new Lanes();
    const msg: InboundGroupMessage = { domain: 'feishu', chatId: 'chat-a', chatType: 'group', messageId: 'm', senderUnionId: 'u', mentionedBusinessBot: true, text: '需求' };
    assert.equal(ingestBusinessMessage(db, lanes, config, { ...msg, chatId: 'chat-b' }).kind, 'ignored');
    assert.equal(ingestBusinessMessage(db, lanes, config, { ...msg, chatType: 'p2p' }).kind, 'ignored');
    assert.equal(ingestBusinessMessage(db, lanes, config, { ...msg, mentionedBusinessBot: false }).kind, 'ignored');
    assert.equal(ingestBusinessMessage(db, lanes, config, { ...msg, senderUnionId: '' }).kind, 'ignored');
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM projects').get()!.n, 0);
  } finally { db.close(); }
});

test('main group requires explicit project creation and only thread replies append to a project', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-group-chat-'));
  const db = new CrewDb(path.join(root, 'db.sqlite'));
  try {
    const pack = await loadCrewPack(path.join(process.cwd(), 'crews/fullstack-product-crew'));
    const config = { allowedGroupChats: new Set(['chat-a']), pack, packHash: await hashPack(pack.dir) };
    const lanes = new Lanes();
    const base: InboundGroupMessage = { domain: 'feishu', chatId: 'chat-a', chatType: 'group', messageId: 'm1', senderUnionId: 'owner', mentionedBusinessBot: true, text: '设计一个产品' };
    const first = ingestBusinessMessage(db, lanes, config, base);
    assert.equal(first.kind, 'project');
    if (first.kind !== 'project') return;
    const second = ingestBusinessMessage(db, lanes, config, { ...base, messageId: 'm2', text: '设计另一个产品' });
    assert.equal(second.kind, 'project');
    if (second.kind !== 'project') return;
    assert.notEqual(second.project.id, first.project.id);
    const plain = ingestBusinessMessage(db, lanes, config, { ...base, messageId: 'm2-plain', mentionedBusinessBot: false, text: '无归属主屏闲聊' });
    assert.deepEqual(plain, { kind: 'ignored', reason: 'BOT_NOT_MENTIONED' });
    assert.equal(ingestBusinessMessage(db, lanes, config, { ...base, messageId: 'm2-other', senderUnionId: 'other', mentionedBusinessBot: false, text: '旁观者留言' }).kind, 'ignored');
    const followup = ingestBusinessMessage(db, lanes, config, { ...base, messageId: 'r1', rootId: 'm1', mentionedBusinessBot: false, text: '补充：移动端优先' });
    assert.equal(followup.kind, 'project');
    if (followup.kind === 'project') assert.equal(followup.project.id, first.project.id);
    const otherFollowup = ingestBusinessMessage(db, lanes, config, { ...base, messageId: 'r2', rootId: 'm2', mentionedBusinessBot: false, text: '第二项目的约束' });
    assert.equal(otherFollowup.kind, 'project');
    if (otherFollowup.kind === 'project') assert.equal(otherFollowup.project.id, second.project.id);
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='thread_message'").get(first.project.id)!.n, 1);
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='thread_message'").get(second.project.id)!.n, 1);
    const crossed = ingestBusinessMessage(db, lanes, config, { ...base, messageId: 'cross', rootId: 'm1', text: `/budget ${second.project.id}` });
    assert.equal(crossed.kind, 'slash');
    if (crossed.kind === 'slash') assert.match(crossed.text, /本话题只处理所属项目/);
    const crossedShort = ingestBusinessMessage(db, lanes, config, { ...base, messageId: 'cross-short', rootId: 'm1',
      text: `/budget ${db.projectCode(second.project.id)}` });
    assert.equal(crossedShort.kind, 'slash');
    if (crossedShort.kind === 'slash') assert.match(crossedShort.text, /本话题只处理所属项目/);
    const switched = ingestBusinessMessage(db, lanes, config, { ...base, messageId: 'm3', rootId: 'm1', text: '/role spec-architect' });
    assert.equal(switched.kind, 'slash');
    assert.equal(db.selectedRole(first.project.id, 'coordinator'), 'spec-architect');
    const budget = ingestBusinessMessage(db, lanes, config, { ...base, messageId: 'm4', text: `/budget ${first.project.id}` });
    assert.equal(budget.kind, 'slash');
    if (budget.kind === 'slash') assert.match(budget.text, /模型估算费用/);
    const newProject = ingestBusinessMessage(db, lanes, config, { ...base, messageId: 'm5', mentionedBusinessBot: false, text: '/new 另一项需求' });
    assert.equal(newProject.kind, 'project');
    if (newProject.kind === 'project') assert.notEqual(newProject.project.id, first.project.id);
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM projects').get()!.n, 3);
    assert.equal(ingestBusinessMessage(db, lanes, config, { ...base, messageId: 'm6', mentionedBusinessBot: false, text: '不明确归属的补充' }).kind, 'ignored');
    const nestedNew = ingestBusinessMessage(db, lanes, config, { ...base, messageId: 'r3', rootId: 'm1', text: '/new 不可在旧话题立项' });
    assert.equal(nestedNew.kind, 'slash');
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM projects').get()!.n, 3);
  } finally { db.close(); }
});

test('failed-project feedback requires its thread while a new mentioned root starts a new project', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-failed-followup-'));
  const db = new CrewDb(path.join(root, 'db.sqlite'));
  try {
    const pack = await loadCrewPack(path.join(process.cwd(), 'crews/harness-crew'));
    const config = { allowedGroupChats: new Set(['chat-a']), pack, packHash: await hashPack(pack.dir) };
    const lanes = new Lanes();
    const base: InboundGroupMessage = { domain: 'feishu', chatId: 'chat-a', chatType: 'group', messageId: 'root', senderUnionId: 'owner', mentionedBusinessBot: true, text: '测试需求' };
    const created = ingestBusinessMessage(db, lanes, config, base);
    assert.equal(created.kind, 'project');
    if (created.kind !== 'project') return;
    db.setProjectState(created.project.id, 'implement_app', 'failed', 'SANDBOX_TEST_FAILED');
    const feedback = ingestBusinessMessage(db, lanes, config, { ...base, messageId: 'feedback', rootId: 'root', mentionedBusinessBot: false, text: '请修正失败的测试断言' });
    assert.equal(feedback.kind, 'project');
    if (feedback.kind === 'project') assert.equal(feedback.project.id, created.project.id);
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='thread_message'").get(created.project.id)!.n, 1);
    assert.equal(ingestBusinessMessage(db, lanes, config, { ...base, messageId: 'unbound', mentionedBusinessBot: false, text: '主屏补充不归属' }).kind, 'ignored');
    const newDemand = ingestBusinessMessage(db, lanes, config, { ...base, messageId: 'new-root', text: '另一个需求' });
    assert.equal(newDemand.kind, 'project');
    if (newDemand.kind === 'project') assert.notEqual(newDemand.project.id, created.project.id);
  } finally { db.close(); }
});
