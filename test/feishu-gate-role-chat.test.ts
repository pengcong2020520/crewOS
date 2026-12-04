import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CardActionEvent, LarkChannel, NormalizedMessage } from '@larksuiteoapi/node-sdk';
import { CrewDb } from '../apps/server/src/store/db.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';
import type { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { FeishuGateCards, renderGateCard, loadRoleVisual } from '../apps/server/src/gateway/feishu-gate-cards.js';
import { FeishuRoleImages } from '../apps/server/src/gateway/feishu-role-images.js';
import { RoleDiscussion, parseRoleChat, resolveRole } from '../apps/server/src/agents/role-discussion.js';
import { connectBusinessChannel } from '../apps/server/src/gateway/lark-channel.js';
import { handleSlash } from '../apps/server/src/gateway/slash.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-card-role-'));
  const db = new CrewDb(path.join(root, 'test.sqlite'));
  const pack = await loadCrewPack(path.resolve('crews/mvp-brief-spec-crew'));
  const project = db.createProject({ title: 'Synthetic scope', demand: 'Synthetic volunteer sign-up page', chatId: 'oc_group',
    rootId: 'om_root', ownerId: 'on_owner', packId: pack.manifest.id, packVersion: pack.manifest.version,
    packHash: await hashPack(pack.dir), entryNodeId: pack.workflow.entry, budgetLimitUsd: 2.5, stepLimitUsd: 0.45 });
  db.setProjectState(project.id, 'gate_kickoff', 'waiting_gate');
  db.saveCheckpoint(project.id, 'clarify_scope', 'synthetic-lineage', 'coordinator', 'messages-tool-use', 0, 1);
  const briefDir = path.join(root, 'workspace', project.id, 'artifacts', 'brief');
  await mkdir(briefDir, { recursive: true });
  await writeFile(path.join(briefDir, 'questions.json'), JSON.stringify([
    { id: 'Q1', question: '是否只用合成数据？', options: [{ key: 'A', label: '是' }, { key: 'B', label: '否' }], default_option: 'A' },
  ]));
  return { root, db, pack, project: db.getProject(project.id)! };
}

function action(messageId: string, token: string, projectId: string, overrides: Partial<CardActionEvent> = {}): CardActionEvent {
  return { messageId, chatId: 'oc_group', operator: { openId: 'ou_owner' },
    action: { tag: 'button', value: { action: 'crewos_gate', decision: 'approve', projectId, nodeId: 'gate_kickoff', token } },
    raw: { operator: { open_id: 'ou_owner' }, action: { form_value: { Q1: 'A' } } }, ...overrides };
}

test('existing SQLite projects gain the card pointer on startup', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-card-migration-'));
  const file = path.join(root, 'test.sqlite');
  new CrewDb(file).close();
  const old = new DatabaseSync(file);
  old.exec('ALTER TABLE projects DROP COLUMN active_card_token');
  old.exec('ALTER TABLE feishu_gate_cards DROP COLUMN close_state');
  old.exec('ALTER TABLE feishu_gate_cards DROP COLUMN close_decision');
  old.exec('ALTER TABLE feishu_gate_cards DROP COLUMN close_attempts');
  old.close();
  const migrated = new CrewDb(file);
  try {
    assert.ok((migrated.raw.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>).some((column) => column.name === 'active_card_token'));
    const cardColumns = (migrated.raw.prepare('PRAGMA table_info(feishu_gate_cards)').all() as Array<{ name: string }>).map((column) => column.name);
    assert.ok(['close_state', 'close_decision', 'close_attempts'].every((column) => cardColumns.includes(column)));
  } finally { migrated.close(); }
});

test('project short numbers survive restart and address the same project as UUIDs', async () => {
  const { db, root, pack, project } = await fixture();
  const code = db.projectCode(project.id);
  assert.equal(code, 'P-0001');
  assert.equal(db.resolveProjectRef(code)?.id, project.id);
  assert.equal(db.resolveProjectRef(project.id)?.id, project.id);
  const budget = handleSlash(db, new Lanes(), { text: `/budget ${code}`, chatId: 'oc_group', actorId: 'on_owner' });
  assert.match(budget.text!, /P-0001｜Synthetic scope/);
  assert.doesNotMatch(budget.text!, new RegExp(project.id));
  const overview = handleSlash(db, new Lanes(), { text: '/status', chatId: 'oc_group', actorId: 'on_owner' });
  assert.match(overview.text!, /P-0001｜Synthetic scope/);
  assert.doesNotMatch(overview.text!, new RegExp(project.id));
  db.close();
  const dbPath = path.join(root, 'test.sqlite');
  for (let restart = 0; restart < 3; restart++) {
    const reopened = new CrewDb(dbPath);
    assert.equal(reopened.projectCode(project.id), code);
    reopened.close();
  }
  const reopened = new CrewDb(dbPath);
  try {
    const originalInput = { title: 'Synthetic scope', demand: 'Synthetic volunteer sign-up page', chatId: 'oc_group',
      rootId: 'om_root', ownerId: 'on_owner', packId: pack.manifest.id, packVersion: pack.manifest.version,
      packHash: project.pack_hash, entryNodeId: pack.workflow.entry, budgetLimitUsd: 2.5, stepLimitUsd: 0.45 };
    for (let repeat = 0; repeat < 3; repeat++) {
      assert.equal(reopened.createProject(originalInput).id, project.id);
    }
    const next = reopened.createProject({ ...originalInput, title: 'Second project', rootId: 'om_second' });
    assert.equal(reopened.projectCode(next.id), 'P-0002');
    assert.equal(reopened.projectCode(project.id), code);
  }
  finally { reopened.close(); }
});

test('Card JSON 2.0 uses pinned role identity, one form submission and recommended choice', async () => {
  const { db, pack, project } = await fixture();
  try {
    const visual = await loadRoleVisual(pack, 'coordinator');
    assert.match(visual.name, /苏明/);
    const card = renderGateCard({ project, projectLabel: db.projectLabel(project), summary: '范围待确认', visual, token: 'token', questions: [
      { id: 'Q1', question: '选择口径', options: [{ key: 'A', label: '推荐' }, { key: 'B', label: '另一种' }], default_option: 'A' },
    ] }) as { schema: string; header: { title: { content: string } }; body: { elements: Array<Record<string, unknown>> } };
    assert.equal(card.schema, '2.0');
    assert.match(card.header.title.content, /总协调官/);
    assert.ok(card.header.title.content.startsWith(db.projectCode(project.id)));
    assert.doesNotMatch(String(card.body.elements[0]?.content), new RegExp(project.id));
    const form = card.body.elements.find((item) => item.tag === 'form') as { elements: Array<Record<string, unknown>> };
    assert.ok(form);
    assert.equal((form.elements.find((item) => item.tag === 'select_static') as { initial_index: number }).initial_index, 1);
    assert.equal((form.elements.find((item) => item.tag === 'button') as { form_action_type: string }).form_action_type, 'submit');
    const compact = renderGateCard({ project, projectLabel: db.projectLabel(project),
      summary: `${db.projectLabel(project)}：范围书待确认。\n${'具体范围。'.repeat(100)}\n澄清题：Q1?\n确认：/approve ${db.projectCode(project.id)} Q1=A`,
      visual, token: 'token', questions: [{ id: 'Q1', question: '选择口径',
        options: [{ key: 'A', label: '推荐' }, { key: 'B', label: '另一种' }], default_option: 'A' }] }) as
      { body: { elements: Array<{ content?: string }> } };
    assert.ok(compact.body.elements[0]!.content!.length < 320);
    assert.doesNotMatch(compact.body.elements[0]!.content!, /\/approve|澄清题：/);
    const delivery = renderGateCard({ project, projectLabel: db.projectLabel(project), summary: '审计已通过',
      visual, token: 'token', questions: [], finalReview: true, stageLabel: '验收最终交付',
      documentLinks: [{ label: '方案', url: 'https://feishu.cn/docx/example' }] });
    assert.match(JSON.stringify(delivery), /验收最终交付.*总协调官/);
    assert.match(JSON.stringify(delivery), /查看文档不会确认或推进流程/);
    assert.match(JSON.stringify(delivery), /确认交付/);
    assert.match(JSON.stringify(delivery), /\/reject 具体修改意见/);
    assert.throws(() => renderGateCard({ project, projectLabel: db.projectLabel(project), summary: '', visual, token: 'x', questions: Array(4).fill({ id: 'x', question: 'x', options: [{ key: 'A', label: 'A' }], default_option: 'A' }) }), /GATE_CARD_QUESTIONS_INVALID/);
  } finally { db.close(); }
});

test('role portraits upload once per app and domain and use the declared pinned asset', async () => {
  const { db, pack } = await fixture();
  let uploads = 0;
  const client = { im: { image: { create: async ({ data }: { data: { image_type: string; image: Buffer } }) => {
    assert.equal(data.image_type, 'message');
    assert.ok(data.image.byteLength > 1000);
    uploads++;
    return { image_key: 'img_avatar' };
  } } } } as unknown as ConstructorParameters<typeof FeishuRoleImages>[3];
  try {
    const visual = await loadRoleVisual(pack, 'coordinator');
    const images = new FeishuRoleImages(db, 'cli_test', 'feishu', client);
    assert.equal(await images.forRole(pack, visual), 'img_avatar');
    assert.equal(await images.forRole(pack, visual), 'img_avatar');
    assert.equal(uploads, 1);
    const otherDomain = new FeishuRoleImages(db, 'cli_test', 'lark', client);
    assert.equal(await otherDomain.forRole(pack, visual), 'img_avatar');
    assert.equal(uploads, 2);
  } finally { db.close(); }
});

test('gate card binds one thread and rejects mismatched, stale and repeated callbacks', async () => {
  const { db, root, pack, project } = await fixture();
  const cards = new FeishuGateCards(db, 'cli_test', root);
  cards.rememberIdentity('ou_owner', 'on_owner');
  const sent: Array<{ chatId: string; card: object; reply: object }> = [];
  const updated: string[] = [];
  const channel = { send: async (chatId: string, input: { card: object }, reply: object) => {
    sent.push({ chatId, card: input.card, reply }); return { messageId: 'om_card' };
  }, updateCard: async (messageId: string) => { updated.push(messageId); } } as unknown as Pick<LarkChannel, 'send' | 'updateCard'>;
  const decisions: Array<{ decision: string; answers: Record<string, string> }> = [];
  const runner = { submitGate: (id: string, actor: string, decision: string, answers: Record<string, string>) => {
    assert.equal(id, project.id); assert.equal(actor, 'on_owner');
    if (decision === 'approve' && answers.Q1 !== 'A') throw new Error('GATE_ANSWERS_REQUIRED:Q1=A');
    decisions.push({ decision, answers });
    db.setProjectState(id, 'design_contract', 'queued');
    return db.getProject(id)!;
  } } as unknown as WorkflowRunner;
  try {
    await assert.rejects(cards.publish(project.id, pack, 'scope', channel, { replyTo: 'om_other', replyInThread: true }), /GATE_CARD_THREAD_MISMATCH/);
    assert.equal(await cards.publish(project.id, pack, '真实范围书摘录', channel, { replyTo: 'om_root', replyInThread: true }), 'sent');
    assert.deepEqual(sent[0]?.reply, { replyTo: 'om_root', replyInThread: true });
    assert.equal(sent[0]?.chatId, 'oc_group');
    assert.equal(await cards.publish(project.id, pack, '', channel, { replyTo: 'om_root', replyInThread: true }), 'existing');
    const row = db.raw.prepare('SELECT card_token FROM feishu_gate_cards WHERE project_id=?').get(project.id) as { card_token: string };
    const click = action('om_card', row.card_token, project.id);
    assert.equal(cards.handle(action('om_card', 'wrong-token', project.id), runner).reason, 'CARD_STALE_OR_MISMATCH');
    assert.equal(cards.handle({ ...click, chatId: 'oc_wrong' }, runner).reason, 'CARD_STALE_OR_MISMATCH');
    assert.equal(cards.handle({ ...click, messageId: 'om_wrong' }, runner).reason, 'CARD_STALE_OR_MISMATCH');
    assert.equal(cards.handle({ ...click, operator: { openId: 'ou_other' }, raw: { action: { form_value: { Q1: 'A' } } } }, runner).reason, 'CARD_FORBIDDEN');
    assert.equal(cards.handle({ ...click, raw: { operator: { union_id: 'on_other' }, action: { form_value: { Q1: 'A' } } } }, runner).reason, 'CARD_IDENTITY_CONFLICT');
    assert.equal(cards.handle({ ...click, raw: { action: { form_value: { Q1: 'C' } } } }, runner).reason, 'GATE_ANSWERS_REQUIRED:Q1=A');
    assert.equal(db.raw.prepare('SELECT state FROM feishu_gate_cards WHERE card_token=?').get(row.card_token)!.state, 'open');
    assert.equal(db.getProject(project.id)?.status, 'waiting_gate');
    db.raw.prepare('UPDATE feishu_gate_cards SET issued_at=? WHERE card_token=?')
      .run(new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString(), row.card_token);
    assert.equal(cards.handle(click, runner).reason, 'CARD_EXPIRED');
    db.raw.prepare('UPDATE feishu_gate_cards SET issued_at=? WHERE card_token=?').run(new Date().toISOString(), row.card_token);
    assert.equal(decisions.length, 0);
    assert.equal(cards.handle(click, runner).accepted, true);
    assert.equal(db.raw.prepare('SELECT close_state FROM feishu_gate_cards WHERE card_token=?').get(row.card_token)!.close_state, 'pending');
    assert.equal(await cards.closeUsedCard(row.card_token, channel), true);
    assert.deepEqual(decisions, [{ decision: 'approve', answers: { Q1: 'A' } }]);
    assert.equal(cards.handle(click, runner).reason, 'CARD_ALREADY_DECIDED');
    assert.equal(db.raw.prepare("SELECT state FROM feishu_gate_cards WHERE project_id=?").get(project.id)!.state, 'used');
    assert.equal(db.raw.prepare('SELECT close_state FROM feishu_gate_cards WHERE card_token=?').get(row.card_token)!.close_state, 'applied');
    assert.deepEqual(updated, ['om_card']);
  } finally { db.close(); }
});

test('failed card close is audited and reconciled on startup without replaying the gate', async () => {
  const { db, root, pack, project } = await fixture();
  const cards = new FeishuGateCards(db, 'cli_test', root);
  cards.rememberIdentity('ou_owner', 'on_owner');
  const sender = { send: async () => ({ messageId: 'om_card' }) } as unknown as Pick<LarkChannel, 'send'>;
  let decisions = 0;
  const runner = { submitGate: (id: string) => {
    decisions++;
    db.setProjectState(id, 'design_contract', 'queued');
  } } as unknown as WorkflowRunner;
  try {
    assert.equal(await cards.publish(project.id, pack, '范围待确认', sender, { replyTo: 'om_root', replyInThread: true }), 'sent');
    const row = db.raw.prepare('SELECT card_token FROM feishu_gate_cards WHERE project_id=?').get(project.id) as { card_token: string };
    const click = action('om_card', row.card_token, project.id);
    assert.equal(cards.handle(click, runner).accepted, true);
    const failure = { updateCard: async () => { throw new Error('REMOTE_TIMEOUT'); } } as unknown as Pick<LarkChannel, 'updateCard'>;
    assert.equal(await cards.closeUsedCard(row.card_token, failure), false);
    const failed = db.raw.prepare('SELECT close_state,close_attempts FROM feishu_gate_cards WHERE card_token=?').get(row.card_token);
    assert.equal(failed?.close_state, 'failed');
    assert.equal(failed?.close_attempts, 1);
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='gate_card_close_failed'").get(project.id)!.n, 1);
    db.raw.prepare('UPDATE feishu_gate_cards SET issued_at=? WHERE card_token=?')
      .run(new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString(), row.card_token);
    let updates = 0;
    const good = { updateCard: async (messageId: string) => { assert.equal(messageId, 'om_card'); updates++; } } as
      unknown as Pick<LarkChannel, 'updateCard'>;
    const restarted = new FeishuGateCards(db, 'cli_test', root);
    await restarted.reconcileClosures(good, new Set(['oc_group']));
    assert.equal(updates, 1);
    const applied = db.raw.prepare('SELECT close_state,close_attempts FROM feishu_gate_cards WHERE card_token=?').get(row.card_token);
    assert.equal(applied?.close_state, 'applied');
    assert.equal(applied?.close_attempts, 2);
    assert.equal(restarted.handle(click, runner).reason, 'CARD_ALREADY_DECIDED');
    assert.equal(decisions, 1);
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='gate_card_closed'").get(project.id)!.n, 1);
  } finally { db.close(); }
});

test('role discussion refuses an exhausted budget before calling the model', async () => {
  const { db, pack, project } = await fixture();
  let calls = 0;
  const discussion = new RoleDiscussion(db, { baseUrl: 'https://opencode.ai/inference/go/anthropic', apiKey: 'test', model: 'gpt-6-luna',
    execute: async () => { calls++; throw new Error('UNREACHABLE'); } });
  try {
    db.raw.prepare('UPDATE projects SET budget_limit_usd=0 WHERE id=?').run(project.id);
    await assert.rejects(discussion.ask({ project, pack, roleId: 'coordinator', question: '还有多少预算？',
      messageId: 'om_no_budget', actorUnionId: 'on_owner' }), /CHAT_BUDGET_LIMIT/);
    assert.equal(calls, 0);
  } finally { db.close(); }
});

test('ambiguous card send cannot create a second card after restart', async () => {
  const { db, root, pack, project } = await fixture();
  const first = new FeishuGateCards(db, 'cli_test', root);
  const channel = { send: async () => { throw new Error('SEND_TIMEOUT'); } } as unknown as Pick<LarkChannel, 'send'>;
  try {
    await assert.rejects(first.publish(project.id, pack, 'scope', channel, { replyTo: 'om_root', replyInThread: true }), /SEND_TIMEOUT/);
    const restarted = new FeishuGateCards(db, 'cli_test', root);
    assert.equal(await restarted.publish(project.id, pack, 'scope', channel, { replyTo: 'om_root', replyInThread: true }), 'ambiguous');
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM feishu_gate_cards').get()!.n, 1);
  } finally { db.close(); }
});

test('an ambiguous card is rebound only after an exact read-only thread match', async () => {
  const { db, root, pack, project } = await fixture();
  const cards = new FeishuGateCards(db, 'cli_test', root);
  let sentCard: object | undefined;
  let sends = 0;
  const first = { send: async (_chat: string, input: { card: object }) => {
    sentCard = input.card; sends++; throw new Error('SEND_TIMEOUT');
  } } as unknown as Pick<LarkChannel, 'send'>;
  try {
    await assert.rejects(cards.publish(project.id, pack, 'scope', first, { replyTo: 'om_root', replyInThread: true }), /SEND_TIMEOUT/);
    let listedApp = 'cli_other';
    const recovered = { send: first.send, rawClient: { im: { message: {
      get: async () => ({ code: 0, data: { items: [{ message_id: 'om_root', chat_id: 'oc_group', thread_id: 'ot_thread' }] } }),
      list: async ({ params }: { params: { container_id_type: string; container_id: string; card_msg_content_type: string } }) => {
        assert.equal(params.container_id_type, 'thread');
        assert.equal(params.container_id, 'ot_thread');
        assert.equal(params.card_msg_content_type, 'user_card_content');
        return { code: 0, data: { has_more: false,
      items: [{ message_id: 'om_remote_card', root_id: 'om_root', chat_id: 'oc_group', msg_type: 'interactive',
        sender: { id: listedApp, id_type: 'app_id', sender_type: 'app' },
        body: { content: JSON.stringify(sentCard) } }],
    } };
      },
    } } } } as unknown as Pick<LarkChannel, 'send' | 'rawClient'>;
    assert.equal(await cards.publish(project.id, pack, 'scope', recovered, { replyTo: 'om_root', replyInThread: true }), 'ambiguous');
    listedApp = 'cli_test';
    assert.equal(await cards.publish(project.id, pack, 'scope', recovered, { replyTo: 'om_root', replyInThread: true }), 'existing');
    assert.equal(sends, 1);
    const rebound = db.raw.prepare('SELECT state,message_id FROM feishu_gate_cards WHERE project_id=?').get(project.id);
    assert.equal(rebound?.state, 'open');
    assert.equal(rebound?.message_id, 'om_remote_card');
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='gate_card_reconciled'").get(project.id)!.n, 1);
  } finally { db.close(); }
});

test('role discussion routes explicit role and records priced read-only reply', async () => {
  const { db, pack, project } = await fixture();
  const discussion = new RoleDiscussion(db, { baseUrl: 'https://opencode.ai/inference/go/anthropic', apiKey: 'test', model: 'gpt-6-luna',
    execute: async (profile, turns) => {
      assert.equal(profile.role.id, 'spec-architect');
      assert.match(turns.at(-1)!.content, /怎么定义验收/);
      return { text: '先写可验证的验收条件。', inputTokens: 100, outputTokens: 30, cacheReadTokens: 0,
        model: 'gpt-6-luna', estimatedCostUsd: 0.0001 };
    } });
  try {
    assert.deepEqual(parseRoleChat(`#架构师 怎么定义验收？`), { role: '架构师', question: '怎么定义验收？' });
    assert.deepEqual(parseRoleChat(`/ask ${project.id} 架构师 怎么定义验收？`), { projectId: project.id, role: '架构师', question: '怎么定义验收？' });
    assert.deepEqual(parseRoleChat(`/ask ${db.projectCode(project.id)} 架构师 怎么定义验收？`),
      { projectId: db.projectCode(project.id), role: '架构师', question: '怎么定义验收？' });
    assert.equal(resolveRole(pack, '架构师'), 'spec-architect');
    const reply = await discussion.ask({ project, pack, roleId: 'spec-architect', question: '怎么定义验收？',
      messageId: 'om_ask', actorUnionId: 'on_owner' });
    assert.match(reply, /林深.*讨论/);
    assert.match(reply, /可验证的验收条件/);
    assert.equal(db.getProject(project.id)?.spent_usd, 0.0001);
    assert.deepEqual(db.modelUsage(project.id), { inputTokens: 100, outputTokens: 30, replies: 1 });
    await assert.rejects(discussion.ask({ project, pack, roleId: 'spec-architect', question: '怎么定义验收？',
      messageId: 'om_ask', actorUnionId: 'on_owner' }), /CHAT_DUPLICATE_MESSAGE/);
  } finally { db.close(); }
});

test('role discussion adds only its own Wiki search hit as low-trust user context with an audit receipt', async () => {
  const { db, pack, project } = await fixture();
  const discussion = new RoleDiscussion(db, { baseUrl: 'https://opencode.ai/inference/go/anthropic', apiKey: 'test', model: 'gpt-6-luna',
    execute: async (profile, turns) => {
      assert.equal(profile.role.id, 'coordinator');
      const joined = turns.map(turn => turn.content).join('\n');
      assert.match(joined, /wiki:[a-f0-9]{64} wiki\/WIKI.md:/);
      assert.match(joined, /范围防膨胀/);
      assert.doesNotMatch(joined, /spec-architect\/wiki/);
      return { text: '先明确边界。', inputTokens: 40, outputTokens: 20, cacheReadTokens: 0,
        model: 'gpt-6-luna', estimatedCostUsd: .0001 };
    } });
  try {
    await discussion.ask({ project, pack, roleId: 'coordinator', question: '范围防膨胀怎么做？',
      messageId: 'om_wiki_ask', actorUnionId: 'on_owner' });
    const row = db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='role_chat_wiki_lookup'")
      .get(project.id) as { payload_json: string };
    const audit = JSON.parse(row.payload_json);
    assert.equal(audit.roleId, 'coordinator');
    assert.equal(audit.packHash, project.pack_hash);
    assert.match(audit.hits[0].refId, /^wiki:[a-f0-9]{64}$/);
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM source_ledger WHERE project_id=?').get(project.id)!.n, 0);
  } finally { db.close(); }
});

test('completed role discussion sees approved B and published authorized artifacts without private scratch', async () => {
  const { db, root, pack, project } = await fixture();
  const artifactRoot = path.join(root, 'workspace', project.id, 'artifacts');
  await writeFile(path.join(artifactRoot, 'brief/scope-brief.md'), '范围初稿：名单导出待负责人决定。');
  await mkdir(path.join(artifactRoot, 'specs'), { recursive: true });
  await writeFile(path.join(artifactRoot, 'specs/system-contract.md'), '最终契约：include_roster_export=B，包含合成名单 CSV。');
  const scratch = path.join(root, 'workspace', project.id, 'roles/coordinator/scratch');
  await mkdir(scratch, { recursive: true });
  await writeFile(path.join(scratch, 'private.md'), 'PRIVATE_COORDINATOR_SCRATCH');
  db.saveCheckpoint(project.id, 'design_contract', 'lineage', 'spec-architect', 'messages-tool-use', 0, 1);
  db.emitEvent(project.id, 'gate_decision', { nodeId: 'gate_kickoff', decision: 'approve', answers: { include_roster_export: 'B' } });
  db.emitEvent(project.id, 'gate_decision', { nodeId: 'gate_release_accept', decision: 'approve', answers: {} });
  db.setProjectState(project.id, 'done', 'done');
  let calls = 0;
  const discussion = new RoleDiscussion(db, { baseUrl: 'https://opencode.ai/inference/go/anthropic', apiKey: 'test', model: 'gpt-6-luna', repoRoot: root,
    execute: async (_profile, turns) => {
      calls++;
      const context = turns.map((turn) => turn.content).join('\n');
      assert.match(context, /项目当前状态：done/);
      assert.match(context, /include_roster_export":"B"/);
      assert.match(context, /范围初稿：名单导出待负责人决定/);
      assert.match(context, /最终契约：include_roster_export=B/);
      assert.doesNotMatch(context, /PRIVATE_COORDINATOR_SCRATCH/);
      return { text: '负责人已选择 B，纳入合成名单导出。', inputTokens: 200, outputTokens: 30,
        cacheReadTokens: 0, model: 'gpt-6-luna', estimatedCostUsd: 0.0001 };
    } });
  try {
    const answer = await discussion.ask({ project, pack, roleId: 'spec-architect',
      question: '导出是否纳入第一版？', messageId: 'om_done_ask', actorUnionId: 'on_owner' });
    assert.match(answer, /已选择 B/);
    assert.equal(db.getProject(project.id)?.status, 'done');
    assert.equal(calls, 1);
    db.setProjectState(project.id, 'done', 'stopped');
    await assert.rejects(discussion.ask({ project, pack, roleId: 'spec-architect',
      question: '还能继续吗？', messageId: 'om_stopped_ask', actorUnionId: 'on_owner' }), /CHAT_PROJECT_CLOSED/);
    assert.equal(calls, 1);
  } finally { db.close(); }
});

test('role discussion cannot read another role published artifact outside its declared directories', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-discussion-fence-'));
  const db = new CrewDb(path.join(root, 'test.sqlite'));
  const pack = await loadCrewPack(path.resolve('crews/mvp-fullstack-crew'));
  const project = db.createProject({ title: '隔离测试', demand: '只讨论已发布契约', chatId: 'oc_group',
    rootId: 'om_root', ownerId: 'on_owner', packId: pack.manifest.id, packVersion: pack.manifest.version,
    packHash: await hashPack(pack.dir), entryNodeId: pack.workflow.entry, budgetLimitUsd: 2.5, stepLimitUsd: 0.45 });
  const artifacts = path.join(root, 'workspace', project.id, 'artifacts');
  await mkdir(path.join(artifacts, 'specs'), { recursive: true });
  await mkdir(path.join(artifacts, 'app'), { recursive: true });
  await writeFile(path.join(artifacts, 'specs/system-contract.md'), 'ARCHITECT_OWN_SPEC');
  await writeFile(path.join(artifacts, 'app/server.mjs'), 'BUILDER_PRIVATE_SOURCE');
  db.saveCheckpoint(project.id, 'design_contract', 'plan', 'spec-architect', 'messages-tool-use', 0, 1);
  db.saveCheckpoint(project.id, 'implement_app', 'build', 'fullstack-builder', 'messages-tool-use', 0, 1);
  db.setProjectState(project.id, 'done', 'done');
  const discussion = new RoleDiscussion(db, { baseUrl: 'https://opencode.ai/inference/go/anthropic', apiKey: 'test',
    model: 'gpt-6-luna', repoRoot: root, execute: async (_profile, turns) => {
      const context = turns.map((turn) => turn.content).join('\n');
      assert.match(context, /ARCHITECT_OWN_SPEC/);
      assert.doesNotMatch(context, /BUILDER_PRIVATE_SOURCE/);
      return { text: '已发布契约可供讨论。', inputTokens: 100, outputTokens: 30,
        cacheReadTokens: 0, model: 'gpt-6-luna', estimatedCostUsd: 0.0001 };
    } });
  try {
    await discussion.ask({ project, pack, roleId: 'spec-architect', question: '目前有什么契约？',
      messageId: 'om_question', actorUnionId: 'on_owner' });
  } finally { db.close(); }
});

test('completed documentation role sees its own published handbook within the four-artifact cap', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-discussion-priority-'));
  const db = new CrewDb(path.join(root, 'test.sqlite'));
  const pack = await loadCrewPack(path.resolve('crews/mvp-fullstack-crew'));
  const project = db.createProject({ title: '交付讨论', demand: '讨论已交付内容', chatId: 'oc_group',
    rootId: 'om_root', ownerId: 'on_owner', packId: pack.manifest.id, packVersion: pack.manifest.version,
    packHash: await hashPack(pack.dir), entryNodeId: pack.workflow.entry, budgetLimitUsd: 2.5, stepLimitUsd: 0.45 });
  const artifacts = path.join(root, 'workspace', project.id, 'artifacts');
  for (const artifact of pack.manifest.artifacts) {
    const file = path.join(artifacts, artifact.path);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, artifact.id === 'delivery_handbook' ? 'OWN_PUBLISHED_HANDBOOK' : `OTHER_${artifact.id}`);
  }
  for (const node of pack.workflow.nodes.filter((item) => item.outputs?.length)) {
    db.saveCheckpoint(project.id, node.id, 'lineage', node.role!, 'messages-tool-use', 0, 1);
  }
  db.setProjectState(project.id, 'done', 'done');
  const discussion = new RoleDiscussion(db, { baseUrl: 'https://opencode.ai/inference/go/anthropic', apiKey: 'test',
    model: 'gpt-6-luna', repoRoot: root, execute: async (_profile, turns) => {
      const context = turns.map((turn) => turn.content).join('\n');
      assert.match(context, /OWN_PUBLISHED_HANDBOOK/);
      assert.ok((context.match(/已发布的授权产物 /g) ?? []).length <= 4);
      return { text: '交付手册已发布。', inputTokens: 100, outputTokens: 30,
        cacheReadTokens: 0, model: 'gpt-6-luna', estimatedCostUsd: 0.0001 };
    } });
  try {
    await discussion.ask({ project, pack, roleId: 'docs-growth-specialist', question: '手册写了什么？',
      messageId: 'om_handbook_ask', actorUnionId: 'on_owner' });
  } finally { db.close(); }
});

test('role discussion abort suppresses late answer', async () => {
  const { db, pack, project } = await fixture();
  let started!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const discussion = new RoleDiscussion(db, { baseUrl: 'https://opencode.ai/inference/go/anthropic', apiKey: 'test', model: 'gpt-6-luna',
    execute: async (_profile, _turns, options) => {
      started();
      await new Promise<void>((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('CHAT_ABORTED')), { once: true }));
      throw new Error('UNREACHABLE');
    } });
  try {
    const answer = discussion.ask({ project, pack, roleId: 'coordinator', question: '在做什么？',
      messageId: 'om_abort', actorUnionId: 'on_owner' });
    await entered;
    db.setProjectState(project.id, 'gate_kickoff', 'stopped');
    assert.equal(discussion.isActive(project.id), true);
    const drained = discussion.abortAndDrain(project.id);
    await assert.rejects(answer, /CHAT_ABORTED/);
    await drained;
    assert.equal(discussion.isActive(project.id), false);
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='role_chat_reply'").get(project.id)!.n, 0);
  } finally { db.close(); }
});

test('channel sends the gate card in the project thread and routes an authenticated click', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-gate-channel-'));
  const db = new CrewDb(path.join(root, 'test.sqlite'));
  const pack = await loadCrewPack(path.resolve('crews/mvp-brief-spec-crew'));
  const packHash = await hashPack(pack.dir);
  const handlers = new Map<string, (event: never) => unknown>();
  const sent: Array<{ input: { text?: string; card?: object }; reply: unknown; messageId: string }> = [];
  const fake = { on: (name: string, handler: (event: never) => unknown) => { handlers.set(name, handler); return () => {}; },
    connect: async () => {}, disconnect: async () => {},
    send: async (_chat: string, input: { text?: string; card?: object }, reply: unknown) => {
      const messageId = `om_bot_${sent.length + 1}`;
      sent.push({ input, reply, messageId }); return { messageId };
    }, updateCard: async () => {},
  } as unknown as LarkChannel;
  const runner = { repoRoot: root, resume: async (id: string) => {
    const dir = path.join(root, 'workspace', id, 'artifacts', 'brief');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'scope-brief.md'), 'Synthetic scope');
    await writeFile(path.join(dir, 'questions.json'), JSON.stringify([{ id: 'Q1', question: '口径？',
      options: [{ key: 'A', label: '推荐' }, { key: 'B', label: '备选' }], default_option: 'A' }]));
    db.saveCheckpoint(id, 'clarify_scope', 'lineage', 'coordinator', 'messages-tool-use', 0.001, 1);
    db.emitEvent(id, 'agent_tool_call', { nodeId: 'clarify_scope', artifactId: 'scope_brief' });
    db.emitEvent(id, 'agent_tool_call', { nodeId: 'clarify_scope', artifactId: 'clarify_questions' });
    db.setProjectState(id, 'gate_kickoff', 'waiting_gate');
    return db.getProject(id)!;
  }, submitGate: (id: string, actor: string, decision: string, answers: Record<string, string>) => {
    assert.equal(actor, 'on_owner'); assert.equal(decision, 'approve');
    if (answers.Q1 !== 'A') throw new Error('GATE_ANSWERS_REQUIRED:Q1=A');
    db.setProjectState(id, 'design_contract', 'queued'); return db.getProject(id)!;
  } } as unknown as WorkflowRunner;
  const connection = await connectBusinessChannel({ appId: 'cli_test', appSecret: 'secret', domain: 'feishu', db, lanes: new Lanes(), runner,
    gateCardsEnabled: true, ingress: { allowedGroupChats: new Set(['oc_group']), pack, packHash },
    channelFactory: (() => fake) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel });
  try {
    const message: NormalizedMessage = { messageId: 'om_root', chatId: 'oc_group', chatType: 'group', senderId: 'ou_owner',
      content: 'Synthetic volunteer page', rawContentType: 'text', resources: [], mentions: [], mentionAll: false,
      mentionedBot: true, createTime: Date.now(), raw: { sender: { sender_id: { open_id: 'ou_owner', union_id: 'on_owner' } } } };
    await handlers.get('message')!(message as never);
    await connection.drain();
    const project = db.getProjectByThread('oc_group', 'om_root')!;
    assert.match(sent[0]!.input.text!, /P-0001｜Synthetic volunteer page 已接收/);
    assert.doesNotMatch(sent[0]!.input.text!, new RegExp(project.id));
    const cardMessage = sent.find((item) => item.input.card);
    assert.ok(cardMessage);
    assert.deepEqual(cardMessage.reply, { replyTo: 'om_root', replyInThread: true });
    const beforeBadApproval = sent.length;
    await handlers.get('message')!({ ...message, messageId: 'om_bad_approval', rootId: 'om_root',
      mentionedBot: false, content: '/approve P-0001' } as never);
    assert.equal(sent.length, beforeBadApproval + 1);
    assert.doesNotMatch(sent.at(-1)!.input.text!, /卡片显示暂未同步/);
    const row = db.raw.prepare('SELECT card_token FROM feishu_gate_cards WHERE project_id=?').get(project.id) as { card_token: string };
    await handlers.get('cardAction')!(action(cardMessage.messageId, row.card_token, project.id,
      { raw: { action: { form_value: { Q1: 'B' } } } }) as never);
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(sent.at(-1)!.input.text!, /\/approve P-0001 Q1=A/);
    assert.equal(db.getProject(project.id)?.status, 'waiting_gate');
    await handlers.get('cardAction')!(action(cardMessage.messageId, row.card_token, project.id) as never);
    assert.equal(db.getProject(project.id)?.current_node_id, 'design_contract');
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='gate_card_decision'").get(project.id)!.n, 1);
  } finally { await connection.disconnect(); db.close(); }
});
