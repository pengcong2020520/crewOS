import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Client } from '@larksuiteoapi/node-sdk';
import { CrewDb } from '../apps/server/src/store/db.js';
import { FeishuDocSink } from '../apps/server/src/gateway/feishu-doc-sink.js';

test('real Docx adapter reuses one document, verifies its write and rejects remote revision drift', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'crewos-doc-'));
  const db = new CrewDb(path.join(dir, 'crewos.sqlite'));
  const project = db.createProject({ title: '测试文档', demand: '交付文档', chatId: 'test-chat', rootId: 'root', ownerId: 'owner',
    packId: 'pack', packVersion: '1.0.0', packHash: 'hash', entryNodeId: 'compose_delivery_doc', budgetLimitUsd: 1, stepLimitUsd: 1 });
  let revision = 1;
  let remoteContent = '';
  let creates = 0;
  let shares = 0;
  let inserts = 0;
  const client = { docx: { v1: { document: {
    create: async () => { creates++; return { code: 0, data: { document: { document_id: 'doc-one', revision_id: revision } } }; },
    get: async () => ({ code: 0, data: { document: { revision_id: revision } } }),
    rawContent: async () => ({ code: 0, data: { content: remoteContent } }),
    convert: async ({ data }: { data: { content: string } }) => ({ code: 0, data: {
      first_level_block_ids: Array.from({ length: 61 }, (_, index) => `block-${index}`),
      blocks: Array.from({ length: 61 }, (_, index) => ({ block_id: `block-${index}`, block_type: 2, text: { elements: [] } })),
      content: data.content,
    } }),
  }, documentBlockDescendant: { create: async ({ params, data }: { params: { client_token: string }; data: { children_id: string[]; descendants: unknown[] } }) => {
    assert.match(params.client_token, /^[0-9a-f-]{36}$/);
    assert.equal(data.children_id.length, 61);
    assert.equal(data.descendants.length, 61);
    inserts++; revision++; remoteContent = `CrewOS-Sync:${project.id}:${firstHash}`;
    return { code: 0 };
  } } } }, drive: { v1: { permissionMember: { batchCreate: async ({ data }: { data: { members: Array<{ member_id: string }> } }) => {
    assert.equal(data.members[0]?.member_id, 'test-chat'); shares++; return { code: 0 };
  } } } } } as unknown as Client;
  const sink = new FeishuDocSink(db, 'app', 'secret', 'feishu', client);
  const first = '# 交付文档\n\n真实内容';
  const firstHash = createHash('sha256').update(first).digest('hex');
  const result = await sink.sync(project, 'delivery_handbook', first, firstHash);
  assert.equal(result.url, 'https://feishu.cn/docx/doc-one');
  assert.deepEqual([creates, shares, inserts], [1, 1, 1]);
  await sink.sync(project, 'delivery_handbook', first, firstHash);
  assert.deepEqual([creates, shares, inserts], [1, 1, 1]);
  const binding = db.raw.prepare('SELECT last_synced_ver,last_doc_rev_id FROM feishu_doc_bindings WHERE project_id=?').get(project.id) as { last_synced_ver: number; last_doc_rev_id: number };
  assert.equal(binding.last_synced_ver, 1);
  assert.equal(binding.last_doc_rev_id, 2);
  await assert.rejects(sink.sync(project, 'delivery_handbook', '# 改稿', createHash('sha256').update('# 改稿').digest('hex')),
    /FEISHU_DOC_UPDATE_UNSUPPORTED/);
  assert.deepEqual([creates, shares, inserts], [1, 1, 1]);
  revision++;
  await assert.rejects(sink.sync(project, 'delivery_handbook', '# 改稿', createHash('sha256').update('# 改稿').digest('hex')),
    /FEISHU_DOC_REVISION_CONFLICT/);
  assert.deepEqual([creates, shares, inserts], [1, 1, 1]);
  db.close();
});

test('Docx adapter does not start a second SDK call after stop during document creation', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'crewos-doc-stop-'));
  const db = new CrewDb(path.join(dir, 'crewos.sqlite'));
  const project = db.createProject({ title: '取消文档', demand: '交付文档', chatId: 'test-chat', rootId: 'root', ownerId: 'owner',
    packId: 'pack', packVersion: '1.0.0', packHash: 'hash', entryNodeId: 'compose_delivery_doc', budgetLimitUsd: 1, stepLimitUsd: 1 });
  const controller = new AbortController();
  let shares = 0;
  const client = { docx: { v1: { document: {
    create: async () => {
      controller.abort(new Error('PROJECT_STOPPED'));
      return { code: 0, data: { document: { document_id: 'created-before-stop', revision_id: 1 } } };
    },
  } } }, drive: { v1: { permissionMember: {
    batchCreate: async () => { shares++; return { code: 0 }; },
  } } } } as unknown as Client;
  const sink = new FeishuDocSink(db, 'app', 'secret', 'feishu', client);
  try {
    await assert.rejects(sink.sync(project, 'delivery_handbook', '# 说明', 'hash', controller.signal), /PROJECT_STOPPED/);
    assert.equal(shares, 0);
    const binding = db.raw.prepare('SELECT feishu_doc_id FROM feishu_doc_bindings WHERE project_id=?').get(project.id) as { feishu_doc_id: string };
    assert.equal(binding.feishu_doc_id, 'created-before-stop');
  } finally { db.close(); }
});
