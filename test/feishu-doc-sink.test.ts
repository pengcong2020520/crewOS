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
interface FakeBlock { block_id: string; block_type: number; text: { elements: Array<{ text_run: { content: string } }> }; heading1?: { elements: Array<{ text_run: { content: string } }> }; image?: { token?: string } }
function block(id: string, content: string, parseHeading = true): FakeBlock {
  const heading = parseHeading ? /^# ([^#].*)$/.exec(content) : null;
  const text = { elements: [{ text_run: { content: heading?.[1] ?? content } }] };
  return { block_id: id, block_type: heading ? 3 : 2, text, ...(heading ? { heading1: text } : {}) };
}
class FakeDocx {
  revision = 1;
  gets = 0;
  rootBlocks: FakeBlock[] = [];
  creates = 0;
  titles: string[] = [];
  shares = 0;
  inserts = 0;
  deletes = 0;
  imageCreates = 0;
  imagePatches = 0;
  uploads = 0;
  private nextId = 1;
  private nextTempId = 1;
  private imageCreateResults = new Map<string, { code: number; data: { document_revision_id: number; children: FakeBlock[] } }>();
  beforeInsert?: () => void;
  afterInsert?: () => void;
  afterDelete?: () => void;
  afterImageCreate?: () => void;
  afterImagePatch?: () => void;
  afterUpload?: () => void;
  readonly client: Client;
  constructor() {
    this.client = { docx: { v1: { document: {
      create: async ({ data }: { data: { title: string } }) => { this.creates++; this.titles.push(data.title);
        return { code: 0, data: { document: { document_id: 'doc-one', revision_id: this.revision } } }; },
      get: async () => { this.gets++; return { code: 0, data: { document: { revision_id: this.revision } } }; },
      rawContent: async () => ({ code: 0, data: { content: this.rootBlocks.map((item) => item.text.elements[0]!.text_run.content).join('\n') } }),
      convert: async ({ data }: { data: { content: string } }) => {
        let fence: string | undefined;
        const blocks = data.content.split('\n').filter((line) => line.trim()).map((line) => {
          const opener = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
          const parseHeading = !fence && !opener;
          if (opener) {
            if (!fence) fence = opener[0];
            else if (opener[0] === fence && line.slice(line.indexOf(opener) + opener.length).trim() === '') fence = undefined;
          }
          return block(`temp-${this.nextTempId++}`, line, parseHeading);
        });
        return { code: 0, data: { blocks, first_level_block_ids: blocks.map((item) => item.block_id) } };
      },
    }, documentBlockDescendant: {
      create: async ({ params, data }: { params: { client_token: string; document_revision_id: number }; data: { index: number; children_id: string[]; descendants: FakeBlock[] } }) => {
        assert.match(params.client_token, /^[0-9a-f-]{36}$/);
        assert.equal(params.document_revision_id, this.revision);
        assert.equal(data.children_id.length, data.descendants.length);
        this.beforeInsert?.();
        const index = data.index < 0 ? this.rootBlocks.length : data.index;
        const inserted = data.children_id.map((id) => {
          const original = data.descendants.find((item) => item.block_id === id)!;
          return { ...structuredClone(original), block_id: `real-${this.nextId++}` };
        });
        this.rootBlocks.splice(index, 0, ...inserted);
        this.inserts++;
        this.revision++;
        this.afterInsert?.();
        return { code: 0, data: { document_revision_id: this.revision } };
      },
    }, documentBlock: {
      patch: async ({ path: target, params, data }: { path: { block_id: string }; params: { client_token: string; document_revision_id: number }; data: { replace_image: { token: string } } }) => {
        assert.equal(params.document_revision_id, this.revision);
        assert.match(params.client_token, /^[0-9a-f-]{36}$/);
        const image = this.rootBlocks.find((item) => item.block_id === target.block_id);
        assert.equal(image?.block_type, 27);
        image!.image = { token: data.replace_image.token };
        this.imagePatches++;
        this.revision++;
        this.afterImagePatch?.();
        return { code: 0, data: { document_revision_id: this.revision } };
      },
    }, documentBlockChildren: {
      create: async ({ params, data }: { params: { client_token: string; document_revision_id: number }; data: { index: number; children: Array<{ block_type: number; image: object }> } }) => {
        const prior = this.imageCreateResults.get(params.client_token);
        if (prior) return prior;
        assert.equal(params.document_revision_id, this.revision);
        assert.match(params.client_token, /^[0-9a-f-]{36}$/);
        assert.equal(data.children.length, 1);
        assert.equal(data.children[0]?.block_type, 27);
        const image: FakeBlock = { block_id: `image-${this.nextId++}`, block_type: 27, text: { elements: [{ text_run: { content: '' } }] }, image: {} };
        this.rootBlocks.splice(data.index, 0, image);
        this.imageCreates++;
        this.revision++;
        const result = { code: 0, data: { document_revision_id: this.revision, children: [image] } };
        this.imageCreateResults.set(params.client_token, result);
        this.afterImageCreate?.();
        return result;
      },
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
    } } }, drive: { v1: { media: { uploadAll: async ({ data }: { data: { file_name: string; parent_type: string; parent_node: string; size: number; file: Buffer } }) => {
      assert.equal(data.parent_type, 'docx_image');
      assert.ok(this.rootBlocks.some((item) => item.block_id === data.parent_node && item.block_type === 27));
      assert.equal(data.size, data.file.length);
      assert.match(data.file_name, /^crewos-mermaid-[0-9a-f]{16}\.png$/);
      this.uploads++;
      this.afterUpload?.();
      return { file_token: `media-${this.uploads}` };
    } }, permissionMember: { batchCreate: async ({ data }: { data: { members: Array<{ member_id: string }> } }) => {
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
    return { ...row, map: JSON.parse(row.section_map_json) as { sections: Array<{ anchorKey: string; sha256: string; blockIds: string[];
      diagrams?: Array<{ sha256: string; blockId: string }> }>; pending?: unknown; lastHash?: string; markerless?: boolean } };
  };
  return { db, project, fake, sink, sync, state };
}
const first = '# 第一节\n\n说明一\n\n# 第二节\n\n说明二\n\n# 第三节\n\n说明三';
const changed = '# 第一节\n\n说明一\n\n# 第二节\n\n说明二已改\n\n# 第三节\n\n说明三';
const withMermaid = '# 第一节\n\n说明一\n\n# 第二节\n\n```mermaid\ngraph TD\nA-->B\n```\n\n# 第三节\n\n说明三';
const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WnRmpQAAAAASUVORK5CYII=', 'base64');
function visibleText(fake: FakeDocx): string[] {
  return fake.rootBlocks.map((item) => item.text.elements[0]!.text_run.content);
}
function seedOldSectionMarkers(db: CrewDb, fake: FakeDocx, projectId: string,
  map: { sections: Array<{ anchorKey: string; sha256: string; blockIds: string[] }> }, markdown = first): void {
  map.sections.forEach((section, index) => {
    const id = `old-marker-${index}`;
    const text = `CrewOS-Section:${projectId}:delivery_handbook:${section.anchorKey}:${section.sha256}`;
    const position = fake.rootBlocks.findIndex((item) => item.block_id === section.blockIds.at(-1)) + 1;
    assert.ok(position > 0);
    fake.rootBlocks.splice(position, 0, block(id, text));
    section.blockIds.push(id);
  });
  db.raw.prepare('UPDATE feishu_doc_bindings SET section_map_json=?,last_doc_rev_id=? WHERE project_id=?')
    .run(JSON.stringify({ version: 2, shared: true, lastHash: sha(markdown), sections: map.sections }), fake.revision, projectId);
}

test('one document, one changed section, unchanged block ids and hashes, idempotent retry', async () => {
  const { db, fake, sync, state } = await setup();
  const initial = await sync(first);
  assert.equal(initial.url, 'https://feishu.cn/docx/doc-one');
  assert.deepEqual([fake.creates, fake.shares, fake.inserts, fake.deletes], [1, 1, 1, 0]);
  assert.match(fake.titles[0]!, /delivery_handbook/);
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

test('new document contains only readable content and keeps its markerless map after restart', async () => {
  const { db, fake, project, sync, state } = await setup();
  try {
    await sync(first);
    assert.equal(state().map.markerless, true);
    assert.equal(visibleText(fake).some((text) => text.includes('CrewOS-Section:')), false);
    const before = fake.ids();
    const restarted = new FeishuDocSink(db, 'app', 'secret', 'feishu', fake.client);
    await restarted.sync(project, 'delivery_handbook', first, sha(first));
    assert.deepEqual(fake.ids(), before);
    assert.equal(fake.inserts, 1);
  } finally { db.close(); }
});

test('initial write with a lost response recovers by block content after restart', async () => {
  const { db, fake, project, sync, state } = await setup();
  try {
    fake.afterInsert = () => { fake.afterInsert = undefined; throw new Error('lost response'); };
    await assert.rejects(sync(first), /FEISHU_DOC_INSERT_UNKNOWN/);
    assert.equal((state().map.pending as { kind: string }).kind, 'initial');
    const restarted = new FeishuDocSink(db, 'app', 'secret', 'feishu', fake.client);
    await restarted.sync(project, 'delivery_handbook', first, sha(first));
    assert.equal(fake.inserts, 1);
    assert.equal(state().map.pending, undefined);
    assert.equal(visibleText(fake).some((text) => text.includes('CrewOS-Section:')), false);
  } finally { db.close(); }
});

for (const corruption of ['text', 'type'] as const) {
  test(`lost insert response with altered ${corruption} fails closed before deleting old blocks`, async () => {
    const { db, fake, sync, state } = await setup();
    try {
      await sync(first);
      fake.afterInsert = () => {
        fake.afterInsert = undefined;
        const written = fake.rootBlocks.find((item) => item.text.elements[0]!.text_run.content === '说明二已改')!;
        if (corruption === 'text') written.text.elements[0]!.text_run.content = '被篡改的正文';
        else written.block_type = 5;
        throw new Error('lost response');
      };
      await assert.rejects(sync(changed), /FEISHU_DOC_INSERT_UNKNOWN/);
      await assert.rejects(sync(changed), /FEISHU_DOC_WRITE_NOT_VERIFIED/);
      assert.equal(fake.deletes, 0);
      assert.equal((state().map.pending as { kind: string }).kind, 'insert');
    } finally { db.close(); }
  });
}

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

test('crash after remote insert recovers by block signatures and revision without duplicate blocks', async () => {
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
  assert.equal(visibleText(fake).some((text) => text.includes('CrewOS-Section:')), false);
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

test('existing v2 document removes visible section markers without rewriting content blocks', async () => {
  const { db, fake, project, sync, state } = await setup();
  try {
    await sync(first);
    const original = fake.ids();
    seedOldSectionMarkers(db, fake, project.id, state().map);
    assert.equal(visibleText(fake).filter((text) => text.startsWith('CrewOS-Section:')).length, 3);
    await sync(first);
    assert.equal(state().map.markerless, true);
    assert.deepEqual(fake.ids(), original);
    assert.equal(fake.deletes, 3);
    assert.equal(fake.inserts, 1);
    assert.equal(visibleText(fake).some((text) => text.startsWith('CrewOS-Section:')), false);
  } finally { db.close(); }
});

test('existing v2 document cleans markers before a surgical section revision', async () => {
  const { db, fake, project, sync, state } = await setup();
  try {
    await sync(first);
    const original = state().map.sections;
    seedOldSectionMarkers(db, fake, project.id, state().map);
    await sync(changed);
    const revised = state().map.sections;
    assert.deepEqual(revised[0]!.blockIds, original[0]!.blockIds);
    assert.deepEqual(revised[2]!.blockIds, original[2]!.blockIds);
    assert.notDeepEqual(revised[1]!.blockIds, original[1]!.blockIds);
    assert.equal(state().map.markerless, true);
    assert.equal(visibleText(fake).some((text) => text.startsWith('CrewOS-Section:')), false);
    assert.equal(fake.creates, 1);
  } finally { db.close(); }
});

test('visible marker cleanup survives a lost delete response and a process restart', async () => {
  const { db, fake, project, sync, state } = await setup();
  try {
    await sync(first);
    const original = fake.ids();
    seedOldSectionMarkers(db, fake, project.id, state().map);
    fake.afterDelete = () => { fake.afterDelete = undefined; throw new Error('lost response'); };
    await assert.rejects(sync(first), /FEISHU_DOC_DELETE_UNKNOWN/);
    assert.equal((state().map.pending as { kind: string }).kind, 'marker_cleanup');
    const restarted = new FeishuDocSink(db, 'app', 'secret', 'feishu', fake.client);
    await restarted.sync(project, 'delivery_handbook', first, sha(first));
    assert.deepEqual(fake.ids(), original);
    assert.equal(fake.deletes, 3);
    assert.equal(state().map.markerless, true);
  } finally { db.close(); }
});

test('marker cleanup preserves an existing Mermaid image and its block ID', async () => {
  const { db, fake, project, state } = await setup();
  const sink = new FeishuDocSink(db, 'app', 'secret', 'feishu', fake.client, { render: async () => tinyPng });
  try {
    await sink.sync(project, 'delivery_handbook', withMermaid, sha(withMermaid));
    const original = fake.ids();
    const imageId = state().map.sections[1]!.diagrams![0]!.blockId;
    seedOldSectionMarkers(db, fake, project.id, state().map, withMermaid);
    await sink.sync(project, 'delivery_handbook', withMermaid, sha(withMermaid));
    assert.deepEqual(fake.ids(), original);
    assert.equal(state().map.sections[1]!.diagrams![0]!.blockId, imageId);
    assert.equal(fake.rootBlocks.find((item) => item.block_id === imageId)?.image?.token, 'media-1');
    assert.equal(fake.imageCreates, 1);
  } finally { db.close(); }
});

test('human revision after a lost marker delete blocks recovery and further deletion', async () => {
  const { db, fake, project, sync, state } = await setup();
  try {
    await sync(first);
    seedOldSectionMarkers(db, fake, project.id, state().map);
    fake.afterDelete = () => { fake.afterDelete = undefined; throw new Error('lost response'); };
    await assert.rejects(sync(first), /FEISHU_DOC_DELETE_UNKNOWN/);
    const before = fake.ids();
    fake.revision++;
    await assert.rejects(sync(first), /FEISHU_DOC_REVISION_CONFLICT/);
    assert.deepEqual(fake.ids(), before);
    assert.equal(fake.deletes, 1);
    assert.equal((state().map.pending as { kind: string }).kind, 'marker_cleanup');
  } finally { db.close(); }
});

test('altered visible marker or unexpected block blocks cleanup without deleting content', async () => {
  for (const corruption of ['marker', 'extra'] as const) {
    const { db, fake, project, sync, state } = await setup();
    try {
      await sync(first);
      seedOldSectionMarkers(db, fake, project.id, state().map);
      if (corruption === 'marker') fake.rootBlocks.find((item) => item.block_id === 'old-marker-0')!.text.elements[0]!.text_run.content = '人工修改';
      else fake.rootBlocks.splice(1, 0, block('human-extra', '人工插入'));
      const before = fake.ids();
      await assert.rejects(sync(first), corruption === 'marker' ? /FEISHU_DOC_MARKER_CLEANUP_CONFLICT/ : /FEISHU_DOC_SECTION_MAP_CONFLICT/);
      assert.deepEqual(fake.ids(), before);
      assert.equal(fake.deletes, 0);
    } finally { db.close(); }
  }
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

test('verified old Markdown migrates legacy block ids before a surgical second-section update', async () => {
  const { db, fake, project, sink, sync, state } = await setup();
  const oldHash = sha(first);
  const marker = `CrewOS-Sync:${project.id}:${oldHash}`;
  const converted = await fake.client.docx.v1.document.convert({ data: { content_type: 'markdown', content: `${first}\n\n${marker}` } });
  fake.rootBlocks = converted.data!.blocks!.map((item, index) => ({ ...structuredClone(item), block_id: `legacy-${index}` })) as typeof fake.rootBlocks;
  fake.revision = 2;
  db.raw.prepare(`INSERT INTO feishu_doc_bindings (project_id,artifact_id,feishu_doc_id,last_doc_rev_id,last_synced_ver,section_map_json)
    VALUES (?,?,?,?,?,?)`).run(project.id, 'delivery_handbook', 'doc-one', 2, 1, JSON.stringify({ shared: true, lastHash: oldHash }));
  const preview = await sink.previewLegacyMigration(project, 'delivery_handbook', first);
  assert.equal(preview.sections.length, 3);
  assert.equal(JSON.parse(state().section_map_json).version, undefined);
  await assert.rejects(sink.previewLegacyMigration(project, 'delivery_handbook', changed), /FEISHU_DOC_LEGACY_HASH_MISMATCH/);
  await sink.migrateLegacy(project, 'delivery_handbook', first);
  const before = state().map.sections;
  assert.equal(state().map.pending, undefined);
  await sync(changed);
  const after = state().map.sections;
  assert.deepEqual(after[0], before[0]);
  assert.deepEqual(after[2]!.blockIds, before[2]!.blockIds.slice(0, -1));
  assert.equal(visibleText(fake).some((text) => text.startsWith('CrewOS-Sync:')), false);
  assert.equal(fake.creates, 0);
  db.close();
});

test('legacy migration rejects altered block layout and revision without modifying its binding', async () => {
  const { db, fake, project, sink, state } = await setup();
  const oldHash = sha(first);
  const marker = `CrewOS-Sync:${project.id}:${oldHash}`;
  const converted = await fake.client.docx.v1.document.convert({ data: { content_type: 'markdown', content: `${first}\n\n${marker}` } });
  fake.rootBlocks = converted.data!.blocks!.map((item, index) => ({ ...structuredClone(item), block_id: `legacy-${index}` })) as typeof fake.rootBlocks;
  fake.revision = 2;
  db.raw.prepare(`INSERT INTO feishu_doc_bindings (project_id,artifact_id,feishu_doc_id,last_doc_rev_id,last_synced_ver,section_map_json)
    VALUES (?,?,?,?,?,?)`).run(project.id, 'delivery_handbook', 'doc-one', 2, 1, JSON.stringify({ shared: true, lastHash: oldHash }));
  fake.rootBlocks[1]!.text.elements[0]!.text_run.content = 'unexpected manual text';
  await assert.rejects(sink.migrateLegacy(project, 'delivery_handbook', first), /FEISHU_DOC_LEGACY_LAYOUT_MISMATCH/);
  assert.equal(JSON.parse(state().section_map_json).version, undefined);
  fake.revision++;
  await assert.rejects(sink.migrateLegacy(project, 'delivery_handbook', first), /FEISHU_DOC_REVISION_CONFLICT/);
  assert.equal(fake.deletes, 0);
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
    await assert.rejects(sink.sync(project, 'delivery_handbook', '# 说明', sha('# 说明'), controller.signal), /PROJECT_STOPPED/);
    assert.equal(shares, 0);
    const binding = db.raw.prepare('SELECT feishu_doc_id FROM feishu_doc_bindings WHERE project_id=?').get(project.id) as { feishu_doc_id: string };
    assert.equal(binding.feishu_doc_id, 'created-before-stop');
  } finally { db.close(); }
});

test('stop after section insertion keeps pending state and skips the next SDK read', async () => {
  const { db, fake, project, sink, sync, state } = await setup();
  try {
    await sync(first);
    const before = state().map.sections;
    const controller = new AbortController();
    let readsAtInsert = -1;
    fake.afterInsert = () => { readsAtInsert = fake.gets; controller.abort(new Error('PROJECT_STOPPED')); };
    await assert.rejects(sink.sync(project, 'delivery_handbook', changed, sha(changed), controller.signal), /PROJECT_STOPPED/);
    assert.equal(fake.gets, readsAtInsert);
    assert.equal(fake.inserts, 2);
    assert.equal(fake.deletes, 0);
    assert.equal((state().map.pending as { kind: string }).kind, 'insert');
    await sync(changed);
    assert.equal(fake.inserts, 2);
    assert.equal(fake.deletes, 1);
    assert.deepEqual(state().map.sections[0], before[0]);
    assert.deepEqual(state().map.sections[2], before[2]);
  } finally { db.close(); }
});

test('stop after image upload skips revision and patch; retry keeps one visible image', async () => {
  const { db, fake, project, state } = await setup();
  const controller = new AbortController();
  const renderer = { render: async () => tinyPng };
  const sink = new FeishuDocSink(db, 'app', 'secret', 'feishu', fake.client, renderer);
  try {
    let readsAtUpload = -1;
    fake.afterUpload = () => { readsAtUpload = fake.gets; controller.abort(new Error('PROJECT_STOPPED')); };
    await assert.rejects(sink.sync(project, 'delivery_handbook', withMermaid, sha(withMermaid), controller.signal), /PROJECT_STOPPED/);
    assert.equal(fake.gets, readsAtUpload);
    assert.equal(fake.imageCreates, 1);
    assert.equal(fake.imagePatches, 0);
    assert.equal((state().map.pending as { kind: string }).kind, 'image_upload');
    await sink.sync(project, 'delivery_handbook', withMermaid, sha(withMermaid));
    assert.equal(fake.imageCreates, 1);
    assert.equal(fake.imagePatches, 1);
    assert.equal(fake.rootBlocks.filter((block) => block.block_type === 27).length, 1);
  } finally { db.close(); }
});

test('Mermaid renderer inserts one image in the matching section and retries without duplicate blocks', async () => {
  const { db, fake, project, state } = await setup();
  let renders = 0;
  const renderer = { render: async (code: string) => { assert.match(code, /graph TD/); renders++; return tinyPng; } };
  const sink = new FeishuDocSink(db, 'app', 'secret', 'feishu', fake.client, renderer);
  const sync = (markdown: string) => sink.sync(project, 'delivery_handbook', markdown, sha(markdown));
  await sync(withMermaid);
  const initial = state().map.sections;
  assert.equal(fake.imageCreates, 1);
  assert.equal(fake.uploads, 1);
  assert.equal(fake.imagePatches, 1);
  assert.equal(renders, 1);
  assert.equal(initial[1]?.diagrams?.length, 1);
  const imageId = initial[1]!.diagrams![0]!.blockId;
  assert.equal(fake.rootBlocks.find((item) => item.block_id === imageId)?.image?.token, 'media-1');
  await sync(withMermaid);
  assert.deepEqual([fake.imageCreates, fake.uploads, fake.imagePatches], [1, 1, 1]);
  const revised = withMermaid.replace('A-->B', 'A-->C');
  await sync(revised);
  const after = state().map.sections;
  assert.deepEqual(after[0], initial[0]);
  assert.deepEqual(after[2], initial[2]);
  assert.equal(fake.rootBlocks.some((item) => item.block_id === imageId), false);
  assert.equal(after[1]?.diagrams?.length, 1);
  assert.deepEqual([fake.imageCreates, fake.uploads, fake.imagePatches], [2, 2, 2]);
  db.close();
});

test('unchanged Mermaid after a text revision gets a new Image create token instead of an old idempotent response', async () => {
  const { db, fake, project, state } = await setup();
  const sink = new FeishuDocSink(db, 'app', 'secret', 'feishu', fake.client, { render: async () => tinyPng });
  const sync = (markdown: string) => sink.sync(project, 'delivery_handbook', markdown, sha(markdown));
  try {
    await sync(withMermaid);
    const before = state().map.sections;
    const oldImage = before[1]!.diagrams![0]!.blockId;
    const changedText = withMermaid.replace('```mermaid', '说明二已改\n\n```mermaid');
    await sync(changedText);
    const after = state().map.sections;
    assert.deepEqual(after[0], before[0]);
    assert.deepEqual(after[2], before[2]);
    assert.notEqual(after[1]!.diagrams![0]!.blockId, oldImage);
    assert.equal(fake.rootBlocks.some((item) => item.block_id === oldImage), false);
    assert.deepEqual([fake.imageCreates, fake.uploads, fake.imagePatches], [2, 2, 2]);
    await sync(changedText);
    assert.deepEqual([fake.imageCreates, fake.uploads, fake.imagePatches], [2, 2, 2]);
  } finally { db.close(); }
});

test('Mermaid image creation and patch recover after a lost response', async () => {
  const { db, fake, project, state } = await setup();
  const sink = new FeishuDocSink(db, 'app', 'secret', 'feishu', fake.client, { render: async () => tinyPng });
  const sync = () => sink.sync(project, 'delivery_handbook', withMermaid, sha(withMermaid));
  fake.afterImageCreate = () => { fake.afterImageCreate = undefined; throw new Error('lost create response'); };
  await assert.rejects(sync(), /FEISHU_DOC_IMAGE_CREATE_UNKNOWN/);
  assert.equal(state().map.pending !== undefined, true);
  await sync();
  assert.deepEqual([fake.imageCreates, fake.uploads, fake.imagePatches], [1, 1, 1]);
  const next = withMermaid.replace('A-->B', 'A-->C');
  fake.afterImagePatch = () => { fake.afterImagePatch = undefined; throw new Error('lost patch response'); };
  await assert.rejects(sink.sync(project, 'delivery_handbook', next, sha(next)), /FEISHU_DOC_IMAGE_PATCH_UNKNOWN/);
  assert.equal(state().map.pending !== undefined, true);
  await sink.sync(project, 'delivery_handbook', next, sha(next));
  assert.deepEqual([fake.imageCreates, fake.uploads, fake.imagePatches], [2, 2, 2]);
  assert.equal(state().map.pending, undefined);
  db.close();
});

test('image revision drift reports only numeric versions and keeps the pending operation fail closed', async () => {
  const { db, fake, project, state } = await setup();
  const sink = new FeishuDocSink(db, 'app', 'secret', 'feishu', fake.client, { render: async () => tinyPng });
  const sync = () => sink.sync(project, 'delivery_handbook', withMermaid, sha(withMermaid));
  fake.afterImageCreate = () => { fake.revision++; };
  try {
    await assert.rejects(sync(), (error: unknown) => {
      assert.equal((error as Error).message, 'FEISHU_DOC_REVISION_CONFLICT_IMAGE_CREATE_BASE_2_RESPONSE_3_REMOTE_4');
      return true;
    });
    assert.equal((state().map.pending as { kind: string }).kind, 'image_create');
    assert.equal(fake.imageCreates, 1);
    await assert.rejects(sync(), /FEISHU_DOC_REVISION_CONFLICT/);
    assert.equal(fake.imageCreates, 1);
  } finally { db.close(); }
});

test('image revision diagnostic distinguishes response revision from a later read', async () => {
  const { db, fake, project, state } = await setup();
  const sink = new FeishuDocSink(db, 'app', 'secret', 'feishu', fake.client, { render: async () => tinyPng });
  const endpoint = fake.client.docx.v1.documentBlockChildren;
  const create = endpoint.create.bind(endpoint);
  endpoint.create = async (...args: Parameters<typeof create>) => {
    const response = await create(...args);
    fake.revision++;
    return response;
  };
  try {
    await assert.rejects(sink.sync(project, 'delivery_handbook', withMermaid, sha(withMermaid)), (error: unknown) => {
      assert.equal((error as Error).message, 'FEISHU_DOC_REVISION_CONFLICT_IMAGE_CREATE_BASE_2_RESPONSE_3_REMOTE_4');
      return true;
    });
    assert.equal((state().map.pending as { kind: string }).kind, 'image_create');
    assert.equal(fake.imageCreates, 1);
  } finally { endpoint.create = create; db.close(); }
});

test('Mermaid upload lost response may reupload media but never duplicates visible image blocks', async () => {
  const { db, fake, project, state } = await setup();
  const sink = new FeishuDocSink(db, 'app', 'secret', 'feishu', fake.client, { render: async () => tinyPng });
  const sync = () => sink.sync(project, 'delivery_handbook', withMermaid, sha(withMermaid));
  fake.afterUpload = () => { fake.afterUpload = undefined; throw new Error('lost upload response'); };
  await assert.rejects(sync(), /FEISHU_DOC_IMAGE_UPLOAD_UNKNOWN/);
  assert.equal(state().map.pending !== undefined, true);
  await sync();
  assert.equal(fake.imageCreates, 1);
  assert.equal(fake.uploads, 2);
  assert.equal(fake.imagePatches, 1);
  assert.equal(fake.rootBlocks.filter((item) => item.block_type === 27).length, 1);
  db.close();
});

test('media upload exposes only numeric Feishu error codes and keeps the image pending for retry', async () => {
  const { db, fake, project, state } = await setup();
  const sink = new FeishuDocSink(db, 'app', 'secret', 'feishu', fake.client, { render: async () => tinyPng });
  const endpoint = fake.client.drive.v1.media;
  const upload = endpoint.uploadAll.bind(endpoint);
  endpoint.uploadAll = async () => {
    throw { code: 'ERR_BAD_REQUEST', message: 'Request failed with secret body',
      config: { headers: { Authorization: 'Bearer must-not-log' }, data: 'sensitive upload bytes' },
      response: { status: 403, data: { code: 99991672, msg: 'permission details must-not-log' } } };
  };
  try {
    await assert.rejects(sink.sync(project, 'delivery_handbook', withMermaid, sha(withMermaid)), (error: unknown) => {
      assert.equal((error as Error).message, 'FEISHU_DOC_IMAGE_UPLOAD_HTTP_403_CODE_99991672');
      return true;
    });
    assert.equal((state().map.pending as { kind: string }).kind, 'image_upload');
    assert.equal(fake.imageCreates, 1);
    assert.equal(fake.imagePatches, 0);
    endpoint.uploadAll = async () => {
      throw { response: { status: 400, data: '{"code":1061044,"msg":"must-not-log"}' } };
    };
    await assert.rejects(sink.sync(project, 'delivery_handbook', withMermaid, sha(withMermaid)),
      /FEISHU_DOC_IMAGE_UPLOAD_HTTP_400_CODE_1061044/);
    assert.equal(fake.imageCreates, 1);
    endpoint.uploadAll = upload;
    await sink.sync(project, 'delivery_handbook', withMermaid, sha(withMermaid));
    assert.equal(fake.imageCreates, 1);
    assert.equal(fake.imagePatches, 1);
  } finally { endpoint.uploadAll = upload; db.close(); }
});

test('media upload transport errors expose allowlisted codes without raw error text', async () => {
  const { db, fake, project } = await setup();
  const sink = new FeishuDocSink(db, 'app', 'secret', 'feishu', fake.client, { render: async () => tinyPng });
  fake.client.drive.v1.media.uploadAll = async () => {
    throw { code: 'ECONNRESET', message: 'Bearer must-not-log', config: { data: 'sensitive data' } };
  };
  try {
    await assert.rejects(sink.sync(project, 'delivery_handbook', withMermaid, sha(withMermaid)),
      /FEISHU_DOC_IMAGE_UPLOAD_TRANSPORT_ECONNRESET/);
  } finally { db.close(); }
});

test('code-only fallback can add a Mermaid image later without rewriting text sections', async () => {
  const { db, fake, project, sync, state } = await setup();
  await sync(withMermaid);
  const before = state().map.sections;
  assert.equal(fake.imageCreates, 0);
  const visual = new FeishuDocSink(db, 'app', 'secret', 'feishu', fake.client, { render: async () => tinyPng });
  await visual.sync(project, 'delivery_handbook', withMermaid, sha(withMermaid));
  const after = state().map.sections;
  assert.deepEqual(after[0], before[0]);
  assert.deepEqual(after[2], before[2]);
  assert.equal(fake.inserts, 1);
  assert.equal(fake.imageCreates, 1);
  db.close();
});

test('a visual section cannot silently downgrade to code-only during a later revision', async () => {
  const { db, fake, project, sink } = await setup();
  const visual = new FeishuDocSink(db, 'app', 'secret', 'feishu', fake.client, { render: async () => tinyPng });
  await visual.sync(project, 'delivery_handbook', withMermaid, sha(withMermaid));
  const before = fake.ids();
  const next = withMermaid.replace('A-->B', 'A-->C');
  await assert.rejects(sink.sync(project, 'delivery_handbook', next, sha(next)), /FEISHU_DOC_MERMAID_RENDERER_UNAVAILABLE/);
  assert.deepEqual(fake.ids(), before);
  assert.equal(fake.deletes, 0);
  db.close();
});

test('a failed visual render cannot be finalized by retrying without its renderer', async () => {
  const { db, fake, project, sink, state } = await setup();
  const visual = new FeishuDocSink(db, 'app', 'secret', 'feishu', fake.client, { render: async () => { throw new Error('renderer crashed'); } });
  await assert.rejects(visual.sync(project, 'delivery_handbook', withMermaid, sha(withMermaid)), /renderer crashed/);
  assert.equal(state().map.lastHash, undefined);
  await assert.rejects(sink.sync(project, 'delivery_handbook', withMermaid, sha(withMermaid)), /FEISHU_DOC_MERMAID_RENDERER_UNAVAILABLE/);
  assert.equal(fake.imageCreates, 0);
  db.close();
});
