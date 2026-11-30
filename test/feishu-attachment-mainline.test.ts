import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { zipSync } from 'fflate';
import type { LarkChannel, NormalizedMessage, ResourceDescriptor } from '@larksuiteoapi/node-sdk';
import { CrewDb } from '../apps/server/src/store/db.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';
import { WorkflowRunner, type RoleExecutor } from '../apps/server/src/engine/workflow.js';
import { connectBusinessChannel, messageTextWithoutResources } from '../apps/server/src/gateway/lark-channel.js';
import { IntakeParser } from '../apps/server/src/gateway/intake/intake-parser.js';
import { IntakeError, type AttachmentKind, type ParsedAttachment } from '../apps/server/src/gateway/intake/types.js';
import { RoleDiscussion } from '../apps/server/src/agents/role-discussion.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';

const pdf = Buffer.from('%PDF-1.4\nsynthetic integration fixture');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==', 'base64');
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x07, 0x08, 0x00, 0x01, 0x00, 0x01, 0xff, 0xd9]);
const contentTypes = Buffer.from('<Types/>');
const office = (entry: string) => Buffer.from(zipSync({ '[Content_Types].xml': contentTypes,
  [entry]: Buffer.from('<root/>') }));

function message(messageId: string, content: string, resources: ResourceDescriptor[] = [],
  overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return { messageId, chatId: 'oc_group', chatType: 'group', senderId: 'ou_owner',
    content, rawContentType: resources.length ? 'post' : 'text', resources, mentions: [], mentionAll: false,
    mentionedBot: true, createTime: Date.now(), raw: { sender: { sender_id: { union_id: 'on_owner', open_id: 'ou_owner' } } },
    ...overrides };
}

async function fixture(loader: (messageId: string, resource: ResourceDescriptor, signal: AbortSignal) => Promise<Buffer>,
  beforeSend?: (text: string) => void | Promise<void>, packPath = 'crews/harness-crew',
  replyReport?: (payload: { path: { message_id: string }; data: { content: string; msg_type: string;
    reply_in_thread?: boolean; uuid?: string } }) => Promise<{ code?: number; data?: { message_id?: string } }>) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-mainline-intake-'));
  const db = new CrewDb(path.join(root, 'crewos.sqlite'));
  const pack = await loadCrewPack(path.resolve(packPath));
  const packHash = await hashPack(pack.dir);
  const sent: Array<{ text: string; reply: unknown }> = [];
  let onMessage!: (input: NormalizedMessage) => Promise<void>;
  let parseCalls = 0;
  const parse = async (kind: AttachmentKind): Promise<ParsedAttachment> => {
    parseCalls++;
    return { kind, mimeType: kind === 'pdf' ? 'application/pdf' : 'application/octet-stream',
      markdown: `PARSED_${kind}`, blocks: [{ kind: 'page', locator: { page: 1 }, text: `PARSED_${kind}` }], warnings: [] };
  };
  const intake = new IntakeParser(db, { snapshotRoot: path.join(root, 'data/intake'), parse });
  const seenAtResume: string[] = [];
  const runner = { repoRoot: root, abort: () => {}, resume: async (id: string) => {
    seenAtResume.push(db.projectSourceContext(id));
    db.setProjectState(id, 'done', 'done');
    return db.getProject(id)!;
  } } as unknown as WorkflowRunner;
  const fake = { on: (name: string, handler: typeof onMessage) => { if (name === 'message') onMessage = handler; return () => {}; },
    connect: async () => {}, disconnect: async () => {},
    ...(replyReport ? { rawClient: { im: { message: { reply: replyReport } } } } : {}),
    send: async (_chat: string, input: { text?: string }, reply: unknown) => {
      await beforeSend?.(input.text ?? '');
      sent.push({ text: input.text ?? '', reply }); return { messageId: `om_bot_${sent.length}` };
    } } as unknown as LarkChannel;
  const connect = (roleDiscussion?: RoleDiscussion) => connectBusinessChannel({ appId: 'cli_test', appSecret: 'secret', domain: 'feishu',
    db, lanes: new Lanes(), runner, intake, resourceLoader: loader,
    ...(roleDiscussion ? { roleDiscussion } : {}),
    ingress: { allowedGroupChats: new Set(['oc_group']), pack, packHash },
    channelFactory: (() => fake) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel });
  return { root, db, pack, packHash, sent, connect, receive: (input: NormalizedMessage) => onMessage(input),
    seenAtResume, get parseCalls() { return parseCalls; } };
}

test('root demand ACK precedes PDF download and first workflow node sees the parsed source', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let downloads = 0;
  const h = await fixture(async (_id, resource) => {
    downloads++;
    if (resource.fileKey === 'file_word') return office('word/document.xml');
    if (resource.fileKey === 'file_sheet') return office('xl/workbook.xml');
    assert.equal(resource.fileKey, 'file_pdf'); entered(); await held; return pdf;
  });
  const connection = await h.connect();
  try {
    const resource: ResourceDescriptor = { type: 'file', fileKey: 'file_pdf', fileName: 'brief.pdf' };
    const root = message('om_root', '请做活动范围 <file key="file_pdf" name="brief.pdf"/>', [resource]);
    assert.equal(messageTextWithoutResources(root), '请做活动范围');
    await h.receive(root);
    await started;
    assert.match(h.sent[0]!.text, /已接收.*附件处理中/);
    assert.equal(h.seenAtResume.length, 0);
    release();
    await connection.drain();
    const project = h.db.getProjectByThread('oc_group', 'om_root')!;
    assert.equal(project.demand_raw, '请做活动范围');
    assert.equal(project.status, 'done');
    assert.equal(downloads, 1);
    assert.match(h.seenAtResume[0]!, /\[ref:src_/);
    assert.match(h.seenAtResume[0]!, /PARSED_pdf/);
    assert.ok(h.sent.some((item) => item.text.includes('brief.pdf：已解析')));
    assert.equal(h.db.raw.prepare("SELECT count(*) AS n FROM source_ledger WHERE project_id=? AND status='ready'").get(project.id)!.n, 1);
    const replies = h.sent.length;
    await h.receive(root);
    await connection.drain();
    assert.equal(downloads, 1);
    assert.equal(h.sent.length, replies);
    assert.equal(h.db.raw.prepare('SELECT count(*) AS n FROM source_ledger').get()!.n, 1);
    const docx: ResourceDescriptor = { type: 'file', fileKey: 'file_word', fileName: 'scope.docx' };
    const xlsx: ResourceDescriptor = { type: 'file', fileKey: 'file_sheet', fileName: 'budget.xlsx' };
    const topic = message('om_topic', '<file key="file_word"/><file key="file_sheet"/>', [docx, xlsx],
      { rootId: 'om_root', mentionedBot: false });
    await h.receive(topic);
    await connection.drain();
    assert.equal(h.db.raw.prepare('SELECT count(*) AS n FROM source_ledger WHERE project_id=?').get(project.id)!.n, 3);
    assert.equal(h.parseCalls, 3);
    assert.equal(h.db.raw.prepare("SELECT count(*) AS n FROM source_ledger WHERE status='ready'").get()!.n, 3);
    assert.ok(h.sent.some((item) => item.text.includes('scope.docx：已解析') && item.text.includes('budget.xlsx：已解析')));
    assert.equal(h.db.getProject(project.id)?.status, 'done');
    const topicReplies = h.sent.length;
    await h.receive(topic);
    await connection.drain();
    assert.equal(h.sent.length, topicReplies);
    assert.equal(downloads, 3);
  } finally { await connection.disconnect(); h.db.close(); }
});

test('terminal attachment report retries after restart with one UUID and no new download or parse', async () => {
  let downloads = 0;
  const attempts: Array<{ root: string; uuid: string | undefined; text: string; inThread: boolean | undefined }> = [];
  const accepted = new Map<string, string>();
  const h = await fixture(async (_id, resource) => {
    downloads++;
    return resource.fileKey === 'good_pdf' ? pdf : Buffer.from('not-a-document');
  }, undefined, 'crews/harness-crew', async (payload) => {
    attempts.push({ root: payload.path.message_id, uuid: payload.data.uuid,
      text: JSON.parse(payload.data.content).text as string, inThread: payload.data.reply_in_thread });
    assert.ok(payload.data.uuid);
    accepted.set(payload.data.uuid!, accepted.get(payload.data.uuid!) ?? 'om_report_once');
    if (attempts.length === 1) throw new Error('SIMULATED_REPORT_SEND_TIMEOUT');
    return { code: 0, data: { message_id: accepted.get(payload.data.uuid!) } };
  });
  const input = message('om_report_root', '请按附件整理范围 <file key="good_pdf"/><file key="bad_file"/>', [
    { type: 'file', fileKey: 'good_pdf', fileName: 'good.pdf' },
    { type: 'file', fileKey: 'bad_file', fileName: 'bad.bin' },
  ]);
  const first = await h.connect();
  try {
    await h.receive(input);
    await first.drain();
    assert.equal(downloads, 2);
    assert.equal(h.parseCalls, 1);
    assert.equal(attempts.length, 1);
    assert.equal(h.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='attachment_reported'").get()!.n, 0);
    assert.equal(h.db.raw.prepare("SELECT count(*) AS n FROM source_ledger WHERE status IN ('ready','failed')").get()!.n, 2);
    await first.disconnect();

    const restarted = await h.connect();
    try {
      await restarted.drain();
      assert.equal(downloads, 2);
      assert.equal(h.parseCalls, 1);
      assert.equal(attempts.length, 2);
      assert.equal(attempts[0]!.root, 'om_report_root');
      assert.equal(attempts[0]!.inThread, true);
      assert.match(attempts[0]!.uuid ?? '', /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
      assert.deepEqual(attempts[1], attempts[0]);
      assert.equal(accepted.size, 1);
      assert.match(attempts[1]!.text, /good.pdf：已解析/);
      assert.match(attempts[1]!.text, /bad.bin：未能解析/);
      assert.equal(h.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='attachment_reported'").get()!.n, 1);
      await h.receive(input);
      await restarted.drain();
      assert.equal(attempts.length, 2);
      assert.equal(downloads, 2);
    } finally { await restarted.disconnect(); }
  } finally { h.db.close(); }
});

test('root ACK commits every pending attachment before a simulated send crash; restart parses before resume', async () => {
  let failAck = true;
  let downloads = 0;
  let h!: Awaited<ReturnType<typeof fixture>>;
  h = await fixture(async () => { downloads++; return pdf; }, (text) => {
    if (!failAck || !text.includes('已接收')) return;
    failAck = false;
    const project = h.db.getProjectByThread('oc_group', 'om_crash')!;
    assert.equal(project.status, 'queued');
    assert.equal(h.db.raw.prepare("SELECT count(*) AS n FROM source_ledger WHERE project_id=? AND status='pending'")
      .get(project.id)!.n, 2);
    throw new Error('SIMULATED_ACK_TRANSPORT_CRASH');
  });
  const first = await h.connect();
  try {
    await h.receive(message('om_crash', '请做范围 <file key="a"/><file key="b"/>', [
      { type: 'file', fileKey: 'a', fileName: 'a.pdf' },
      { type: 'file', fileKey: 'b', fileName: 'b.pdf' },
    ]));
    assert.equal(downloads, 0);
    await first.disconnect();
    const restarted = await h.connect();
    try {
      await restarted.drain();
      assert.equal(downloads, 2);
      assert.equal(h.db.raw.prepare("SELECT count(*) AS n FROM source_ledger WHERE status='ready'").get()!.n, 2);
      assert.equal([...h.seenAtResume[0]!.matchAll(/\[ref:src_/g)].length, 2);
    } finally { await restarted.disconnect(); }
  } finally { h.db.close(); }
});

for (const mode of ['topic #role', 'root /ask'] as const) {
  test(`${mode} with an attachment ACKs, parses, then answers from that source`, async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let answered!: () => void;
    const replySent = new Promise<void>((resolve) => { answered = resolve; });
    let modelCalls = 0;
    const h = await fixture(async () => { entered(); await held; return pdf; },
      (text) => { if (text.includes('MODEL_ANSWER')) answered(); }, 'crews/mvp-brief-spec-crew');
    const project = h.db.createProject({ title: '角色附件问答', demand: '角色附件问答', chatId: 'oc_group', rootId: 'om_root',
      ownerId: 'on_owner', packId: h.pack.manifest.id, packVersion: h.pack.manifest.version,
      packHash: h.packHash, entryNodeId: h.pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: .5 });
    h.db.setProjectState(project.id, 'done', 'done');
    const discussion = new RoleDiscussion(h.db, { baseUrl: 'https://opencode.ai/inference/go/anthropic', apiKey: 'test',
      model: 'gpt-6-luna', repoRoot: h.root, execute: async (_profile, turns) => {
        modelCalls++;
        const context = turns.map((turn) => turn.content).join('\n');
        assert.match(context, /\[ref:src_.*PARSED_pdf/s);
        return { text: 'MODEL_ANSWER', inputTokens: 100, outputTokens: 20,
          cacheReadTokens: 0, model: 'gpt-6-luna', estimatedCostUsd: .0001 };
      } });
    const connection = await h.connect(discussion);
    try {
      const content = mode === 'topic #role'
        ? '#协调官 请根据附件回答 <file key="role_pdf"/>'
        : `/ask ${h.db.projectCode(project.id)} 协调官 请根据附件回答 <file key="role_pdf"/>`;
      const input = message('om_role_attachment', content,
        [{ type: 'file', fileKey: 'role_pdf', fileName: 'role.pdf' }],
        mode === 'topic #role' ? { rootId: 'om_root', mentionedBot: false } : { mentionedBot: false });
      await h.receive(input);
      await started;
      assert.match(h.sent[0]!.text, /附件处理中/);
      assert.equal(modelCalls, 0);
      release();
      await replySent;
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(modelCalls, 1);
      assert.ok(h.sent.findIndex((item) => item.text.includes('role.pdf：已解析'))
        < h.sent.findIndex((item) => item.text.includes('MODEL_ANSWER')));
      const replies = h.sent.length;
      await h.receive(input);
      await connection.drain();
      assert.equal(h.sent.length, replies);
    } finally { await connection.disconnect(); h.db.close(); }
  });
}

test('role question and source survive shutdown just after ACK and resume one answer', async () => {
  let downloads = 0;
  let modelCalls = 0;
  let first!: { stopAccepting(): void; disconnect(): Promise<void> };
  const h = await fixture(async () => { downloads++; return pdf; }, (text) => {
    if (text.includes('附件处理中，完成后回答')) first.stopAccepting();
  }, 'crews/mvp-brief-spec-crew');
  const project = h.db.createProject({ title: '恢复角色问题', demand: '恢复角色问题', chatId: 'oc_group', rootId: 'om_root',
    ownerId: 'on_owner', packId: h.pack.manifest.id, packVersion: h.pack.manifest.version,
    packHash: h.packHash, entryNodeId: h.pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: .5 });
  h.db.setProjectState(project.id, 'done', 'done');
  const discussion = new RoleDiscussion(h.db, { baseUrl: 'https://opencode.ai/inference/go/anthropic', apiKey: 'test',
    model: 'gpt-6-luna', repoRoot: h.root, execute: async (_profile, turns) => {
      modelCalls++;
      assert.match(turns.map((turn) => turn.content).join('\n'), /\[ref:src_.*PARSED_pdf/s);
      return { text: 'RECOVERED_ANSWER', inputTokens: 100, outputTokens: 20,
        cacheReadTokens: 0, model: 'gpt-6-luna', estimatedCostUsd: .0001 };
    } });
  const input = message('om_role_recover', '/ask P-0001 协调官 请读附件 <file key="role_pdf"/>',
    [{ type: 'file', fileKey: 'role_pdf', fileName: 'role.pdf' }], { mentionedBot: false });
  first = await h.connect(discussion);
  try {
    await h.receive(input);
    await first.disconnect();
    assert.equal(downloads, 0);
    assert.equal(modelCalls, 0);
    assert.equal(h.db.raw.prepare("SELECT count(*) AS n FROM source_ledger WHERE project_id=? AND status='pending'").get(project.id)!.n, 1);
    assert.equal(h.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='role_attachment_intent'").get(project.id)!.n, 1);
    // Simulate the additional crash window after the question was journaled but before the model returned.
    h.db.emitEvent(project.id, 'role_chat_question', { messageId: input.messageId, roleId: 'coordinator',
      text: '请读附件', actorUnionId: 'on_owner' }, `role-chat:${input.messageId}`);
    const restarted = await h.connect(discussion);
    try {
      await restarted.drain();
      assert.equal(downloads, 1);
      assert.equal(modelCalls, 1);
      const answer = h.sent.find((item) => item.text.includes('RECOVERED_ANSWER'))!;
      assert.deepEqual(answer.reply, { replyTo: input.messageId, replyInThread: false });
      assert.equal(h.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='role_attachment_delivered'").get(project.id)!.n, 1);
      await h.receive(input);
      await restarted.drain();
      assert.equal(modelCalls, 1);
      assert.equal(h.sent.filter((item) => item.text.includes('RECOVERED_ANSWER')).length, 1);
    } finally { await restarted.disconnect(); }
  } finally { h.db.close(); }
});

test('saved role answer retries an ambiguous Feishu reply without a second model charge', async () => {
  let modelCalls = 0;
  const sends: Array<{ uuid: string; text: string; root: string; inThread: boolean | undefined }> = [];
  const accepted = new Map<string, string>();
  const h = await fixture(async () => pdf, undefined, 'crews/mvp-brief-spec-crew', async (payload) => {
    const uuid = payload.data.uuid!;
    const text = (JSON.parse(payload.data.content) as { text: string }).text;
    sends.push({ uuid, text, root: payload.path.message_id, inThread: payload.data.reply_in_thread });
    accepted.set(uuid, accepted.get(uuid) ?? `om_saved_${accepted.size + 1}`);
    if (text.includes('SAVED_ANSWER') && sends.filter((item) => item.text.includes('SAVED_ANSWER')).length === 1) {
      throw new Error('SIMULATED_REPLY_TIMEOUT_AFTER_ACCEPT');
    }
    return { code: 0, data: { message_id: accepted.get(uuid) } };
  });
  const project = h.db.createProject({ title: '回帖重试', demand: '回帖重试', chatId: 'oc_group', rootId: 'om_root',
    ownerId: 'on_owner', packId: h.pack.manifest.id, packVersion: h.pack.manifest.version,
    packHash: h.packHash, entryNodeId: h.pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: .5 });
  h.db.setProjectState(project.id, 'done', 'done');
  const discussion = new RoleDiscussion(h.db, { baseUrl: 'https://opencode.ai/inference/go/anthropic', apiKey: 'test',
    model: 'gpt-6-luna', repoRoot: h.root, execute: async () => {
      modelCalls++;
      return { text: 'SAVED_ANSWER', inputTokens: 100, outputTokens: 20,
        cacheReadTokens: 0, model: 'gpt-6-luna', estimatedCostUsd: .0001 };
    } });
  const input = message('om_role_saved', '#协调官 请读附件 <file key="role_pdf"/>',
    [{ type: 'file', fileKey: 'role_pdf', fileName: 'role.pdf' }],
    { rootId: 'om_root', mentionedBot: false });
  const first = await h.connect(discussion);
  try {
    await h.receive(input);
    await first.drain();
    assert.equal(modelCalls, 1);
    assert.equal(h.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='role_attachment_result'").get(project.id)!.n, 1);
    assert.equal(h.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='role_attachment_delivered'").get(project.id)!.n, 0);
    await first.disconnect();
    const restarted = await h.connect(discussion);
    try {
      await restarted.drain();
      const answers = sends.filter((item) => item.text.includes('SAVED_ANSWER'));
      assert.equal(answers.length, 2);
      assert.deepEqual(answers[1], answers[0]);
      assert.equal(answers[0]!.root, 'om_root');
      assert.equal(answers[0]!.inThread, true);
      assert.equal(accepted.size, 2); // one attachment summary and one role answer
      assert.equal(modelCalls, 1);
      assert.equal(h.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='role_chat_usage'").get(project.id)!.n, 1);
      assert.equal(h.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='role_attachment_delivered'").get(project.id)!.n, 1);
    } finally { await restarted.disconnect(); }
  } finally { h.db.close(); }
});

test('remote role call with no committed usage never auto-reissues after restart', async () => {
  let remoteCalls = 0;
  const h = await fixture(async () => pdf, undefined, 'crews/mvp-brief-spec-crew');
  const project = h.db.createProject({ title: '未知远端结果', demand: '未知远端结果', chatId: 'oc_group', rootId: 'om_root',
    ownerId: 'on_owner', packId: h.pack.manifest.id, packVersion: h.pack.manifest.version,
    packHash: h.packHash, entryNodeId: h.pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: .5 });
  h.db.setProjectState(project.id, 'done', 'done');
  const discussion = new RoleDiscussion(h.db, { baseUrl: 'https://opencode.ai/inference/go/anthropic', apiKey: 'test',
    model: 'gpt-6-luna', repoRoot: h.root, execute: async () => {
      remoteCalls++;
      assert.equal(h.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='role_chat_attempt_started'").get(project.id)!.n, 1);
      throw new Error('SIMULATED_PROCESS_LOST_AFTER_REMOTE_ACCEPT');
    } });
  const input = { project, pack: h.pack, roleId: 'coordinator', question: '根据附件回答',
    messageId: 'om_unknown_role', actorUnionId: 'on_owner', replayExistingQuestion: true };
  try {
    await assert.rejects(() => discussion.ask(input), /CHAT_REMOTE_OUTCOME_UNKNOWN/);
    assert.equal(remoteCalls, 1);
    assert.equal(h.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='role_chat_usage'").get(project.id)!.n, 0);
    await assert.rejects(() => discussion.ask(input), /CHAT_REMOTE_OUTCOME_UNKNOWN/);
    assert.equal(remoteCalls, 1);
    const intake = new IntakeParser(h.db, { snapshotRoot: path.join(h.root, 'data/intake'), parse: async () => ({
      kind: 'pdf', mimeType: 'application/pdf', markdown: 'PARSED_pdf',
      blocks: [{ kind: 'page', locator: { page: 1 }, text: 'PARSED_pdf' }], warnings: [],
    }) });
    await intake.ingest({ projectId: project.id, messageId: input.messageId,
      resourceKey: 'role_pdf', fileName: 'role.pdf', resourceType: 'file', bytes: pdf });
    h.db.emitEvent(project.id, 'role_attachment_intent', { messageId: input.messageId, roleId: input.roleId,
      question: input.question, actorUnionId: input.actorUnionId, replyTo: 'om_root', replyInThread: true },
    `role-attachment-intent:${project.id}:${input.messageId}`);
    const restarted = await h.connect(discussion);
    try {
      await restarted.drain();
      assert.equal(remoteCalls, 1);
      assert.ok(h.sent.some((item) => item.text.includes('模型调用结果不确定') && item.reply &&
        (item.reply as { replyTo?: string }).replyTo === 'om_root'));
      assert.equal(h.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='role_attachment_delivered'").get(project.id)!.n, 1);
    } finally { await restarted.disconnect(); }
  } finally { h.db.close(); }
});

test('two attachment questions in one project answer in order without a chat collision', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const firstModelStarted = new Promise<void>((resolve) => { entered = resolve; });
  let modelCalls = 0;
  const h = await fixture(async () => pdf, undefined, 'crews/mvp-brief-spec-crew');
  const project = h.db.createProject({ title: '两条附件提问', demand: '两条附件提问', chatId: 'oc_group', rootId: 'om_root',
    ownerId: 'on_owner', packId: h.pack.manifest.id, packVersion: h.pack.manifest.version,
    packHash: h.packHash, entryNodeId: h.pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: .5 });
  h.db.setProjectState(project.id, 'done', 'done');
  const discussion = new RoleDiscussion(h.db, { baseUrl: 'https://opencode.ai/inference/go/anthropic', apiKey: 'test',
    model: 'gpt-6-luna', repoRoot: h.root, execute: async () => {
      modelCalls++;
      if (modelCalls === 1) { entered(); await held; }
      return { text: `ORDERED_ANSWER_${modelCalls}`, inputTokens: 100, outputTokens: 20,
        cacheReadTokens: 0, model: 'gpt-6-luna', estimatedCostUsd: .0001 };
    } });
  const connection = await h.connect(discussion);
  try {
    await h.receive(message('om_first_role', '#协调官 第一份 <file key="one"/>',
      [{ type: 'file', fileKey: 'one', fileName: 'one.pdf' }], { rootId: 'om_root', mentionedBot: false }));
    await firstModelStarted;
    await h.receive(message('om_second_role', '#协调官 第二份 <file key="two"/>',
      [{ type: 'file', fileKey: 'two', fileName: 'two.pdf' }], { rootId: 'om_root', mentionedBot: false }));
    release();
    await connection.drain();
    assert.equal(modelCalls, 2);
    const answers = h.sent.filter((item) => item.text.includes('ORDERED_ANSWER_'));
    assert.equal(answers.length, 2);
    assert.match(answers[0]!.text, /ORDERED_ANSWER_1/);
    assert.match(answers[1]!.text, /ORDERED_ANSWER_2/);
    assert.equal(h.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='role_attachment_delivered'").get(project.id)!.n, 2);
    assert.ok(!h.sent.some((item) => item.text.includes('已有一条角色讨论')));
  } finally { release(); await connection.disconnect(); h.db.close(); }
});

test('attachment question waits for an earlier plain role discussion instead of closing early', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const firstModelStarted = new Promise<void>((resolve) => { entered = resolve; });
  let modelCalls = 0;
  const h = await fixture(async () => pdf, undefined, 'crews/mvp-brief-spec-crew');
  const project = h.db.createProject({ title: '等待讨论', demand: '等待讨论', chatId: 'oc_group', rootId: 'om_root',
    ownerId: 'on_owner', packId: h.pack.manifest.id, packVersion: h.pack.manifest.version,
    packHash: h.packHash, entryNodeId: h.pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: .5 });
  h.db.setProjectState(project.id, 'done', 'done');
  const discussion = new RoleDiscussion(h.db, { baseUrl: 'https://opencode.ai/inference/go/anthropic', apiKey: 'test',
    model: 'gpt-6-luna', repoRoot: h.root, execute: async () => {
      modelCalls++;
      if (modelCalls === 1) { entered(); await held; }
      return { text: `MIXED_ANSWER_${modelCalls}`, inputTokens: 100, outputTokens: 20,
        cacheReadTokens: 0, model: 'gpt-6-luna', estimatedCostUsd: .0001 };
    } });
  const connection = await h.connect(discussion);
  try {
    const plain = h.receive(message('om_plain_role', '#协调官 先回答这个问题', [],
      { rootId: 'om_root', mentionedBot: false }));
    await firstModelStarted;
    await h.receive(message('om_attachment_after_plain', '#协调官 再回答附件 <file key="later"/>',
      [{ type: 'file', fileKey: 'later', fileName: 'later.pdf' }], { rootId: 'om_root', mentionedBot: false }));
    release();
    await plain;
    await connection.drain();
    assert.equal(modelCalls, 2);
    assert.equal(h.sent.filter((item) => item.text.includes('MIXED_ANSWER_')).length, 2);
    assert.equal(h.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='role_attachment_delivered'").get(project.id)!.n, 1);
    assert.ok(!h.sent.some((item) => item.text.includes('已有一条角色讨论')));
  } finally { release(); await connection.disconnect(); h.db.close(); }
});

test('failed same-message attachment does not let a role answer without its source', async () => {
  const h = await fixture(async () => { throw new IntakeError('INTAKE_RESOURCE_MISSING'); });
  const project = h.db.createProject({ title: '失败附件提问', demand: '失败附件提问', chatId: 'oc_group', rootId: 'om_root',
    ownerId: 'on_owner', packId: h.pack.manifest.id, packVersion: h.pack.manifest.version,
    packHash: h.packHash, entryNodeId: h.pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: .5 });
  h.db.setProjectState(project.id, 'done', 'done');
  let modelCalls = 0;
  const discussion = { ask: async () => { modelCalls++; return 'UNSAFE_ANSWER'; } } as unknown as RoleDiscussion;
  const connection = await h.connect(discussion);
  try {
    await h.receive(message('om_failed_ask', '#coordinator 请读附件 <file key="missing"/>',
      [{ type: 'file', fileKey: 'missing', fileName: 'missing.pdf' }],
      { rootId: 'om_root', mentionedBot: false }));
    await connection.drain();
    assert.equal(modelCalls, 0);
    assert.ok(h.sent.some((item) => item.text.includes('角色没有依据附件作答')));
    assert.ok(!h.sent.some((item) => item.text.includes('UNSAFE_ANSWER')));
  } finally { await connection.disconnect(); h.db.close(); }
});

test('pure root image cannot create a project; known topic image records needs_vision without invented content', async () => {
  let downloads = 0;
  const h = await fixture(async (_id, resource) => { downloads++; return resource.fileKey === 'jpeg_key' ? jpeg : png; });
  const connection = await h.connect();
  try {
    const image: ResourceDescriptor = { type: 'image', fileKey: 'img_key' };
    const pure = message('om_pure', '![image](img_key)', [image], { rawContentType: 'image' });
    await h.receive(pure);
    assert.equal(h.db.raw.prepare('SELECT count(*) AS n FROM projects').get()!.n, 0);
    assert.equal(downloads, 0);
    assert.match(h.sent[0]!.text, /纯附件不会自动立项/);
    const project = h.db.createProject({ title: '有文字的项目', demand: '有文字的项目', chatId: 'oc_group', rootId: 'om_root',
      ownerId: 'on_owner', packId: h.pack.manifest.id, packVersion: h.pack.manifest.version,
      packHash: h.packHash, entryNodeId: h.pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: .5 });
    h.db.setProjectState(project.id, 'gate_scope_confirm', 'waiting_gate');
    await h.receive({ ...pure, messageId: 'om_orphan', rootId: 'unknown' });
    await h.receive({ ...pure, messageId: 'om_foreign', chatId: 'foreign', rootId: 'om_root' });
    assert.equal(downloads, 0);
    await h.receive({ ...pure, messageId: 'om_topic_image', rootId: 'om_root', mentionedBot: false });
    await connection.drain();
    assert.equal(downloads, 1);
    const row = h.db.raw.prepare('SELECT status,resource_type,original_name FROM source_ledger WHERE project_id=?').get(project.id)!;
    assert.equal(row.status, 'needs_vision');
    assert.equal(row.resource_type, 'image');
    assert.equal(row.original_name, 'image');
    assert.equal(h.db.projectSourceContext(project.id), '');
    assert.ok(h.sent.some((item) => item.text.includes('图片内容未纳入分析')));
    assert.ok(!h.sent.some((item) => item.text.includes('img_key')));
    await h.receive({ ...pure, messageId: 'om_topic_jpeg', rootId: 'om_root', mentionedBot: false,
      content: '![image](jpeg_key)', resources: [{ type: 'image', fileKey: 'jpeg_key' }] });
    await connection.drain();
    assert.equal(h.db.raw.prepare("SELECT count(*) AS n FROM source_ledger WHERE project_id=? AND detected_mime='image/jpeg' AND status='needs_vision'").get(project.id)!.n, 1);
  } finally { await connection.disconnect(); h.db.close(); }
});

test('/stop cancels an in-flight Feishu resource and never schedules its first node', async () => {
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let aborted = false;
  const h = await fixture(async (_id, _resource, signal) => {
    entered();
    return new Promise<Buffer>((_resolve, reject) => {
      signal.addEventListener('abort', () => { aborted = true; reject(new IntakeError('INTAKE_CANCELLED')); }, { once: true });
    });
  });
  const connection = await h.connect();
  try {
    await h.receive(message('om_root', '请做范围 <file key="file_pdf"/>',
      [{ type: 'file', fileKey: 'file_pdf', fileName: 'brief.pdf' }]));
    await started;
    await h.receive(message('om_stop', '/stop P-0001', [], { mentionedBot: false }));
    await connection.drain();
    const project = h.db.getProjectByThread('oc_group', 'om_root')!;
    assert.equal(project.status, 'stopped');
    assert.equal(aborted, true);
    assert.equal(h.seenAtResume.length, 0);
    assert.equal(h.db.raw.prepare('SELECT status FROM source_ledger WHERE project_id=?').get(project.id)!.status, 'cancelled');
    assert.ok(!h.sent.some((item) => item.text.includes('brief.pdf：已解析')));
  } finally { await connection.disconnect(); h.db.close(); }
});

test('startup retries a pending source before resuming its queued project', async () => {
  const h = await fixture(async () => pdf);
  const project = h.db.createProject({ title: '待恢复附件', demand: '待恢复附件', chatId: 'oc_group', rootId: 'om_root',
    ownerId: 'on_owner', packId: h.pack.manifest.id, packVersion: h.pack.manifest.version,
    packHash: h.packHash, entryNodeId: h.pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: .5 });
  h.db.raw.prepare(`INSERT INTO source_ledger
    (source_id,project_id,kind,locator,content_sha256,snapshot_path,fetched_at,message_id,resource_key,resource_type,
     original_name,status,locator_json,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    'src_pending', project.id, 'attachment', 'feishu:om_root:file_pdf', '', '', new Date().toISOString(),
    'om_root', 'file_pdf', 'file', 'brief.pdf', 'pending', '[]', new Date().toISOString());
  const connection = await h.connect();
  try {
    await connection.drain();
    assert.equal(h.db.raw.prepare("SELECT status FROM source_ledger WHERE source_id='src_pending'").get()!.status, 'ready');
    assert.match(h.seenAtResume[0]!, /\[ref:src_pending\]/);
    assert.equal(h.db.getProject(project.id)?.status, 'done');
  } finally { await connection.disconnect(); h.db.close(); }
});

test('startup queues more than 100 pending message groups before any project resumes', async () => {
  const h = await fixture(async () => pdf);
  const insert = h.db.raw.prepare(`INSERT INTO source_ledger
    (source_id,project_id,kind,locator,content_sha256,snapshot_path,fetched_at,message_id,resource_key,resource_type,
     resource_index,original_name,status,locator_json,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (let index = 0; index < 101; index++) {
    const messageId = `om_recovery_${index}`;
    const project = h.db.createProject({ title: messageId, demand: '恢复附件', chatId: 'oc_group', rootId: messageId,
      ownerId: 'on_owner', packId: h.pack.manifest.id, packVersion: h.pack.manifest.version,
      packHash: h.packHash, entryNodeId: h.pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: .5 });
    const now = new Date().toISOString();
    insert.run(`src_recovery_${index}`, project.id, 'attachment', `feishu:${messageId}:file`, '', '', now,
      messageId, 'file', 'file', 0, `${index}.pdf`, 'pending', '[]', now);
  }
  const connection = await h.connect();
  try {
    await connection.drain();
    assert.equal(h.seenAtResume.length, 101);
    assert.ok(h.seenAtResume.every((context) => context.includes('[ref:src_recovery_')));
    assert.equal(h.db.raw.prepare("SELECT count(*) AS n FROM source_ledger WHERE status='ready'").get()!.n, 101);
  } finally { await connection.disconnect(); h.db.close(); }
});

test('Office resources reach the parser with their detected types', async () => {
  const types: AttachmentKind[] = [];
  const bytes: Record<string, Buffer> = { word: office('word/document.xml'), sheet: office('xl/workbook.xml') };
  const h = await fixture(async (_id, resource) => bytes[resource.fileKey]!);
  const connection = await h.connect();
  try {
    const project = h.db.createProject({ title: 'Office', demand: 'Office', chatId: 'oc_group', rootId: 'om_root',
      ownerId: 'on_owner', packId: h.pack.manifest.id, packVersion: h.pack.manifest.version,
      packHash: h.packHash, entryNodeId: h.pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: .5 });
    h.db.setProjectState(project.id, 'done', 'done');
    const topic = message('om_office', '<file key="word"/><file key="sheet"/>', [
      { type: 'file', fileKey: 'word', fileName: 'scope.docx' },
      { type: 'file', fileKey: 'sheet', fileName: 'budget.xlsx' },
    ], { rootId: 'om_root', mentionedBot: false });
    await h.receive(topic);
    await connection.drain();
    for (const row of h.db.raw.prepare('SELECT detected_mime,status FROM source_ledger ORDER BY original_name').all() as
      Array<{ detected_mime: string; status: string }>) {
      assert.equal(row.status, 'ready');
      types.push(row.detected_mime.includes('spreadsheet') ? 'xlsx' : 'docx');
    }
    assert.deepEqual(types, ['xlsx', 'docx']);
  } finally { await connection.disconnect(); h.db.close(); }
});

test('SDK-shaped post media without file_name accepts only verified document bytes', async () => {
  const bytes: Record<string, Buffer> = {
    pdf, word: office('word/document.xml'), sheet: office('xl/workbook.xml'), unknown: Buffer.from('not-a-document'),
  };
  const h = await fixture(async (_id, resource) => bytes[resource.fileKey]!);
  const connection = await h.connect();
  try {
    const resources: ResourceDescriptor[] = Object.keys(bytes).map((fileKey) => ({ type: 'file', fileKey }));
    const post = message('om_post_media',
      `请整理材料 ${resources.map((resource) => `<file key="${resource.fileKey}"/>`).join(' ')}`, resources,
      { rawContentType: 'post' });
    assert.equal(messageTextWithoutResources(post), '请整理材料');
    await h.receive(post);
    await connection.drain();
    const project = h.db.getProjectByThread('oc_group', 'om_post_media')!;
    assert.equal(project.demand_raw, '请整理材料');
    const ledger = h.db.raw.prepare(`SELECT resource_key,original_name,detected_mime,status,error_code
      FROM source_ledger WHERE project_id=? ORDER BY resource_index`).all(project.id) as Array<{
      resource_key: string; original_name: string; detected_mime: string | null; status: string; error_code: string | null;
    }>;
    assert.deepEqual(ledger.map((row) => [row.resource_key, row.original_name, row.status]), [
      ['pdf', 'unnamed', 'ready'], ['word', 'unnamed', 'ready'],
      ['sheet', 'unnamed', 'ready'], ['unknown', 'unnamed', 'failed'],
    ]);
    assert.deepEqual(ledger.slice(0, 3).map((row) => row.detected_mime), [
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ]);
    assert.equal(ledger[3]!.error_code, 'INTAKE_UNSUPPORTED_TYPE');
    assert.equal(h.parseCalls, 3);
  } finally { await connection.disconnect(); h.db.close(); }
});

test('one message caps downloads at eight and records extra resources as isolated failures', async () => {
  let downloads = 0;
  const h = await fixture(async () => { downloads++; return pdf; });
  const project = h.db.createProject({ title: '数量限制', demand: '数量限制', chatId: 'oc_group', rootId: 'om_root',
    ownerId: 'on_owner', packId: h.pack.manifest.id, packVersion: h.pack.manifest.version,
    packHash: h.packHash, entryNodeId: h.pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: .5 });
  h.db.setProjectState(project.id, 'done', 'done');
  const connection = await h.connect();
  try {
    const resources: ResourceDescriptor[] = Array.from({ length: 9 }, (_, index) =>
      ({ type: 'file', fileKey: `key_${index}`, fileName: `item-${index}.pdf` }));
    await h.receive(message('om_nine', resources.map((item) => `<file key="${item.fileKey}"/>`).join(''), resources,
      { rootId: 'om_root', mentionedBot: false }));
    await connection.drain();
    assert.equal(downloads, 8);
    assert.equal(h.db.raw.prepare('SELECT count(*) AS n FROM source_ledger WHERE project_id=?').get(project.id)!.n, 9);
    assert.equal(h.db.raw.prepare("SELECT count(*) AS n FROM source_ledger WHERE project_id=? AND status='failed' AND error_code='INTAKE_RESOURCE_COUNT_LIMIT'").get(project.id)!.n, 1);
    assert.ok(h.sent.some((item) => item.text.includes('另有 1 项超出单条消息上限')));
  } finally { await connection.disconnect(); h.db.close(); }
});

test('completed role discussion receives only this project parsed source with a stable reference', async () => {
  const h = await fixture(async () => pdf);
  const pack = await loadCrewPack(path.resolve('crews/mvp-brief-spec-crew'));
  const pinnedHash = await hashPack(pack.dir);
  const create = (rootId: string) => h.db.createProject({ title: rootId, demand: '讨论附件', chatId: 'oc_group',
    rootId, ownerId: 'on_owner', packId: pack.manifest.id, packVersion: pack.manifest.version,
    packHash: pinnedHash, entryNodeId: pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: .5 });
  const project = create('om_role');
  const other = create('om_other');
  const intake = new IntakeParser(h.db, { snapshotRoot: path.join(h.root, 'data/intake'), parse: async (_kind, bytes) => {
    const content = bytes.includes(Buffer.from('other secret')) ? 'OTHER_PROJECT_SECRET' : '本项目附件结论：可用合成名单。';
    return { kind: 'pdf', mimeType: 'application/pdf', markdown: content,
      blocks: [{ kind: 'page', locator: { page: 1 }, text: content }], warnings: [] };
  } });
  const source = await intake.ingest({ projectId: project.id, messageId: 'om_pdf', resourceKey: 'k_pdf',
    fileName: 'scope.pdf', bytes: pdf });
  await intake.ingest({ projectId: other.id, messageId: 'om_other_pdf', resourceKey: 'k_other',
    fileName: 'private.pdf', bytes: Buffer.from('%PDF-1.4\nother secret') });
  h.db.setProjectState(project.id, 'done', 'done');
  const discussion = new RoleDiscussion(h.db, { baseUrl: 'https://opencode.ai/inference/go/anthropic', apiKey: 'test',
    model: 'gpt-6-luna', repoRoot: h.root, execute: async (_profile, turns) => {
      const context = turns.map((turn) => turn.content).join('\n');
      assert.match(context, new RegExp(`\\[ref:${source.sourceId}\\]`));
      assert.match(context, /本项目附件结论/);
      assert.doesNotMatch(context, /OTHER_PROJECT_SECRET|private\.pdf/);
      return { text: '已引用当前项目附件。', inputTokens: 100, outputTokens: 20,
        cacheReadTokens: 0, model: 'gpt-6-luna', estimatedCostUsd: .0001 };
    } });
  try {
    await discussion.ask({ project: h.db.getProject(project.id)!, pack, roleId: 'coordinator',
      question: '附件怎么说？', messageId: 'om_ask', actorUnionId: 'on_owner' });
  } finally { h.db.close(); }
});

test('a newly ready source invalidates an old workflow checkpoint without changing source-free lineage', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-source-lineage-'));
  const db = new CrewDb(path.join(root, 'test.sqlite'));
  const pack = await loadCrewPack(path.resolve('crews/harness-crew'));
  const project = db.createProject({ title: '来源血缘', demand: '来源血缘', chatId: 'oc_group', rootId: 'om_root',
    ownerId: 'on_owner', packId: pack.manifest.id, packVersion: pack.manifest.version,
    packHash: await hashPack(pack.dir), entryNodeId: pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: .5 });
  let calls = 0;
  const executor = { execute: async () => {
    calls++;
    return { costUsd: 0, artifacts: { scope_brief: `第 ${calls} 次范围` } };
  } } as RoleExecutor;
  const runner = new WorkflowRunner(db, root, pack, executor);
  try {
    await runner.resume(project.id);
    assert.equal(calls, 1);
    const original = db.raw.prepare('SELECT input_lineage_sha FROM step_checkpoints WHERE project_id=?').get(project.id)!.input_lineage_sha;
    db.setProjectState(project.id, pack.workflow.entry, 'queued');
    await runner.resume(project.id);
    assert.equal(calls, 1);
    assert.equal(db.raw.prepare('SELECT input_lineage_sha FROM step_checkpoints WHERE project_id=?').get(project.id)!.input_lineage_sha, original);
    db.raw.prepare(`INSERT INTO source_ledger (source_id,project_id,kind,locator,content_sha256,snapshot_path,fetched_at,
      status,cache_key,detected_mime) VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      'src_new', project.id, 'attachment', 'feishu:om_pdf:k_pdf', 'sha-new', '/private/snapshot',
      new Date().toISOString(), 'ready', 'parser-version-1', 'application/pdf');
    db.setProjectState(project.id, pack.workflow.entry, 'queued');
    await runner.resume(project.id);
    assert.equal(calls, 2);
    assert.notEqual(db.raw.prepare('SELECT input_lineage_sha FROM step_checkpoints WHERE project_id=?').get(project.id)!.input_lineage_sha, original);
  } finally { db.close(); }
});
