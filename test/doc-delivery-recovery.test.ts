import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Client, LarkChannel, NormalizedMessage } from '@larksuiteoapi/node-sdk';
import { CrewDb } from '../apps/server/src/store/db.js';
import { PackRuntimeRegistry } from '../apps/server/src/engine/pack-runtime-registry.js';
import { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { readArtifactRevision } from '../apps/server/src/engine/artifact-revisions.js';
import { deliverPendingDocs } from '../apps/server/src/engine/doc-delivery-outbox.js';
import { FeishuDocSink } from '../apps/server/src/gateway/feishu-doc-sink.js';
import { BusinessActions } from '../apps/server/src/gateway/business-actions.js';
import { BusinessExperience } from '../apps/server/src/gateway/business-experience.js';
import { ChannelConfiguration } from '../apps/server/src/gateway/channel-configuration.js';
import { connectBusinessChannel } from '../apps/server/src/gateway/lark-channel.js';
import { handleSlash } from '../apps/server/src/gateway/slash.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { durablePiMockExecutor } from './helpers/offline-pi.js';

const heading = (title: string) => ({ block_id: 'heading', block_type: 3,
  heading1: { elements: [{ text_run: { content: title } }] } });

// Only the SDK boundary is simulated. The sink creates, binds, writes and re-reads a one-heading document.
class RemoteDoc {
  revision = 1;
  blocks: ReturnType<typeof heading>[] = [];
  reads = 0;
  writes = 0;
  creates = 0;
  outages = 0;
  editDuringInsert = false;
  legacyContent = '';
  readonly client = {
    drive: { v1: { permissionMember: { batchCreate: async () => ({ code: 0 }) } } },
    docx: { v1: {
      document: {
        create: async () => {
          this.creates++;
          return { code: 0, data: { document: { document_id: 'bound-doc', revision_id: this.revision } } };
        },
        get: async () => {
          this.reads++;
          if (this.outages > 0) { this.outages--; return { code: 503, msg: 'synthetic private detail' }; }
          return { code: 0, data: { document: { revision_id: this.revision } } };
        },
        rawContent: async () => ({ code: 0, data: { content: this.legacyContent } }),
        convert: async ({ data }: { data: { content: string } }) => ({ code: 0, data: {
          first_level_block_ids: ['heading'], blocks: [heading(data.content.slice(2))],
        } }),
      },
      documentBlockChildren: { get: async () => ({ code: 0, data: { items: this.blocks } }) },
      documentBlockDescendant: { create: async ({ data, params }: {
        data: { descendants: ReturnType<typeof heading>[] }; params: { document_revision_id: number };
      }) => {
        this.writes++;
        assert.equal(params.document_revision_id, this.revision);
        if (this.editDuringInsert) {
          this.blocks.push(heading('插入前人工改稿'));
          this.revision++;
          throw { response: { status: 409, data: { msg: 'private response' } } };
        }
        this.blocks.push(...data.descendants);
        return { code: 0, data: { document_revision_id: ++this.revision } };
      } },
    } },
  } as unknown as Client;
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'crew-doc-delivery-'));
  const dir = path.join(root, 'crews/mvp-brief-spec-crew');
  await cp(path.resolve('crews/mvp-brief-spec-crew'), dir, { recursive: true });
  const manifest = path.join(dir, 'crew.yaml');
  await writeFile(manifest, (await readFile(manifest, 'utf8')).replace('syncFeishuDoc: false', 'syncFeishuDoc: true'));
  const pack = await loadCrewPack(dir);
  const dbFile = path.join(root, 'isolated.sqlite');
  let db = new CrewDb(dbFile);
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const project = db.createProject({ title: '交付', demand: '写范围书', chatId: 'room', rootId: 'thread', ownerId: 'owner',
    packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: await hashPack(dir),
    entryNodeId: pack.workflow.entry, budgetLimitUsd: 1, stepLimitUsd: .1 });
  const remote = new RemoteDoc();
  let runs = 0;
  const runner = () => new WorkflowRunner(db, root, pack, durablePiMockExecutor(db, async () => ({
    costUsd: .01, artifacts: { scope_brief: ++runs === 1 ? '# 初稿' : '# 本地修订稿', clarify_questions: '[]' },
  })), undefined, undefined, new FeishuDocSink(db, 'app', 'synthetic', 'feishu', remote.client));
  let workflow = runner();
  return {
    root, pack, remote, project, id: project.id, get runs() { return runs; },
    get db() { return db; }, get runner() { return workflow; },
    restart() { db.close(); db = new CrewDb(dbFile); workflow = runner(); },
    retry(messageId: string, actorId = 'owner') {
      return handleSlash(db, workflow.lanes, { text: '/retry', messageId, actorId, chatId: 'room', rootId: 'thread', runner: workflow });
    },
    pending() {
      return db.raw.prepare("SELECT * FROM doc_delivery_outbox WHERE project_id=? AND status='pending'").get(project.id);
    },
    blocked() {
      return db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='feishu_doc_delivery_blocked'")
        .all(project.id);
    },
  };
}

test('a human edit stops the actual channel retry loop, retains both drafts and survives a restart', async t => {
  const f = await fixture(t);
  assert.equal((await f.runner.resume(f.id)).status, 'waiting_gate');
  f.runner.submitGate(f.id, 'owner', 'reject', { feedback: '补充范围' });
  const binding = () => f.db.raw.prepare('SELECT * FROM feishu_doc_bindings WHERE project_id=?').get(f.id);
  const before = binding();
  f.remote.blocks = [heading('飞书人工稿')];
  f.remote.revision++;
  const priorReads = f.remote.reads;
  const replies: string[] = [];
  let receive!: (message: NormalizedMessage) => Promise<void>;
  const channel = {
    connect: async () => {}, disconnect: async () => {},
    on: (event: string, handler: typeof receive) => { if (event === 'message') receive = handler; return () => {}; },
    send: async (_chat: string, data: { text: string }) => { replies.push(data.text); return { messageId: 'reply' }; },
    rawClient: { im: { message: { reply: async () => ({ code: 0, data: { message_id: 'summary' } }) } } },
    updateCard: async () => {},
  } as unknown as LarkChannel;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const connect = () => {
    const runtimes = new PackRuntimeRegistry(f.db, f.root, () => f.runner, undefined, new Set(['pi']));
    runtimes.seedChannel('room', 'feishu', '测试', f.pack.manifest.id, 1, .1);
    const configuration = new ChannelConfiguration(f.db, runtimes, { allowedChatIds: new Set(['room']), adminUnionIds: new Set() });
    const actions = new BusinessActions(f.db, configuration, runtimes, f.runner.lanes);
    return connectBusinessChannel({ appId: 'app', appSecret: 'synthetic', domain: 'feishu',
      db: f.db, lanes: f.runner.lanes, runner: f.runner, deliveryRetryDelaysMs: { initial: 10, max: 50 },
      runtimes, businessExperience: new BusinessExperience(f.db, actions, runtimes),
      ingress: { allowedGroupChats: new Set(['room']), pack: f.pack, packHash: f.project.pack_hash },
      channelFactory: () => channel });
  };
  const first = await connect();
  try {
    await first.drain();
    for (const id of ['note-a', 'note-b']) {
      t.mock.timers.tick(300_000);
      await first.drain();
      await receive({ messageId: id, rootId: 'thread', chatId: 'room', chatType: 'group', senderId: 'owner-open',
        rawContentType: 'text', content: '补充范围说明', resources: [], mentions: [], mentionAll: false,
        mentionedBot: false, createTime: Date.now(), raw: { sender: { sender_id: { union_id: 'owner' } } } });
      await first.drain();
    }
  } finally { await first.disconnect(); }
  assert.equal(f.remote.reads - priorReads, 1);
  assert.equal(f.db.getProject(f.id)?.status, 'failed');
  assert.equal(f.db.getProject(f.id)?.error_message, 'DOC_DELIVERY_CONFLICT');
  assert.equal(f.db.getProject(f.id)?.current_node_id, 'gate_kickoff');
  assert.equal(f.pending()?.last_error_code, 'FEISHU_DOC_REVISION_CONFLICT');
  assert.equal(f.pending()?.attempts, 1);
  assert.equal(f.pending()?.markdown, '# 本地修订稿');
  assert.equal(f.blocked().length, 1);
  assert.equal(replies.length, 1);
  assert.doesNotMatch(replies[0]!, /自动重试|DOC_DELIVERY/);
  assert.match(replies[0]!, /冲突.*两版/);
  assert.equal(f.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='thread_message'").get()?.n, 2);
  assert.equal((await readArtifactRevision(f.db, f.root, f.id, 'scope_brief', 2))?.content, '# 本地修订稿');
  f.restart();
  const next = await connect();
  try { await next.drain(); } finally { await next.disconnect(); }
  assert.equal((await f.runner.resume(f.id)).status, 'failed');
  await assert.rejects(deliverPendingDocs(f.db, f.id, f.runner.docSink, new AbortController().signal), /DOC_DELIVERY_CONFLICT/);
  assert.equal(f.remote.reads - priorReads, 1);
  assert.equal(f.blocked().length, 1);
  assert.equal(replies.length, 1);
  assert.equal(f.retry('peer', 'peer').resumeProjectId, undefined);
  assert.equal(f.retry('owner').resumeProjectId, f.id);
  await assert.rejects(f.runner.resume(f.id), /DOC_DELIVERY_CONFLICT/);
  assert.equal(f.retry('owner').resumeProjectId, undefined);
  assert.equal(f.remote.reads - priorReads, 2);
  assert.equal(f.remote.writes, 1);
  assert.deepEqual(f.remote.blocks, [heading('飞书人工稿')]);
  assert.deepEqual(binding(), before);
  assert.equal(f.runs, 2);
  assert.equal(f.db.getProject(f.id)?.spent_usd, .02);
});

test('a retained legacy sync marker cannot acknowledge a later human revision', async t => {
  const f = await fixture(t);
  const hash = createHash('sha256').update('# 初稿').digest('hex');
  f.db.raw.prepare(`INSERT INTO feishu_doc_bindings
    (project_id,artifact_id,feishu_doc_id,last_doc_rev_id,last_synced_ver,section_map_json)
    VALUES (?,'scope_brief','bound-doc',1,1,?)`).run(f.id, JSON.stringify({ shared: true, lastHash: hash }));
  f.remote.legacyContent = '人工改稿\nCrewOS-Sync:' + f.id + ':' + hash;
  f.remote.revision++;
  await assert.rejects(f.runner.resume(f.id), /DOC_DELIVERY_CONFLICT/);
  assert.equal(f.pending()?.content_sha256, hash);
  assert.equal(f.db.raw.prepare('SELECT last_doc_rev_id FROM feishu_doc_bindings').get()?.last_doc_rev_id, 1);
  assert.equal(f.remote.writes, 0);
});

test('a transient Docx error recovers on the same publication without a second role charge', async t => {
  const f = await fixture(t);
  f.remote.outages = 1;
  await assert.rejects(f.runner.resume(f.id), /DOC_DELIVERY_PENDING_FEISHU_DOC_GET_503/);
  assert.equal(f.db.getProject(f.id)?.status, 'queued');
  assert.equal(f.pending()?.attempts, 1);
  f.restart();
  assert.equal((await f.runner.resume(f.id)).status, 'waiting_gate');
  assert.equal(f.pending(), undefined);
  assert.equal(f.blocked().length, 0);
  assert.deepEqual([f.runs, f.remote.creates, f.remote.writes], [1, 1, 1]);
  assert.equal(f.db.getProject(f.id)?.spent_usd, .01);
});

test('a revision precondition failure during insertion keeps the pending operation and the human block', async t => {
  const f = await fixture(t);
  f.remote.editDuringInsert = true;
  await assert.rejects(f.runner.resume(f.id), /DOC_DELIVERY_CONFLICT/);
  assert.equal(f.pending()?.last_error_code, 'FEISHU_DOC_REVISION_CONFLICT');
  const state = f.db.raw.prepare('SELECT section_map_json FROM feishu_doc_bindings WHERE project_id=?').get(f.id)!;
  assert.equal(JSON.parse(String(state.section_map_json)).pending.kind, 'initial');
  assert.doesNotMatch(JSON.stringify(f.blocked()), /private response/);
  assert.equal(f.retry('verify').resumeProjectId, f.id);
  await assert.rejects(f.runner.resume(f.id), /DOC_DELIVERY_CONFLICT/);
  assert.equal(f.remote.writes, 1);
  assert.deepEqual(f.remote.blocks, [heading('插入前人工改稿')]);
});

test('repeated acknowledgement failures stop replay without duplicating a successful remote edit', async t => {
  const f = await fixture(t);
  f.db.raw.exec(`CREATE TEMP TRIGGER fail_ack BEFORE UPDATE OF status ON doc_delivery_outbox
    WHEN NEW.status='delivered' BEGIN SELECT RAISE(ABORT, 'isolated ack failure'); END`);
  await assert.rejects(f.runner.resume(f.id), /isolated ack failure/);
  await assert.rejects(f.runner.resume(f.id), /isolated ack failure/);
  await assert.rejects(f.runner.resume(f.id), /DOC_DELIVERY_RETRY_EXHAUSTED/);
  assert.equal(f.db.getProject(f.id)?.status, 'failed');
  assert.equal(f.pending()?.attempts, 3);
  f.restart();
  assert.equal(f.retry('resume').resumeProjectId, f.id);
  assert.equal((await f.runner.resume(f.id)).status, 'waiting_gate');
  assert.deepEqual([f.runs, f.remote.writes], [1, 1]);
});

test('the automatic attempt limit persists, and only an authorized retry can finish delivery', async t => {
  const f = await fixture(t);
  f.remote.outages = 3;
  for (let i = 1; i <= 3; i++) {
    await assert.rejects(f.runner.resume(f.id), i < 3 ? /DOC_DELIVERY_PENDING/ : /DOC_DELIVERY_RETRY_EXHAUSTED/);
    assert.equal(f.pending()?.attempts, i);
    f.restart();
  }
  assert.equal((await f.runner.resume(f.id)).status, 'failed');
  assert.equal(f.db.getProject(f.id)?.error_message, 'DOC_DELIVERY_RETRY_EXHAUSTED');
  assert.equal(f.remote.reads, 3);
  assert.equal(f.blocked().length, 1);
  assert.doesNotMatch(JSON.stringify(f.blocked()), /synthetic private detail/);
  assert.throws(() => f.runner.retryFailed(f.id, 'other'), /RETRY_FORBIDDEN/);
  assert.equal(f.retry('resume').resumeProjectId, f.id);
  f.restart();
  assert.equal((await f.runner.resume(f.id)).status, 'waiting_gate');
  assert.equal(f.retry('resume').resumeProjectId, undefined);
  assert.equal(f.db.getProject(f.id)?.spent_usd, .01);
  assert.deepEqual([f.runs, f.remote.creates, f.remote.writes], [1, 1, 1]);
});

test('an older queued revision conflict is parked before any SDK call and keeps the existing cost guards', async t => {
  const f = await fixture(t);
  f.remote.outages = 1;
  await assert.rejects(f.runner.resume(f.id), /DOC_DELIVERY_PENDING/);
  f.db.raw.prepare("UPDATE doc_delivery_outbox SET last_error_code='FEISHU_DOC_REVISION_CONFLICT' WHERE project_id=?").run(f.id);
  f.restart();
  await assert.rejects(f.runner.resume(f.id), /DOC_DELIVERY_CONFLICT/);
  assert.equal(f.pending()?.attempts, 1);
  assert.equal(f.remote.reads, 1);
  f.db.raw.prepare(`INSERT INTO runtime_attempts
    (attempt_id,project_id,node_id,role_id,runtime_kind,pack_hash,request_key,intent_epoch,owner_instance_id,state,created_at,updated_at)
    VALUES ('unsettled',?,'clarify_scope','coordinator','pi',?,'request',1,'isolated','unknown',?,?)`)
    .run(f.id, f.project.pack_hash, new Date().toISOString(), new Date().toISOString());
  assert.throws(() => f.runner.retryFailed(f.id, 'owner'), /RETRY_RUNTIME_UNSETTLED/);
  f.db.raw.exec("UPDATE runtime_attempts SET state='settled' WHERE attempt_id='unsettled'");
  f.db.raw.prepare('UPDATE projects SET budget_limit_usd=spent_usd WHERE id=?').run(f.id);
  assert.throws(() => f.runner.retryFailed(f.id, 'owner'), /RETRY_BUDGET_EXHAUSTED/);
  assert.equal(f.db.getProject(f.id)?.status, 'failed');
  assert.equal(f.remote.reads, 1);
});
