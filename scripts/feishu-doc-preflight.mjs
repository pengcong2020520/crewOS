#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CrewDb } from '../dist/apps/server/src/store/db.js';
import { FeishuDocSink } from '../dist/apps/server/src/gateway/feishu-doc-sink.js';

const [mode, databasePath] = process.argv.slice(2);
if (!['prepare', 'verify-conflict'].includes(mode)) {
  throw new Error('Usage: node --env-file=.env.local scripts/feishu-doc-preflight.mjs prepare [database-path] | verify-conflict <database-path>');
}
const appId = process.env.FEISHU_APP_ID;
const appSecret = process.env.FEISHU_APP_SECRET;
const chatId = process.env.FEISHU_TEST_CHAT_ID;
if (!appId || !appSecret || !chatId) throw new Error('FEISHU_APP_ID, FEISHU_APP_SECRET and FEISHU_TEST_CHAT_ID are required');
const domain = process.env.FEISHU_DOMAIN === 'lark' ? 'lark' : 'feishu';
const sha = (value) => createHash('sha256').update(value).digest('hex');
const first = '# 第一节\n\n首节保持不变。\n\n# 第二节\n\n版本一。\n\n```mermaid\ngraph TD\nA[需求]-->B[交付]\n```\n\n# 第三节\n\n末节保持不变。';
const second = first.replace('版本一。', '版本二：局部修订。');
const third = first.replace('版本一。', '版本三：断点恢复。');
const fourth = first.replace('版本一。', '版本四：删除断点恢复。');
const conflictTarget = first.replace('版本一。', '版本五：人工编辑冲突检查。');
const file = mode === 'prepare' ? (databasePath || path.join(await mkdtemp(path.join(tmpdir(), 'crewos-doc-preflight-')), 'state.sqlite')) : databasePath;
if (!file) throw new Error('verify-conflict requires the database path printed by prepare');
const db = new CrewDb(file);
const sink = new FeishuDocSink(db, appId, appSecret, domain);
const row = () => db.raw.prepare('SELECT * FROM feishu_doc_bindings LIMIT 1').get();
const map = () => JSON.parse(row().section_map_json);
const sync = (project, markdown) => sink.sync(project, 'delivery_handbook', markdown, sha(markdown));
try {
  if (mode === 'prepare') {
    const existing = db.raw.prepare('SELECT * FROM projects LIMIT 1').get();
    const resumeState = row() ? map() : null;
    if (existing && (existing.feishu_chat_id !== chatId || existing.feishu_domain !== domain ||
      (resumeState && ((resumeState.lastHash && resumeState.lastHash !== sha(first)) ||
        (resumeState.pending?.targetHash && resumeState.pending.targetHash !== sha(first)))))) {
      throw new Error('PREFLIGHT_RESUME_UNSUPPORTED_STAGE');
    }
    const project = existing ?? db.createProject({ title: `文档局部修订预检 ${new Date().toISOString()}`, demand: 'CrewOS 文档测试', domain,
      chatId, rootId: `preflight-${randomUUID()}`, ownerId: 'preflight', packId: 'preflight', packVersion: '1.0.0',
      packHash: 'preflight', entryNodeId: 'preflight', budgetLimitUsd: 1, stepLimitUsd: 1 });
    console.log(JSON.stringify({ status: existing ? 'prepare_resumed' : 'prepare_started', databasePath: file }));
    const created = await sync(project, first);
    const before = map();
    assert.equal(before.sections.length, 3);
    if (process.env.CREWOS_MERMAID_CLI_PATH) assert.equal(before.sections[1]?.diagrams?.length, 1);
    await sync(project, second);
    const revised = map();
    assert.deepEqual(revised.sections[0], before.sections[0]);
    assert.deepEqual(revised.sections[2], before.sections[2]);
    assert.notDeepEqual(revised.sections[1].blockIds, before.sections[1].blockIds);
    const firstRevision = row().last_doc_rev_id;
    await sync(project, second);
    assert.equal(row().last_doc_rev_id, firstRevision);

    // The write reaches Feishu, then the local call loses its response. A new sync must recover it.
    const endpoint = sink.client.docx.v1.documentBlockDescendant;
    const original = endpoint.create.bind(endpoint);
    let injected = false;
    endpoint.create = async (payload, options) => {
      const response = await original(payload, options);
      if (!injected) { injected = true; throw new Error('PREFLIGHT_INJECTED_RESPONSE_LOSS'); }
      return response;
    };
    try {
      await assert.rejects(sync(project, third), /FEISHU_DOC_INSERT_UNKNOWN/);
    } finally {
      endpoint.create = original;
    }
    assert.equal(injected, true);
    assert.ok(map().pending);
    await sync(project, third);
    const recovered = map();
    assert.equal(recovered.pending, undefined);
    assert.deepEqual(recovered.sections[0], revised.sections[0]);
    assert.deepEqual(recovered.sections[2], revised.sections[2]);
    assert.notDeepEqual(recovered.sections[1].blockIds, revised.sections[1].blockIds);

    const deleteEndpoint = sink.client.docx.v1.documentBlockChildren;
    const originalDelete = deleteEndpoint.batchDelete.bind(deleteEndpoint);
    let deleteInjected = false;
    deleteEndpoint.batchDelete = async (payload, options) => {
      const response = await originalDelete(payload, options);
      if (!deleteInjected) { deleteInjected = true; throw new Error('PREFLIGHT_INJECTED_DELETE_RESPONSE_LOSS'); }
      return response;
    };
    try {
      await assert.rejects(sync(project, fourth), /FEISHU_DOC_DELETE_UNKNOWN/);
    } finally {
      deleteEndpoint.batchDelete = originalDelete;
    }
    assert.equal(deleteInjected, true);
    assert.ok(map().pending);
    await sync(project, fourth);
    const deleteRecovered = map();
    assert.equal(deleteRecovered.pending, undefined);
    assert.deepEqual(deleteRecovered.sections[0], recovered.sections[0]);
    assert.deepEqual(deleteRecovered.sections[2], recovered.sections[2]);
    console.log(JSON.stringify({ status: 'prepare_passed', documentUrl: created.url, databasePath: file,
      projectId: project.id, revision: row().last_doc_rev_id, unchangedSections: ['第一节', '第三节'],
      mermaidImage: process.env.CREWOS_MERMAID_CLI_PATH ? 'image_api_completed_check_visual_in_ui' : 'code_only_fallback',
      nextStep: 'Edit this new test document manually, then run verify-conflict with databasePath.' }, null, 2));
  } else {
    const project = db.raw.prepare('SELECT * FROM projects LIMIT 1').get();
    if (!project || !row()) throw new Error('PREFLIGHT_STATE_MISSING');
    const remote = await sink.client.docx.v1.document.get({ path: { document_id: row().feishu_doc_id } });
    if (remote.code !== 0 || remote.data?.document?.revision_id === undefined) throw new Error(`FEISHU_DOC_GET_${remote.code ?? 'UNKNOWN'}`);
    if (remote.data.document.revision_id === row().last_doc_rev_id) throw new Error('PREFLIGHT_NO_MANUAL_EDIT_DETECTED');
    await assert.rejects(sync(project, conflictTarget), /FEISHU_DOC_REVISION_CONFLICT/);
    console.log(JSON.stringify({ status: 'revision_conflict_passed', documentUrl: `https://${domain === 'lark' ? 'larksuite.com' : 'feishu.cn'}/docx/${row().feishu_doc_id}`,
      localRevision: row().last_doc_rev_id, remoteRevision: remote.data.document.revision_id }, null, 2));
  }
} finally {
  db.close();
}
