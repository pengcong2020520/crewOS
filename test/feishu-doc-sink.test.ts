import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Client } from '@larksuiteoapi/node-sdk';
import { CrewDb } from '../apps/server/src/store/db.js';
import { FeishuDocSink } from '../apps/server/src/gateway/feishu-doc-sink.js';

function sha(value: string): string { return createHash('sha256').update(value).digest('hex'); }
function block(id: string, content: string) {
  return { block_id: id, block_type: 2, text: { elements: [{ text_run: { content } }] } };
}
class FakeDocx {
  revision = 1;
  rootBlocks: ReturnType<typeof block>[] = [];
  creates = 0;
  shares = 0;
  inserts = 0;
  deletes = 0;
  private nextId = 1;
  private nextTempId = 1;
  beforeInsert?: () => void;
  afterInsert?: () => void;
  afterDelete?: () => void;
  readonly client: Client;
  constructor() {
    this.client = { docx: { v1: { document: {
      create: async () => { this.creates++; return { code: 0, data: { document: { document_id: 'doc-one', revision_id: this.revision } } }; },
      get: async () => ({ code: 0, data: { document: { revision_id: this.revision } } }),
      rawContent: async () => ({ code: 0, data: { content: this.rootBlocks.map((item) => item.text.elements[0]!.text_run.content).join('\n') } }),
      convert: async ({ data }: { data: { content: string } }) => {
        const blocks = data.content.split('\n').filter((line) => line.trim()).map((line) => block(`temp-${this.nextTempId++}`, line));
        return { code: 0, data: { blocks, first_level_block_ids: blocks.map((item) => item.block_id) } };
      },
    }, documentBlockDescendant: {
      create: async ({ params, data }: { params: { client_token: string; document_revision_id: number }; data: { index: number; children_id: string[]; descendants: ReturnType<typeof block>[] } }) => {
        assert.match(params.client_token, /^[0-9a-f-]{36}$/);
        assert.equal(params.document_revision_id, this.revision);
        assert.equal(data.children_id.length, data.descendants.length);
        this.beforeInsert?.();
        const index = data.index < 0 ? this.rootBlocks.length : data.index;
        const inserted = data.children_id.map((id) => {
          const original = data.descendants.find((item) => item.block_id === id)!;
          return block(`real-${this.nextId++}`, original.text.elements[0]!.text_run.content);
        });
        this.rootBlocks.splice(index, 0, ...inserted);
        this.inserts++;
        this.revision++;
        this.afterInsert?.();
        return { code: 0, data: { document_revision_id: this.revision } };
      },
    }, documentBlockChildren: {
      get: async ({ params }: { params: { page_size: number; page_token?: string } }) => {
        const offset = Number(params.page_token ?? '0');
        const items = this.rootBlocks.slice(offset, offset + params.page_size);
        const next = offset + items.length;
        return { code: 0, data: { items, has_more: next < this.rootBlocks.length, page_token: next < this.rootBlocks.length ? String(next) : undefined } };
      },
      batchDelete: async ({ params, data }: { params: { client_token: string; document_revision_id: number }; data: { start_index: number; end_index: number } }) => {
        assert.match(params.client_token, /^[0-9a-f-]{36}$/);
        assert.equal(params.document_revision_id, this.revision);
        assert.ok(data.end_index > data.start_index);
        this.rootBlocks.splice(data.start_index, data.end_index - data.start_index);
        this.deletes++;
        this.revision++;
        this.afterDelete?.();
        return { code: 0, data: { document_revision_id: this.revision } };
      },
    } } }, drive: { v1: { permissionMember: { batchCreate: async ({ data }: { data: { members: Array<{ member_id: string }> } }) => {
      assert.equal(data.members[0]?.member_id, 'test-chat'); this.shares++; return { code: 0 };
    } } } } } as unknown as Client;
  }
  ids() { return this.rootBlocks.map((item) => item.block_id); }
}
async function setup() {
  const dir = await mkdtemp(path.join(tmpdir(), 'crewos-doc-'));
  const db = new CrewDb(path.join(dir, 'crewos.sqlite'));
  const project = db.createProject({ title: '测试文档', demand: '交付文档', chatId: 'test-chat', rootId: 'root', ownerId: 'owner',
    packId: 'pack', packVersion: '1.0.0', packHash: 'hash', entryNodeId: 'compose_delivery_doc', budgetLimitUsd: 1, stepLimitUsd: 1 });
  const fake = new FakeDocx();
  const sink = new FeishuDocSink(db, 'app', 'secret', 'feishu', fake.client);
  const sync = (markdown: string) => sink.sync(project, 'delivery_handbook', markdown, sha(markdown));
  const state = () => {
    const row = db.raw.prepare('SELECT section_map_json,last_synced_ver,last_doc_rev_id FROM feishu_doc_bindings WHERE project_id=?').get(project.id) as {
      section_map_json: string; last_synced_ver: number; last_doc_rev_id: number;
    };
    return { ...row, map: JSON.parse(row.section_map_json) as { sections: Array<{ anchorKey: string; sha256: string; blockIds: string[] }>; pending?: unknown; lastHash?: string } };
  };
  return { db, project, fake, sink, sync, state };
}
const first = '# 第一节\n\n说明一\n\n# 第二节\n\n说明二\n\n# 第三节\n\n说明三';
const changed = '# 第一节\n\n说明一\n\n# 第二节\n\n说明二已改\n\n# 第三节\n\n说明三';

test('one document, one changed section, unchanged block ids and hashes, idempotent retry', async () => {
  const { db, fake, sync, state } = await setup();
  const initial = await sync(first);
  assert.equal(initial.url, 'https://feishu.cn/docx/doc-one');
  assert.deepEqual([fake.creates, fake.shares, fake.inserts, fake.deletes], [1, 1, 1, 0]);
  const before = state();
  assert.equal(before.map.sections.length, 3);
  await sync(first);
  assert.deepEqual([fake.creates, fake.shares, fake.inserts, fake.deletes], [1, 1, 1, 0]);
  await sync(changed);
  const after = state();
  assert.equal(after.last_synced_ver, 2);
  assert.deepEqual(after.map.sections[0], before.map.sections[0]);
  assert.deepEqual(after.map.sections[2], before.map.sections[2]);
  assert.notDeepEqual(after.map.sections[1]!.blockIds, before.map.sections[1]!.blockIds);
  assert.equal(fake.rootBlocks.filter((item) => item.text.elements[0]!.text_run.content.includes('说明二已改')).length, 1);
  assert.equal(fake.rootBlocks.some((item) => item.text.elements[0]!.text_run.content === '说明二'), false);
  await sync(changed);
  assert.deepEqual([fake.creates, fake.shares, fake.inserts, fake.deletes], [1, 1, 2, 1]);
  assert.deepEqual(fake.ids(), after.map.sections.flatMap((section) => section.blockIds));
  db.close();
});

test('inserted new section and removed old section stay in the one document', async () => {
  const { db, fake, sync, state } = await setup();
  await sync(first);
  const next = '# 第一节\n\n说明一\n\n# 新章节\n\n新增内容\n\n# 第三节\n\n说明三';
  const old = state().map.sections;
  await sync(next);
  const current = state().map.sections;
  assert.equal(current.length, 3);
  assert.deepEqual(current[0], old[0]);
  assert.deepEqual(current[2], old[2]);
  assert.equal(fake.creates, 1);
  assert.equal(fake.deletes, 1);
  db.close();
});

test('crash after remote insert recovers by marker and revision without duplicate blocks', async () => {
  const { db, fake, sync, state } = await setup();
  await sync(first);
  fake.afterInsert = () => { fake.afterInsert = undefined; throw new Error('connection dropped after write'); };
  await assert.rejects(sync(changed), /FEISHU_DOC_INSERT_UNKNOWN/);
  assert.equal(fake.inserts, 2);
  assert.equal(state().map.pending !== undefined, true);
  await sync(changed);
  assert.equal(fake.inserts, 2);
  assert.equal(fake.deletes, 1);
  assert.equal(state().map.pending, undefined);
  db.close();
});

test('pending initial write and pending section write can retry before remote mutation', async () => {
  const { db, fake, sync, state } = await setup();
  fake.beforeInsert = () => { fake.beforeInsert = undefined; throw new Error('connection lost before write'); };
  await assert.rejects(sync(first), /FEISHU_DOC_INSERT_UNKNOWN/);
  assert.equal(fake.inserts, 0);
  assert.equal(state().map.pending !== undefined, true);
  await sync(first);
  assert.equal(fake.inserts, 1);
  fake.beforeInsert = () => { fake.beforeInsert = undefined; throw new Error('connection lost before write'); };
  await assert.rejects(sync(changed), /FEISHU_DOC_INSERT_UNKNOWN/);
  await assert.rejects(sync('# unrelated\n\ncontent'), /FEISHU_DOC_PENDING_DIFFERENT_TARGET/);
  await sync(changed);
  assert.equal(fake.inserts, 2);
  assert.equal(fake.deletes, 1);
  db.close();
});

test('crash after remote delete recovers without a second delete', async () => {
  const { db, fake, sync, state } = await setup();
  await sync(first);
  fake.afterDelete = () => { fake.afterDelete = undefined; throw new Error('connection dropped after delete'); };
  await assert.rejects(sync(changed), /FEISHU_DOC_DELETE_UNKNOWN/);
  assert.equal(fake.deletes, 1);
  assert.equal(state().map.pending !== undefined, true);
  await sync(changed);
  assert.equal(fake.deletes, 1);
  assert.equal(state().map.pending, undefined);
  db.close();
});

test('human edit after a crash blocks pending recovery before deleting old blocks', async () => {
  const { db, fake, sync, state } = await setup();
  await sync(first);
  fake.afterInsert = () => { fake.afterInsert = undefined; throw new Error('connection dropped after write'); };
  await assert.rejects(sync(changed), /FEISHU_DOC_INSERT_UNKNOWN/);
  const before = fake.ids();
  fake.revision++;
  await assert.rejects(sync(changed), /FEISHU_DOC_REVISION_CONFLICT/);
  assert.deepEqual(fake.ids(), before);
  assert.equal(fake.deletes, 0);
  assert.notEqual(state().map.pending, undefined);
  db.close();
});

test('remote edit, unexpected block and changed pending target fail closed', async () => {
  const { db, fake, sync } = await setup();
  await sync(first);
  const before = fake.ids();
  fake.revision++;
  await assert.rejects(sync(changed), /FEISHU_DOC_REVISION_CONFLICT/);
  assert.deepEqual(fake.ids(), before);
  fake.revision--;
  fake.rootBlocks.splice(1, 0, block('human-block', '人工补充'));
  await assert.rejects(sync(changed), /FEISHU_DOC_SECTION_MAP_CONFLICT/);
  assert.equal(fake.deletes, 0);
  db.close();
});

test('legacy binding refuses destructive migration without trustworthy section ids', async () => {
  const { db, fake, project, sync } = await setup();
  const contentHash = sha(first);
  fake.rootBlocks.push(block('legacy', `CrewOS-Sync:${project.id}:${contentHash}`));
  db.raw.prepare(`INSERT INTO feishu_doc_bindings (project_id,artifact_id,feishu_doc_id,last_doc_rev_id,last_synced_ver,section_map_json)
    VALUES (?,?,?,?,?,?)`).run(project.id, 'delivery_handbook', 'doc-one', 1, 1, JSON.stringify({ shared: true, lastHash: contentHash }));
  await sync(first);
  await assert.rejects(sync(changed), /FEISHU_DOC_LEGACY_MAP_REQUIRED/);
  assert.equal(fake.inserts, 0);
  assert.equal(fake.deletes, 0);
  db.close();
});

test('unwritten legacy binding upgrades to a section map without creating another document', async () => {
  const { db, fake, project, sync, state } = await setup();
  db.raw.prepare(`INSERT INTO feishu_doc_bindings (project_id,artifact_id,feishu_doc_id,last_doc_rev_id,last_synced_ver,section_map_json)
    VALUES (?,?,?,?,?,?)`).run(project.id, 'delivery_handbook', 'doc-one', 1, 0, JSON.stringify({ shared: true }));
  await sync(first);
  assert.equal(fake.creates, 0);
  assert.equal(state().map.sections.length, 3);
  db.close();
});

test('fenced Markdown heading does not split section anchor', async () => {
  const { db, sync, state } = await setup();
  const markdown = '# 第一节\n\n```md\n# 代码中的标题\n```\n\n# 第二节\n\n内容';
  await sync(markdown);
  assert.equal(state().map.sections.length, 2);
  db.close();
});

test('initial sync tolerates a default empty text block from a newly created document', async () => {
  const { db, fake, sync, state } = await setup();
  fake.rootBlocks.push(block('default-empty', ''));
  await sync(first);
  assert.equal(state().map.sections[0]?.blockIds[0], 'default-empty');
  assert.equal(fake.creates, 1);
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
