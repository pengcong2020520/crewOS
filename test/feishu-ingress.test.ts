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
    assert.equal(first.kind, 'project');
    assert.equal(retry.kind, 'project');
    assert.equal(second.kind, 'project');
    if (first.kind !== 'project' || retry.kind !== 'project' || second.kind !== 'project') return;
    assert.equal(first.project.id, retry.project.id);
    assert.notEqual(first.project.id, second.project.id);
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM projects').get()!.n, 2);

    const reply = { ...msg, messageId: 'r-1', rootId: 'm-1', text: '补充约束' };
    ingestBusinessMessage(db, lanes, config, { ...reply, mentionedBusinessBot: false });
    ingestBusinessMessage(db, lanes, config, { ...reply, mentionedBusinessBot: false });
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='thread_message'").get()!.n, 1);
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
