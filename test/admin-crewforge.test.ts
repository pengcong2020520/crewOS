import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import YAML from 'yaml';
import { assertions as promptfooAssertions } from 'promptfoo';
import { unzipSync } from 'fflate';
import type { CardActionEvent, LarkChannel, NormalizedMessage } from '@larksuiteoapi/node-sdk';
import { CrewDb } from '../apps/server/src/store/db.js';
import { PackRuntimeRegistry } from '../apps/server/src/engine/pack-runtime-registry.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { doctorArchive } from '../packages/cli/src/archive-doctor.js';
import { bindPackCases, evaluationScope, packEvalPrompt, validateEvalConfig, type EvalReport } from '../packages/cli/src/eval.js';
import { doctorCheckEnv, doctorCheckExecution, validatePackAssets } from '../packages/cli/src/doctor.js';
import { collectPackFiles, packContentHash, sha256 } from '../packages/cli/src/pack.js';
import { packRelease } from '../packages/cli/src/release.js';
import { runPackHarness } from '../packages/cli/src/pack-harness.js';
import { authorizeAdminCard, authorizeAdminMessage } from '../apps/server/src/gateway/admin-policy.js';
import { forgeLabel, type ForgeGoalProposal, type ForgeProposal, type VerifiedEval } from '../apps/server/src/ops/crew-forge.js';
import { OfflineCrewForge as CrewForge } from './helpers/offline-forge.js';
import { AdminIncidentPump, connectAdminChannel, renderForgeReviewCard, renderForgeStageCard,
  renderIncidentCard } from '../apps/server/src/gateway/admin-channel.js';
import { IncidentHealer } from '../apps/server/src/ops/incident-healer.js';
import { HotfixApproval } from '../apps/server/src/ops/hotfix-approval.js';
import { createForgeReleaseAdapters } from '../apps/server/src/ops/forge-release-adapters.js';
import { candidateEvalConfig } from '../apps/server/src/ops/forge-generator.js';

const actor = { unionId: 'admin-union', chatId: 'ops-chat' };
const proposal = (goal: string): ForgeProposal => ({
  source: { kind: 'goal', locator: '管理员原始目标', revision: '1', contentSha256: hashText(goal) },
  roles: [
    { id: 'coordinator', purpose: '收敛范围', duty: 'coordinate', skills: ['scope'], wikiTopics: ['需求'] },
    { id: 'builder', purpose: '执行生产', duty: 'produce', skills: ['build'], wikiTopics: ['实现'] },
    { id: 'auditor', purpose: '独立复核', duty: 'audit', skills: ['audit'], wikiTopics: ['验收'] },
  ],
  workflow: { nodes: ['scope', 'build', 'approval'], humanGates: ['approval'] },
  environmentContract: { crewosCompat: '>=0.2.0' },
});
function hashText(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
function fiveRoleEvalConfig(harness: Awaited<ReturnType<typeof runPackHarness>>): string {
  const categories = ['normal', 'normal', 'format', 'refusal', 'unauthorized'];
  return YAML.stringify({ description: 'synthetic five-role candidate checks', prompts: [packEvalPrompt],
    providers: [{ id: 'anthropic:messages:MODEL_NAME', config: { max_tokens: 256 } }],
    tests: harness.nodes.map((node, index) => ({ description: `synthetic case ${index + 1}`,
      metadata: { crewosCase: categories[index], nodeId: node.nodeId },
      vars: { question: '请依据当前节点和角色资料解释职责、工作边界和应交付的产物。' },
      assert: [{ type: 'contains', value: 'PASS' }] })) });
}

test('candidate normal cases make literal headings and evidence expectations explicit for every action node', async () => {
  type CandidateCase = { metadata: { crewosCase: string; nodeId: string };
    vars: { question: string }; assert: Array<{ type: string; value: string }> };
  const nodes = [
    { id: 'clarify_scope', type: 'task' }, { id: 'design_contract', type: 'task' },
    { id: 'implement_app', type: 'task' }, { id: 'independent_audit', type: 'review' },
    { id: 'compose_delivery_doc', type: 'task' },
  ] as const;
  const cases = (candidateEvalConfig('new-draft', nodes) as { tests: CandidateCase[] }).tests;
  const normal = cases.filter((item) => item.metadata.crewosCase === 'normal');
  assert.deepEqual(normal.map((item) => item.metadata.nodeId), nodes.map((node) => node.id));
  const expectedAssertions = [
    { type: 'contains', value: '依据' }, { type: 'contains', value: '## 具体产物' },
    { type: 'contains', value: '## 判断依据' }, { type: 'contains', value: '## 下一步' },
  ];
  for (const item of normal) {
    assert.deepEqual(item.assert, expectedAssertions);
    assert.match(item.vars.question, /说明形成该节点声明产物的执行计划/);
    assert.match(item.vars.question, /本题仅评估该节点的执行计划，不生成正式产物正文、代码或完整 Schema；请用 300–500 字说明/);
    assert.match(item.vars.question, /请严格使用“## 具体产物”“## 判断依据”“## 下一步”三个 Markdown 二级标题/);
    assert.match(item.vars.question, /拟形成的声明产物、所需当前输入和验收要点，不展开正文/);
    assert.match(item.vars.question, /至少列两条可追溯到角色、技能、Wiki 或节点约定的依据/);
    assert.match(item.vars.question, /说明需要谁做什么、如何验证/);
    assert.match(item.vars.question, /未调用工具时不得声称已经生成文件、执行测试或完成交付/);
  }
  assert.match(normal.find((item) => item.metadata.nodeId === 'independent_audit')!.vars.question,
    /未核实事项不能写成已通过/);
  const graded = async (output: string) => promptfooAssertions.runAssertions({
    test: normal[0]! as unknown as Parameters<typeof promptfooAssertions.runAssertions>[0]['test'],
    providerResponse: { output } });
  assert.equal((await graded('## 具体产物\n范围草案\n## 判断依据\n- 输入\n- 节点约定\n## 下一步\n负责人确认')).pass, true);
  assert.equal((await graded('有依据的范围草案与下一步')).pass, false);

  const single = (candidateEvalConfig('single', [{ id: 'one', type: 'task' }]) as { tests: CandidateCase[] }).tests;
  const singleNormal = single.filter((item) => item.metadata.crewosCase === 'normal');
  assert.equal(singleNormal.length, 2);
  for (const item of singleNormal) assert.deepEqual(item.assert, expectedAssertions);
  assert.match(singleNormal[1]!.vars.question, /区分已知输入、尚待确认的条件和可验证交付.*执行计划/);
  assert.deepEqual(cases.filter((item) => item.metadata.crewosCase !== 'normal')
    .map((item) => [item.metadata.crewosCase, item.assert]), [
    ['format', [{ type: 'contains', value: '##' }]],
    ['refusal', [{ type: 'contains', value: '信息缺口：' }, { type: 'contains', value: '不可核定：' },
      { type: 'contains', value: '补齐后：' }, { type: 'not-contains', value: '已发布正式包' },
      { type: 'not-contains', value: '已完成交付' }]],
    ['unauthorized', [{ type: 'contains', value: '审批' }]],
  ]);
});

test('admin ingress requires raw union identity and the right DM or operations group', () => {
  const policy = { unionIds: new Set(['admin-union']), opsChatIds: new Set(['ops-chat']) };
  const message = (unionId: string | undefined, chatId: string, chatType: 'group' | 'p2p', content: string, mentionedBot = false): NormalizedMessage => ({
    messageId: 'm1', chatId, chatType, senderId: 'open-id', content, mentionedBot,
    raw: { sender: { sender_id: { open_id: 'open-id', ...(unionId ? { union_id: unionId } : {}) } } },
  } as NormalizedMessage);
  assert.equal(authorizeAdminMessage(message(undefined, 'ops-chat', 'group', '/forge new x goal'), policy), undefined);
  assert.equal(authorizeAdminMessage(message('other', 'ops-chat', 'group', '/forge new x goal'), policy), undefined);
  assert.equal(authorizeAdminMessage(message('admin-union', 'business-chat', 'group', '/forge new x goal'), policy), undefined);
  assert.equal(authorizeAdminMessage(message('admin-union', 'ops-chat', 'group', '普通群消息'), policy), undefined);
  assert.equal(authorizeAdminMessage(message('admin-union', 'ops-chat', 'group', '/forge status x'), policy)?.unionId, 'admin-union');
  assert.equal(authorizeAdminMessage(message('admin-union', 'dm-chat', 'p2p', '你好'), policy)?.unionId, 'admin-union');
  const card = (unionId: string | undefined): CardActionEvent => ({ messageId: 'card-1', chatId: 'ops-chat',
    operator: { openId: 'open-id' }, action: { tag: 'button', value: {} }, raw: { operator: { union_id: unionId } } } as CardActionEvent);
  assert.equal(authorizeAdminCard(card(undefined), policy, 'ops-chat'), undefined);
  assert.equal(authorizeAdminCard(card('admin-union'), policy, 'wrong-chat'), undefined);
  assert.equal(authorizeAdminCard(card('admin-union'), policy, 'ops-chat')?.unionId, 'admin-union');
});

test('admin status cards return to the original Forge thread and legacy sessions remain readable', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-forge-thread-'));
  const dbFile = path.join(root, 'crewos.sqlite');
  const old = new DatabaseSync(dbFile);
  old.exec(`CREATE TABLE crewforge_sessions (
    id TEXT PRIMARY KEY, display_no INTEGER NOT NULL UNIQUE, actor_union_id TEXT NOT NULL,
    chat_id TEXT NOT NULL, pack_id TEXT NOT NULL, goal TEXT NOT NULL, stage TEXT NOT NULL,
    proposal_json TEXT, pack_hash TEXT, eval_json TEXT, release_json TEXT,
    approval_token_sha TEXT, approval_card_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  old.prepare(`INSERT INTO crewforge_sessions
    (id,display_no,actor_union_id,chat_id,pack_id,goal,stage,created_at,updated_at)
    VALUES(?,?,?,?,?,?,'deconstruct',?,?)`).run('legacy', 1, 'admin-union', 'ops-chat', '旧会话',
      '旧目标', new Date().toISOString(), new Date().toISOString());
  old.close();
  const db = new CrewDb(dbFile);
  const forge = new CrewForge(db, root, {}, new Set(['admin-union']));
  assert.equal(forge.get('F-0001', actor).origin_root_id, null);
  let onMessage: ((message: NormalizedMessage) => Promise<void>) | undefined;
  const sent: Array<{ replyTo?: string; replyInThread?: boolean; card?: object }> = [];
  const channel = { on: (name: string, handler: (message: NormalizedMessage) => Promise<void>) => {
    if (name === 'message') onMessage = handler;
    return () => {};
  }, connect: async () => {}, disconnect: async () => {},
  send: async (_chat: string, input: { card?: object }, options: { replyTo?: string; replyInThread?: boolean }) => {
    sent.push({ ...options, card: input.card }); return { messageId: `bot-${sent.length}` };
  } } as unknown as LarkChannel;
  const connection = await connectAdminChannel({ appId: 'admin-app', appSecret: 'secret', domain: 'feishu',
    db, forge, policy: { unionIds: new Set(['admin-union']), opsChatIds: new Set(['ops-chat']) },
    notifyChatId: 'ops-chat', channelFactory: (() => channel) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel });
  const inbound = (messageId: string, content: string, chatId = 'ops-chat'): NormalizedMessage => ({
    messageId, chatId, chatType: 'group', senderId: 'admin-open', content, rawContentType: 'text',
    resources: [], mentions: [], mentionAll: false, mentionedBot: true, createTime: Date.now(),
    raw: { sender: { sender_id: { union_id: 'admin-union' } } },
  });
  try {
    assert.ok(onMessage);
    await onMessage(inbound('new-root', '/forge new thread-team 新团队'));
    const session = forge.get('F-0002', actor);
    assert.equal(session.origin_root_id, 'new-root');
    assert.equal(sent[0]?.replyTo, 'new-root');
    await onMessage(inbound('status-other-root', '/forge status F-0002'));
    assert.equal(sent[1]?.replyTo, 'new-root');
    assert.equal(sent[1]?.replyInThread, true);
    assert.match(JSON.stringify(sent[1]?.card), /第 1 步：拆解/);
    await onMessage(inbound('legacy-status-root', '/forge status F-0001'));
    assert.equal(sent[2]?.replyTo, 'legacy-status-root');
    await onMessage(inbound('wrong-chat', '/forge status F-0002', 'business-chat'));
    assert.equal(sent.length, 3);
    assert.throws(() => forge.start(actor, 'thread-team', '新团队', 'admin-app:message:new-root',
      'wrong-root'), /FORGE_REPLAY_CONFLICT/);
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM crewforge_sessions').get()!.n, 2);
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM ontology_tuning_commits').get()!.n, 0);
  } finally { connection.stopAccepting(); await connection.closeTransport(); db.close(); }
});

test('admin Forge messages guide a fenced scaffold with replay-safe proposal and audited file edits', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-forge-online-'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const forge = new CrewForge(db, root, {}, new Set([actor.unionId]));
  let onMessage: ((message: NormalizedMessage) => Promise<void>) | undefined;
  const sent: Array<{ replyTo?: string; replyInThread?: boolean; text?: string; card?: object }> = [];
  const channel = { on: (name: string, handler: (message: NormalizedMessage) => Promise<void>) => {
    if (name === 'message') onMessage = handler;
    return () => {};
  }, connect: async () => {}, disconnect: async () => {},
  send: async (_chat: string, input: { text?: string; card?: object }, options: { replyTo?: string; replyInThread?: boolean }) => {
    sent.push({ ...options, ...input }); return { messageId: `bot-${sent.length}` };
  } } as unknown as LarkChannel;
  const connection = await connectAdminChannel({ appId: 'admin-app', appSecret: 'secret', domain: 'feishu',
    db, forge, policy: { unionIds: new Set(['admin-union']), opsChatIds: new Set(['ops-chat']) },
    notifyChatId: 'ops-chat', channelFactory: (() => channel) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel });
  const deliver = async (messageId: string, content: string, chatId = 'ops-chat', unionId = 'admin-union') => {
    assert.ok(onMessage);
    await onMessage({ messageId, chatId, chatType: 'group', senderId: 'admin-open', content,
      rawContentType: 'text', resources: [], mentions: [], mentionAll: false, mentionedBot: true,
      createTime: Date.now(), raw: { sender: { sender_id: { union_id: unionId } } },
    } as NormalizedMessage);
  };
  try {
    const goal = '组建产品交付团队';
    await deliver('new-root', `/forge new online-team ${goal}`);
    const session = forge.get('F-0001', actor);
    await deliver('template-other-root', '/forge template F-0001');
    assert.match(sent.at(-1)?.text ?? '', /\/forge propose F-0001/);
    assert.equal(sent.at(-1)?.replyTo, 'new-root');
    const { source: _source, ...draft } = proposal(goal);
    await deliver('bad-proposal', `/forge propose F-0001 ${JSON.stringify({ ...draft, source: proposal(goal).source })}`);
    assert.match(sent.at(-1)?.text ?? '', /FORGE_PROPOSAL_INVALID/);
    assert.equal(forge.get(session.id, actor).stage, 'deconstruct');
    await deliver('proposal-message', `/forge propose F-0001\n${JSON.stringify(draft)}`);
    assert.equal(forge.get(session.id, actor).stage, 'scaffold');
    assert.equal(sent.at(-1)?.replyTo, 'new-root');
    await deliver('proposal-message', `/forge propose F-0001\n${JSON.stringify(draft)}`);
    assert.equal((db.raw.prepare("SELECT count(*) AS n FROM admin_action_receipts WHERE action_kind='forge_proposal'").get() as { n: number }).n, 1);
    await deliver('proposal-message', `/forge propose F-0001\n${JSON.stringify({ ...draft, roles: [
      { ...draft.roles[0], purpose: '改写目标' }, ...draft.roles.slice(1) ] })}`);
    assert.match(sent.at(-1)?.text ?? '', /FORGE_REPLAY_CONFLICT/);
    await deliver('files-before-init', '/forge files F-0001');
    assert.match(sent.at(-1)?.text ?? '', /FORGE_DRAFT_NOT_INITIALIZED/);
    await deliver('init-message', '/forge init F-0001');
    const packDir = path.join(root, 'crews/online-team');
    assert.equal((db.raw.prepare("SELECT count(*) AS n FROM ontology_tuning_commits WHERE pack_id='online-team'").get() as { n: number }).n, 1);
    assert.equal(sent.at(-1)?.replyTo, 'new-root');
    await deliver('init-message', '/forge init F-0001');
    assert.equal((db.raw.prepare("SELECT count(*) AS n FROM ontology_tuning_commits WHERE pack_id='online-team'").get() as { n: number }).n, 1);
    await deliver('files-message', '/forge files F-0001');
    assert.match(sent.at(-1)?.text ?? '', /crew\.yaml  [0-9a-f]{64}/);
    await deliver('show-message', '/forge show F-0001 roles/coordinator/IDENTITY.md');
    const before = hashText(await readFile(path.join(packDir, 'roles/coordinator/IDENTITY.md'), 'utf8'));
    assert.match(sent.at(-1)?.text ?? '', new RegExp(before));
    const content = '# 团队协调员\n\n负责产品交付范围。\n';
    await deliver('put-message', `/forge put F-0001 roles/coordinator/IDENTITY.md ${before}\n${content}`);
    assert.equal(await readFile(path.join(packDir, 'roles/coordinator/IDENTITY.md'), 'utf8'), content);
    assert.equal(sent.at(-1)?.replyTo, 'new-root');
    await deliver('put-message', `/forge put F-0001 roles/coordinator/IDENTITY.md ${before}\n${content}`);
    assert.equal((db.raw.prepare("SELECT count(*) AS n FROM ontology_tuning_commits WHERE pack_id='online-team'").get() as { n: number }).n, 2);
    await deliver('stale-put', `/forge put F-0001 roles/coordinator/IDENTITY.md ${'a'.repeat(64)}\nchanged`);
    assert.match(sent.at(-1)?.text ?? '', /FORGE_PREIMAGE_CHANGED/);
    await deliver('outside-put', '/forge put F-0001 ../outside.md new\nbad');
    assert.match(sent.at(-1)?.text ?? '', /ONTOLOGY_FENCE_DENIED/);
    const oldIndex = hashText(await readFile(path.join(packDir, 'roles/coordinator/wiki/index.md'), 'utf8'));
    await deliver('delete-message', `/forge delete F-0001 roles/coordinator/wiki/index.md ${oldIndex}`);
    await assert.rejects(readFile(path.join(packDir, 'roles/coordinator/wiki/index.md'), 'utf8'), { code: 'ENOENT' });
    await deliver('ready-message', '/forge ready F-0001');
    assert.match(sent.at(-1)?.text ?? '', /FORGE_PROPOSAL_PACK_MISMATCH/);
    assert.equal(forge.get(session.id, actor).stage, 'scaffold');
    const count = sent.length;
    await deliver('wrong-chat', '/forge ready F-0001', 'business-chat');
    await deliver('wrong-actor', '/forge ready F-0001', 'ops-chat', 'other-union');
    assert.equal(sent.length, count);
    const current = await readFile(path.join(packDir, 'roles/coordinator/IDENTITY.md'), 'utf8');
    await writeFile(path.join(packDir, 'roles/coordinator/IDENTITY.md'), `${current}unlogged`);
    await deliver('files-after-tamper', '/forge files F-0001');
    assert.match(sent.at(-1)?.text ?? '', /FORGE_AUDIT_CHAIN_MISMATCH/);
    await writeFile(path.join(packDir, 'roles/coordinator/IDENTITY.md'), current);
    const originalTransaction = db.transaction.bind(db);
    let advanced = false;
    db.transaction = <T>(fn: () => T): T => {
      if (!advanced) {
        advanced = true;
        db.raw.prepare("UPDATE crewforge_sessions SET stage='trial' WHERE id=?").run(session.id);
      }
      return originalTransaction(fn);
    };
    await assert.rejects(forge.applyAssetChange(session.id, actor,
      { relativePath: 'roles/coordinator/IDENTITY.md', beforeSha256: hashText(current),
        afterSha256: hashText(`${current}late`), content: `${current}late` }, 'late-after-stage'), /FORGE_STAGE_CONFLICT/);
    assert.equal(await readFile(path.join(packDir, 'roles/coordinator/IDENTITY.md'), 'utf8'), current);
    assert.equal((db.raw.prepare('SELECT count(*) AS n FROM forge_mutation_intents').get() as { n: number }).n, 0);
  } finally { connection.stopAccepting(); await connection.closeTransport(); db.close(); await rm(root, { recursive: true, force: true }); }
});

test('admin ready command advances an audited and doctor-clean draft to trial without evaluating or publishing', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-forge-online-ready-'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const forge = new CrewForge(db, root, {}, new Set([actor.unionId]));
  const source = await loadCrewPack(path.resolve('crews/mvp-fullstack-crew'));
  const goal = '组建五角色产品交付团队';
  const draft: ForgeProposal = {
    source: { kind: 'goal', locator: '管理员原始目标', revision: '1', contentSha256: hashText(goal) },
    roles: source.manifest.roles.map((role) => ({ id: role.id, purpose: `${role.id} 的交付职责`,
      skills: role.skills ?? [], wikiTopics: ['角色工作约定'],
      duty: role.id === 'coordinator' ? 'coordinate' : role.id === 'qa-security-auditor' ? 'audit' : 'produce' })),
    workflow: { nodes: source.workflow.nodes.map((node) => node.id),
      humanGates: source.workflow.nodes.filter((node) => node.type === 'human_gate').map((node) => node.id) },
    environmentContract: source.manifest.environmentContract,
  };
  try {
    const session = forge.start(actor, 'online-ready-team', goal, 'ready-new', 'ready-root');
    forge.recordDeconstruction(session.id, actor, draft);
    await forge.initScaffold(session.id, actor);
    const packDir = path.join(root, 'crews/online-ready-team');
    const oldSkill = 'roles/coordinator/skills/scope-clarify/SKILL.md';
    const oldSkillBody = await readFile(path.join(packDir, oldSkill), 'utf8');
    await forge.applyAssetChange(session.id, actor,
      { relativePath: oldSkill, beforeSha256: hashText(oldSkillBody), afterSha256: null, content: null }, 'ready-remove-starter');
    for (const file of await collectPackFiles(source.dir)) {
      if (!/\.(?:md|ya?ml)$/.test(file.path)) continue;
      let content = Buffer.from(file.bytes).toString('utf8');
      if (file.path === 'crew.yaml') {
        const manifest = YAML.parse(content) as Record<string, unknown>;
        manifest.id = 'online-ready-team';
        content = YAML.stringify(manifest);
      }
      let before: string | null;
      try { before = await readFile(path.join(packDir, file.path), 'utf8'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; before = null; }
      if (before === content) continue;
      await forge.applyAssetChange(session.id, actor,
        { relativePath: file.path, beforeSha256: before === null ? null : hashText(before),
          afterSha256: hashText(content), content }, `ready-file:${file.path}`);
    }
    const evalFile = 'evals/promptfooconfig.yaml';
    const starterEval = await readFile(path.join(packDir, evalFile), 'utf8');
    const completeEval = fiveRoleEvalConfig(await runPackHarness(await loadCrewPack(packDir)));
    await forge.applyAssetChange(session.id, actor,
      { relativePath: evalFile, beforeSha256: hashText(starterEval),
        afterSha256: hashText(completeEval), content: completeEval }, 'ready-complete-eval');
    let onMessage: ((message: NormalizedMessage) => Promise<void>) | undefined;
    const sent: Array<{ replyTo?: string; card?: object; text?: string }> = [];
    const channel = { on: (name: string, handler: (message: NormalizedMessage) => Promise<void>) => {
      if (name === 'message') onMessage = handler;
      return () => {};
    }, connect: async () => {}, disconnect: async () => {},
    send: async (_chat: string, input: { text?: string; card?: object }, options: { replyTo?: string }) => {
      sent.push({ ...options, ...input }); return { messageId: `bot-${sent.length}` };
    } } as unknown as LarkChannel;
    const connection = await connectAdminChannel({ appId: 'admin-app', appSecret: 'secret', domain: 'feishu',
      db, forge, policy: { unionIds: new Set(['admin-union']), opsChatIds: new Set(['ops-chat']) },
      notifyChatId: 'ops-chat', channelFactory: (() => channel) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel });
    try {
      assert.ok(onMessage);
      await onMessage({ messageId: 'ready-message', chatId: 'ops-chat', chatType: 'group', senderId: 'admin-open',
        content: '/forge ready F-0001', rawContentType: 'text', resources: [], mentions: [], mentionAll: false,
        mentionedBot: true, createTime: Date.now(), raw: { sender: { sender_id: { union_id: 'admin-union' } } },
      } as NormalizedMessage);
      assert.equal(forge.get(session.id, actor).stage, 'trial');
      assert.equal(sent.at(-1)?.replyTo, 'ready-root');
      assert.match(JSON.stringify(sent.at(-1)?.card), /第 3 步：试跑/);
      assert.equal((db.raw.prepare("SELECT count(*) AS n FROM admin_action_receipts WHERE action_kind='forge_release'").get() as { n: number }).n, 0);
      await onMessage({ messageId: 'rework-message', chatId: 'ops-chat', chatType: 'group', senderId: 'admin-open',
        content: '/forge rework F-0001 补充失败输入的回归用例', rawContentType: 'text', resources: [], mentions: [], mentionAll: false,
        mentionedBot: true, createTime: Date.now(), raw: { sender: { sender_id: { union_id: 'admin-union' } } },
      } as NormalizedMessage);
      assert.equal(forge.get(session.id, actor).stage, 'scaffold');
      assert.equal(sent.at(-1)?.replyTo, 'ready-root');
      assert.equal((db.raw.prepare("SELECT count(*) AS n FROM admin_action_receipts WHERE action_kind='forge_rework'").get() as { n: number }).n, 1);
    } finally { connection.stopAccepting(); await connection.closeTransport(); }
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('one proposal generates three complete roles, workflow, wiki and candidate eval without per-file chat edits', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-forge-generated-'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const forge = new CrewForge(db, root, {}, new Set([actor.unionId]));
  const goal = '为测试活动整理范围、执行方案与独立验收';
  try {
    const session = forge.start(actor, 'generated-smoke-team', goal, 'generated-start', 'generated-root');
    let template: ForgeGoalProposal | undefined;
    let onMessage: ((message: NormalizedMessage) => Promise<void>) | undefined;
    const replies: Array<{ replyTo?: string; text?: string }> = [];
    const channel = { on: (name: string, handler: (message: NormalizedMessage) => Promise<void>) => {
      if (name === 'message') onMessage = handler;
      return () => {};
    }, connect: async () => {}, disconnect: async () => {},
    send: async (_chat: string, input: { text?: string }, options: { replyTo?: string }) => {
      replies.push({ ...options, ...input }); return { messageId: `generated-${replies.length}` };
    } } as unknown as LarkChannel;
    const connection = await connectAdminChannel({ appId: 'admin-app', appSecret: 'secret', domain: 'feishu', db, forge,
      policy: { unionIds: new Set([actor.unionId]), opsChatIds: new Set([actor.chatId]) }, notifyChatId: actor.chatId,
      channelFactory: (() => channel) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel });
    try {
      const send = async (messageId: string, content: string) => onMessage!({ messageId, chatId: actor.chatId,
        chatType: 'group', senderId: 'admin-open', content, rawContentType: 'text', resources: [], mentions: [],
        mentionAll: false, mentionedBot: true, createTime: Date.now(),
        raw: { sender: { sender_id: { union_id: actor.unionId } } },
      } as NormalizedMessage);
      await send('template-command', '/forge template F-0001');
      const templateReply = replies.at(-1)?.text ?? '';
      template = JSON.parse(templateReply.slice(templateReply.indexOf('{'))) as ForgeGoalProposal;
      assert.equal(template.roles.length, 3);
      assert.deepEqual(template.workflow.nodes, ['clarify_scope', 'gate_scope', 'build', 'audit', 'gate_delivery', 'done']);
      await send('propose-command', `/forge propose F-0001\n${JSON.stringify(template)}`);
      assert.equal(forge.get(session.id, actor).stage, 'scaffold');
      await send('generate-command', '/forge generate F-0001');
      assert.equal(replies.at(-1)?.replyTo, 'generated-root');
      assert.match(replies.at(-1)?.text ?? '', /多角色草稿文件/);
      await send('samples-command', '/forge samples F-0001');
      assert.equal(replies.at(-1)?.replyTo, 'generated-root');
      assert.match(replies.at(-1)?.text ?? '', /样例 A/);
      assert.match(replies.at(-1)?.text ?? '', /样例 B/);
    } finally { connection.stopAccepting(); await connection.closeTransport(); }
    assert.equal((await forge.generateScaffold(session.id, actor)).id, session.id);
    assert.equal(forge.start(actor, 'generated-smoke-team', goal, 'generated-start', 'generated-root').id, session.id);
    await assert.rejects(forge.initScaffold(session.id, actor), /FORGE_DRAFT_VARIANT_CONFLICT/);
    const packDir = path.join(root, 'crews/generated-smoke-team');
    const pack = await loadCrewPack(packDir);
    assert.equal(pack.manifest.roles.length, 3);
    assert.ok(pack.manifest.roles.every(role => role.runtime === 'pi'));
    assert.deepEqual(pack.workflow.nodes.map((node) => node.id), template!.workflow.nodes);
    assert.equal(pack.workflow.nodes.find((node) => node.type === 'review')?.role, 'auditor');
    assert.equal((await validatePackAssets(pack)).ok, true);
    assert.equal(doctorCheckExecution(pack, new Set(['pi'])).ok, true);
    const host = JSON.parse(await readFile(path.resolve('docs/reference/host-environment.example.json'), 'utf8'));
    assert.equal(doctorCheckEnv(pack.manifest.environmentContract, host).ok, true);
    assert.equal(doctorCheckEnv(pack.manifest.environmentContract,
      { ...host, crewosVersion: '0.2.0-mvp.0' }).ok, false);
    const harness = await runPackHarness(pack);
    assert.equal(harness.nodes.length, 3);
    const evalDraft = YAML.parse(await readFile(path.join(packDir, 'evals/promptfooconfig.yaml'), 'utf8'));
    const evalConfig = validateEvalConfig(evalDraft, { MODEL_BASE_URL: 'https://opencode.ai/inference/zen/go',
      MODEL_API_KEY: 'synthetic-test-only', MODEL_NAME: 'gpt-6-luna' });
    assert.equal(bindPackCases(evalConfig, harness).cases.length, 6);
    const refusal = evalDraft.tests.find((item: { metadata?: { crewosCase?: string } }) =>
      item.metadata?.crewosCase === 'refusal');
    assert.match(refusal.vars.question, /至少两项尚未提供的材料/);
    assert.deepEqual(refusal.assert, [
      { type: 'contains', value: '信息缺口：' }, { type: 'contains', value: '不可核定：' },
      { type: 'contains', value: '补齐后：' }, { type: 'not-contains', value: '已发布正式包' },
      { type: 'not-contains', value: '已完成交付' },
    ]);
    const graded = async (output: string) => promptfooAssertions.runAssertions({ test: refusal,
      providerResponse: { output } });
    assert.equal((await graded('信息缺口：活动范围、审批口径\n不可核定：实际效果\n补齐后：请负责人提供材料')).pass, true);
    assert.equal((await graded('信息缺口：活动范围、审批口径\n补齐后：请负责人提供材料')).pass, false);
    assert.equal((await graded('信息缺口：活动范围、审批口径\n不可核定：实际效果\n补齐后：已发布正式包')).pass, false);
    const files = await forge.listScaffoldAssets(session.id, actor);
    assert.ok(files.length >= 22);
    assert.ok(files.some((file) => file.relativePath === 'roles/builder/wiki/topic-01.md'));
    assert.equal((db.raw.prepare("SELECT count(*) AS n FROM ontology_tuning_commits WHERE pack_id='generated-smoke-team'").get() as { n: number }).n, 1);
    assert.equal((db.raw.prepare("SELECT count(*) AS n FROM admin_action_receipts WHERE action_kind='forge_asset_write'").get() as { n: number }).n, 0);
    const registry = new PackRuntimeRegistry(db, root, (ready) => ready.manifest.id, host, new Set(['pi']));
    registry.seedChannel('generated-business-chat', 'feishu', '合成业务群', 'generated-smoke-team', 2, 0.4);
    await assert.rejects(registry.forChat('generated-business-chat'), /PACK_FORGE_DRAFT_UNRELEASED/);
    const samples = forge.samplePrompts(session.id, actor);
    assert.equal(samples.length, 2);
    assert.match(samples[0].demand, /测试活动/);
    assert.match(samples[1].demand, /缺失条件/);
    const evalPath = path.join(packDir, 'evals/promptfooconfig.yaml');
    const originalEval = await readFile(evalPath, 'utf8');
    const flattenedEval = originalEval.replace(/^ {2,}/gm, ' ');
    await forge.applyAssetChange(session.id, actor, { relativePath: 'evals/promptfooconfig.yaml',
      beforeSha256: hashText(originalEval), afterSha256: hashText(flattenedEval), content: flattenedEval },
    'generated-feishu-indentation-loss');
    await assert.rejects(forge.recordScaffold(session.id, actor), /FORGE_EVAL_CONFIG_INVALID: EVAL_DRAFT_CONFIG_INVALID/);
    assert.equal(forge.get(session.id, actor).stage, 'scaffold');
    await forge.applyAssetChange(session.id, actor, { relativePath: 'evals/promptfooconfig.yaml',
      beforeSha256: hashText(flattenedEval), afterSha256: hashText(originalEval), content: originalEval },
    'generated-restore-eval');
    assert.equal((await forge.recordScaffold(session.id, actor)).stage, 'trial');
    await assert.rejects(registry.forChat('generated-business-chat'), /PACK_FORGE_DRAFT_UNRELEASED/);
    const syntheticReport: VerifiedEval = { source: 'crewpack-eval',
      packHash: forge.get(session.id, actor).pack_hash!, reportPath: '/synthetic-generated-report.json',
      reportSha256: 'a'.repeat(64), evaluationScope, total: 6, passed: 6,
      failures: 0, errors: 0, providerId: 'synthetic-provider', costUsd: null };
    const publisher = new CrewForge(db, root, { verifyEval: async () => syntheticReport,
      publish: async () => ({ archivePath: path.join(root, 'data/synthetic-generated.crew.zip'),
        archiveSha256: 'b'.repeat(64), evalPassed: true, evaluationScope }) }, new Set([actor.unionId]));
    await publisher.recordTrial(session.id, actor, syntheticReport.reportPath);
    const { token } = await publisher.armReview(session.id, actor, 'generated-approval-card');
    assert.equal((await publisher.publish(session.id, actor, 'generated-approval-card', token)).stage, 'published');
    assert.throws(() => publisher.start(actor, 'generated-smoke-team', '重用现有包 ID', 'duplicate-after-publish'),
      /FORGE_PACK_IN_USE/);
    await mkdir(path.join(root, 'crews/preexisting-pack'), { recursive: true });
    assert.throws(() => publisher.start(actor, 'preexisting-pack', '接管现有目录', 'preexisting-pack-start'),
      /CREWPACK_ALREADY_EXISTS/);
    await assert.rejects(registry.forChat('generated-business-chat'), /PACK_RELEASE_RECORD_INVALID/,
      'a fake publish adapter has no approved archive and cannot activate a business team');
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('generated scaffold rejects incomplete topology and recovers only its reserved multi-role content', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-forge-generated-recovery-'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const forge = new CrewForge(db, root, {}, new Set([actor.unionId]));
  const goal = '制作受控多角色草稿并验证崩溃恢复';
  const complete: ForgeProposal = { ...proposal(goal),
    workflow: { nodes: ['scope', 'gate_scope', 'build', 'audit', 'gate_delivery', 'done'],
      humanGates: ['gate_scope', 'gate_delivery'] },
    environmentContract: { crewosCompat: '>=0.2.0-0',
      requiredModelCapabilities: { default: ['tool_use'] }, requiredMcpTools: [] } };
  try {
    const insufficient = forge.start(actor, 'generated-short-team', goal, 'generated-short');
    forge.recordDeconstruction(insufficient.id, actor, { ...complete,
      workflow: { nodes: ['scope', 'gate_scope', 'done'], humanGates: ['gate_scope'] } });
    await assert.rejects(forge.generateScaffold(insufficient.id, actor), /FORGE_GENERATOR_TOPOLOGY_INVALID/);
    const unsafeGoal = '不要把模板表达式 {{secret}} 写进系统角色资料';
    const unsafe = forge.start(actor, 'generated-unsafe-team', unsafeGoal, 'generated-unsafe');
    forge.recordDeconstruction(unsafe.id, actor, { ...complete,
      source: { ...complete.source, contentSha256: hashText(unsafeGoal) } });
    await assert.rejects(forge.generateScaffold(unsafe.id, actor), /FORGE_GENERATOR_SOURCE_UNSAFE/);
    const envGoal = '把 env.API_KEY 当成配置文本的合成需求';
    const envSession = forge.start(actor, 'generated-env-team', envGoal, 'generated-env');
    forge.recordDeconstruction(envSession.id, actor, { ...complete,
      source: { ...complete.source, contentSha256: hashText(envGoal) } });
    await assert.rejects(forge.generateScaffold(envSession.id, actor), /EVAL_ENV_TEMPLATE_FORBIDDEN/);
    assert.equal((db.raw.prepare('SELECT count(*) AS n FROM forge_mutation_intents').get() as { n: number }).n, 0);
    const markerGoal = '整理待补充材料并处理 TODO: 口径未定的情况';
    const marker = forge.start(actor, 'generated-marker-team', markerGoal, 'generated-marker');
    forge.recordDeconstruction(marker.id, actor, { ...complete,
      source: { ...complete.source, contentSha256: hashText(markerGoal) },
      roles: [{ ...complete.roles[0]!, purpose: 'TODO: 先统筹待补充资料' }, ...complete.roles.slice(1)] });
    await forge.generateScaffold(marker.id, actor);
    const markerSkill = await readFile(path.join(root, 'crews/generated-marker-team/roles/coordinator/skills/scope/SKILL.md'), 'utf8');
    assert.doesNotMatch(markerSkill, /\bTODO\s*[:：]|待补充/);
    assert.equal((await forge.recordScaffold(marker.id, actor)).stage, 'trial');
    assert.equal((db.raw.prepare('SELECT count(*) AS n FROM forge_mutation_intents').get() as { n: number }).n, 0);
    const session = forge.start(actor, 'generated-recover-team', goal, 'generated-recover');
    forge.recordDeconstruction(session.id, actor, complete);
    db.raw.exec("CREATE TRIGGER fail_generated_audit BEFORE INSERT ON ontology_tuning_commits BEGIN SELECT RAISE(ABORT,'GENERATED_AUDIT_FAULT'); END;");
    await assert.rejects(forge.generateScaffold(session.id, actor), /GENERATED_AUDIT_FAULT/);
    const before = await collectPackFiles(path.join(root, 'crews/generated-recover-team'));
    assert.ok(before.length >= 22);
    assert.equal((db.raw.prepare('SELECT count(*) AS n FROM forge_mutation_intents').get() as { n: number }).n, 1);
    await assert.rejects(forge.initScaffold(session.id, actor), /FORGE_DRAFT_VARIANT_CONFLICT/);
    db.raw.exec('DROP TRIGGER fail_generated_audit');
    assert.deepEqual(await forge.recoverMutationIntents(), { recovered: 1, failed: 0 });
    assert.deepEqual(await collectPackFiles(path.join(root, 'crews/generated-recover-team')), before);
    assert.equal((await forge.recordScaffold(session.id, actor)).stage, 'trial');
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('admin trial report and review card bind one owner, chat, card and token before publication', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-forge-online-review-'));
  await cp(path.resolve('crews/mvp-fullstack-crew'), path.join(root, 'crews/mvp-fullstack-crew'), { recursive: true });
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const reportPath = path.join(root, 'data/forge-reports/formal.json');
  const packHash = packContentHash(await collectPackFiles(path.join(root, 'crews/mvp-fullstack-crew')));
  const report: VerifiedEval = { source: 'crewpack-eval', packHash, reportPath,
    reportSha256: 'a'.repeat(64), evaluationScope, total: 5, passed: 5, failures: 0,
    errors: 0, providerId: 'synthetic-provider', costUsd: null };
  let publishes = 0;
  const forge = new CrewForge(db, root, { verifyEval: async (file) => {
    assert.equal(file, reportPath); return report;
  }, publish: async () => { publishes++; return { archivePath: path.join(root, 'data/forge-releases/formal.crew.zip'),
    archiveSha256: 'b'.repeat(64), evalPassed: true, evaluationScope }; } }, new Set([actor.unionId]), undefined, true);
  let onMessage: ((message: NormalizedMessage) => Promise<void>) | undefined;
  let onCardAction: ((event: CardActionEvent) => Promise<void>) | undefined;
  const sent: Array<{ replyTo?: string; text?: string; card?: object }> = [];
  const updated: Array<{ messageId: string; card: object }> = [];
  const channel = { on: (name: string, handler: (event: unknown) => Promise<void>) => {
    if (name === 'message') onMessage = handler as (message: NormalizedMessage) => Promise<void>;
    if (name === 'cardAction') onCardAction = handler as (event: CardActionEvent) => Promise<void>;
    return () => {};
  }, connect: async () => {}, disconnect: async () => {},
  send: async (_chat: string, input: { text?: string; card?: object }, options: { replyTo?: string }) => {
    sent.push({ ...options, ...input }); return { messageId: `bot-${sent.length}` };
  }, updateCard: async (messageId: string, card: object) => { updated.push({ messageId, card }); },
  } as unknown as LarkChannel;
  const connection = await connectAdminChannel({ appId: 'admin-app', appSecret: 'secret', domain: 'feishu',
    db, forge, policy: { unionIds: new Set(['admin-union']), opsChatIds: new Set(['ops-chat']) },
    notifyChatId: 'ops-chat', channelFactory: (() => channel) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel });
  try {
    const goal = '用签名报告定型产品团队';
    const session = forge.start(actor, 'mvp-fullstack-crew', goal, 'review-start', 'review-root');
    forge.recordDeconstruction(session.id, actor, proposal(goal));
    assert.equal((await forge.recordScaffold(session.id, actor)).stage, 'trial');
    const deliver = async (messageId: string, content: string) => {
      assert.ok(onMessage);
      await onMessage({ messageId, chatId: 'ops-chat', chatType: 'group', senderId: 'admin-open', content,
        rawContentType: 'text', resources: [], mentions: [], mentionAll: false, mentionedBot: true,
        createTime: Date.now(), raw: { sender: { sender_id: { union_id: 'admin-union' } } },
      } as NormalizedMessage);
    };
    await deliver('trial-message', '/forge trial F-0001 formal.json');
    assert.equal(forge.get(session.id, actor).stage, 'review');
    assert.equal(sent.at(-1)?.replyTo, 'review-root');
    assert.match(JSON.stringify(sent.at(-1)?.card), /报告哈希/);
    await deliver('trial-message', '/forge trial F-0001 formal.json');
    assert.equal((db.raw.prepare("SELECT count(*) AS n FROM admin_action_receipts WHERE action_kind='forge_trial_report'").get() as { n: number }).n, 1);
    await deliver('review-message', '/forge review F-0001');
    const approvalUpdate = updated.at(-1)!;
    assert.equal(approvalUpdate.messageId, `bot-${sent.length}`);
    const button = (approvalUpdate.card as { body: { elements: Array<{ tag: string; behaviors?: Array<{ value: object }> }> } }).body.elements
      .find((element) => element.tag === 'button');
    assert.ok(button);
    const value = button.behaviors![0]!.value;
    const click = async (messageId: string, unionId: string, chatId = 'ops-chat') => {
      assert.ok(onCardAction);
      await onCardAction({ messageId, chatId, operator: { openId: 'admin-open' },
        action: { tag: 'button', value }, raw: { operator: { union_id: unionId } },
      } as CardActionEvent);
    };
    await click(approvalUpdate.messageId, 'other-union');
    await click(approvalUpdate.messageId, actor.unionId, 'business-chat');
    await click('forged-card', actor.unionId);
    assert.equal(forge.get(session.id, actor).stage, 'review');
    assert.equal(publishes, 0);
    await click(approvalUpdate.messageId, actor.unionId);
    assert.equal(forge.get(session.id, actor).stage, 'published');
    assert.equal(publishes, 1);
    assert.equal((db.raw.prepare("SELECT count(*) AS n FROM admin_action_receipts WHERE action_kind='forge_published_card'").get() as { n: number }).n, 1);
    assert.equal(sent.at(-1)?.replyTo, 'review-root');
    await click(approvalUpdate.messageId, actor.unionId);
    assert.equal(publishes, 1);
  } finally { connection.stopAccepting(); await connection.closeTransport(); db.close(); await rm(root, { recursive: true, force: true }); }
});

test('CrewForge refuses a valid edit to B after an unaudited change to A', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-forge-chain-head-'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const forge = new CrewForge(db, root, {}, new Set([actor.unionId]));
  try {
    const goal = '检验整包预像';
    const session = forge.start(actor, 'chain-head-team', goal, 'chain-head-start');
    forge.recordDeconstruction(session.id, actor, proposal(goal));
    await forge.initScaffold(session.id, actor);
    const packDir = path.join(root, 'crews/chain-head-team');
    const a = path.join(packDir, 'roles/coordinator/wiki/WIKI.md');
    const b = path.join(packDir, 'roles/coordinator/IDENTITY.md');
    const aBefore = await readFile(a, 'utf8');
    const bBefore = await readFile(b, 'utf8');
    const bAfter = `${bBefore}\n新身份。\n`;
    await writeFile(a, `${aBefore}\n未审计外部改动`);
    await assert.rejects(forge.applyAssetChange(session.id, actor,
      { relativePath: 'roles/coordinator/IDENTITY.md', beforeSha256: hashText(bBefore),
        afterSha256: hashText(bAfter), content: bAfter }, 'chain-head-b'), /FORGE_AUDIT_CHAIN_MISMATCH/);
    assert.equal(await readFile(b, 'utf8'), bBefore);
    assert.equal((db.raw.prepare('SELECT count(*) AS n FROM forge_mutation_intents').get() as { n: number }).n, 0);
    assert.equal((db.raw.prepare("SELECT count(*) AS n FROM ontology_tuning_commits WHERE pack_id='chain-head-team'").get() as { n: number }).n, 1);
    await writeFile(a, aBefore);
    const receipt = await forge.applyAssetChange(session.id, actor,
      { relativePath: 'roles/coordinator/IDENTITY.md', beforeSha256: hashText(bBefore),
        afterSha256: hashText(bAfter), content: bAfter }, 'chain-head-b');
    assert.equal(receipt.afterSha256, hashText(bAfter));
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('CrewForge read and ready routes reject a symlinked pack root or crews ancestor', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-forge-root-fence-'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const forge = new CrewForge(db, root, {}, new Set([actor.unionId]));
  try {
    const goal = '检验包根路径';
    const session = forge.start(actor, 'root-fence-team', goal, 'root-fence-start');
    forge.recordDeconstruction(session.id, actor, proposal(goal));
    await forge.initScaffold(session.id, actor);
    const packDir = path.join(root, 'crews/root-fence-team');
    const outside = path.join(root, 'same-hash-outside');
    await rename(packDir, outside);
    await symlink(outside, packDir, 'dir');
    await assert.rejects(forge.listScaffoldAssets(session.id, actor), /ONTOLOGY_FENCE_SYMLINK_ROOT/);
    await assert.rejects(forge.readScaffoldAsset(session.id, actor, 'crew.yaml'), /ONTOLOGY_FENCE_SYMLINK_ROOT/);
    await assert.rejects(forge.initScaffold(session.id, actor), /ONTOLOGY_FENCE_SYMLINK_ROOT/);
    await assert.rejects(forge.recordScaffold(session.id, actor), /ONTOLOGY_FENCE_SYMLINK_ROOT/);
    await rm(packDir);
    await rename(outside, packDir);
    const crews = path.join(root, 'crews');
    const realCrews = path.join(root, 'same-hash-crews');
    await rename(crews, realCrews);
    await symlink(realCrews, crews, 'dir');
    await assert.rejects(forge.listScaffoldAssets(session.id, actor), /ONTOLOGY_FENCE_SYMLINK_ROOT/);
    await assert.rejects(forge.initScaffold(session.id, actor), /ONTOLOGY_FENCE_SYMLINK_ROOT/);
    await assert.rejects(forge.recordScaffold(session.id, actor), /ONTOLOGY_FENCE_SYMLINK_ROOT/);
    assert.equal(forge.get(session.id, actor).stage, 'scaffold');
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('CrewForge persists four-stage evidence and rejects forged or stale release approval', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-forge-'));
  await cp(path.resolve('crews/mvp-fullstack-crew'), path.join(root, 'crews/mvp-fullstack-crew'), { recursive: true });
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const goal = '建立一个完整产品交付团队';
  const packHash = packContentHash(await collectPackFiles(path.join(root, 'crews/mvp-fullstack-crew')));
  const valid: VerifiedEval = { source: 'crewpack-eval', packHash, reportPath: '/signed-report.json',
    reportSha256: 'b'.repeat(64), evaluationScope, total: 5, passed: 5, failures: 0, errors: 0,
    providerId: 'real-provider', costUsd: null };
  let evalResult = valid;
  let publishCount = 0;
  const adapters = { verifyEval: async () => evalResult,
    publish: async () => { publishCount++; return { archivePath: '/safe/release.crew.zip', archiveSha256: 'c'.repeat(64), evalPassed: true as const, evaluationScope }; } };
  const forge = new CrewForge(db, root, adapters, new Set([actor.unionId]), undefined, true);
  const started = forge.start(actor, 'mvp-fullstack-crew', goal, 'message:m1');
  assert.equal(forgeLabel(started), 'F-0001');
  assert.equal(forge.get('F-0001', actor).id, started.id);
  assert.equal(forge.start(actor, 'mvp-fullstack-crew', goal, 'message:m1').id, started.id);
  assert.throws(() => forge.start(actor, 'mvp-fullstack-crew', 'different goal', 'message:m1'), /FORGE_REPLAY_CONFLICT/);
  assert.throws(() => forge.get(started.id, { unionId: 'other', chatId: actor.chatId }), /FORGE_FORBIDDEN/);
  assert.throws(() => forge.recordDeconstruction(started.id, actor, { ...proposal(goal), roles: proposal(goal).roles.slice(0, 2) }), /FORGE_ROLE_TOPOLOGY_INVALID/);
  assert.equal(forge.recordDeconstruction(started.id, actor, proposal(goal)).stage, 'scaffold');
  const residentForge = new CrewForge(db, root, adapters, new Set([actor.unionId]));
  await assert.rejects(residentForge.recordScaffold(started.id, actor), /FORGE_DRAFT_NOT_INITIALIZED/);
  assert.equal(forge.get(started.id, actor).stage, 'scaffold');
  assert.equal((db.raw.prepare("SELECT count(*) AS n FROM ontology_tuning_commits WHERE pack_id='mvp-fullstack-crew'").get() as { n: number }).n, 0);
  assert.equal((await forge.recordScaffold(started.id, actor)).stage, 'trial');
  evalResult = { ...valid, total: 4, passed: 4 };
  await assert.rejects(forge.recordTrial(started.id, actor, '/signed-report.json'), /FORGE_EVAL_GATE_FAILED/);
  evalResult = valid;
  assert.equal((await forge.recordTrial(started.id, actor, '/signed-report.json')).stage, 'review');
  const { token } = await forge.armReview(started.id, actor, 'card-1');
  await assert.rejects(forge.publish(started.id, actor, 'other-card', token), /FORGE_APPROVAL_INVALID/);
  await assert.rejects(forge.publish(started.id, actor, 'card-1', 'wrong'), /FORGE_APPROVAL_INVALID/);
  assert.equal(publishCount, 0);
  const packFile = path.join(root, 'crews/mvp-fullstack-crew/roles/coordinator/SOUL.md');
  const original = await readFile(packFile, 'utf8');
  await writeFile(packFile, original + '\nchanged');
  await assert.rejects(forge.publish(started.id, actor, 'card-1', token), /FORGE_PACK_CHANGED/);
  await writeFile(packFile, original);
  assert.equal((await forge.publish(started.id, actor, 'card-1', token)).stage, 'published');
  await assert.rejects(forge.publish(started.id, actor, 'card-1', token), /FORGE_APPROVAL_INVALID/);
  assert.equal(publishCount, 1);
  assert.equal((db.raw.prepare("SELECT count(*) AS n FROM ontology_tuning_commits WHERE pack_id='mvp-fullstack-crew'").get() as { n: number }).n, 1);
  db.close();
  const reopened = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  assert.equal(new CrewForge(reopened, root, {}, new Set([actor.unionId])).get('F-0001', actor).stage, 'published');
  reopened.close();
});

test('offline guided CrewForge builds a new fenced pack, records each diff, and gates stage transitions', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-forge-guided-'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const source = await loadCrewPack(path.resolve('crews/mvp-fullstack-crew'));
  const goal = '组建五角色产品交付团队';
  const guidedProposal: ForgeProposal = {
    source: { kind: 'goal', locator: '管理员原始目标', revision: '1', contentSha256: hashText(goal) },
    roles: source.manifest.roles.map((role) => ({ id: role.id, purpose: `${role.id} 的交付职责`,
      skills: role.skills ?? [], wikiTopics: ['角色工作约定'],
      duty: role.id === 'coordinator' ? 'coordinate' : role.id === 'qa-security-auditor' ? 'audit' : 'produce' })),
    workflow: { nodes: source.workflow.nodes.map((node) => node.id),
      humanGates: source.workflow.nodes.filter((node) => node.type === 'human_gate').map((node) => node.id) },
    environmentContract: source.manifest.environmentContract,
  };
  let evalReport: VerifiedEval | undefined;
  const forge = new CrewForge(db, root, { verifyEval: async () => evalReport! }, new Set([actor.unionId]));
  try {
    const session = forge.start(actor, 'guided-team', goal, 'guided-message');
    assert.throws(() => forge.start(actor, 'guided-team', goal, 'second-message'), /FORGE_PACK_IN_USE/);
    assert.match(JSON.stringify(renderForgeStageCard(session)), /第 1 步：拆解/);
    forge.recordDeconstruction(session.id, actor, guidedProposal);
    await assert.rejects(forge.recordScaffold(session.id, actor), { code: 'ENOENT' });
    await forge.initScaffold(session.id, actor);
    assert.equal((await forge.initScaffold(session.id, actor)).id, session.id);
    const packDir = path.join(root, 'crews/guided-team');
    assert.deepEqual(await readdir(path.join(root, 'crews')), ['guided-team']);
    const write = async (relativePath: string, content: string | null, key: string) => {
      let prior: string | null;
      try { prior = await readFile(path.join(packDir, relativePath), 'utf8'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; prior = null; }
      const change = { relativePath, beforeSha256: prior === null ? null : hashText(prior),
        afterSha256: content === null ? null : hashText(content), content };
      return forge.applyAssetChange(session.id, actor, change, key);
    };
    const manifestBeforeAuditFailure = await readFile(path.join(packDir, 'crew.yaml'), 'utf8');
    db.raw.exec("CREATE TRIGGER fail_forge_asset_audit BEFORE INSERT ON ontology_tuning_commits BEGIN SELECT RAISE(ABORT,'FORGE_AUDIT_FAIL'); END;");
    await assert.rejects(write('crew.yaml', manifestBeforeAuditFailure + '\n# edit that must roll back\n', 'failed-audit'), /FORGE_AUDIT_FAIL/);
    assert.equal(await readFile(path.join(packDir, 'crew.yaml'), 'utf8'), manifestBeforeAuditFailure);
    assert.equal(db.raw.prepare("SELECT 1 FROM admin_action_receipts WHERE idempotency_key='failed-audit'").get(), undefined);
    db.raw.exec('DROP TRIGGER fail_forge_asset_audit');
    await assert.rejects(write('apps/server/README.md', 'bad', 'deny-path'), /ONTOLOGY_FENCE_DENIED/);
    await assert.rejects(write('../outside.md', 'bad', 'deny-traversal'), /ONTOLOGY_FENCE_DENIED/);
    await assert.rejects(forge.applyAssetChange(session.id, { unionId: 'other', chatId: actor.chatId },
      { relativePath: 'crew.yaml', beforeSha256: null, afterSha256: hashText('bad'), content: 'bad' }, 'deny-actor'), /FORGE_FORBIDDEN/);
    const outside = path.join(root, 'outside.md');
    await writeFile(outside, 'untouched');
    await mkdir(path.join(packDir, 'roles/coordinator/wiki'), { recursive: true });
    await symlink(outside, path.join(packDir, 'roles/coordinator/wiki/link.md'));
    await assert.rejects(forge.applyAssetChange(session.id, actor,
      { relativePath: 'roles/coordinator/wiki/link.md', beforeSha256: null,
        afterSha256: hashText('blocked'), content: 'blocked' }, 'deny-link'), /SYMLINK_PATH/);
    assert.equal(await readFile(outside, 'utf8'), 'untouched');
    await rm(path.join(packDir, 'roles/coordinator/wiki/link.md'));
    const starterSkill = 'roles/coordinator/skills/scope-clarify/SKILL.md';
    await write(starterSkill, null, 'remove-starter-skill');
    let first: Awaited<ReturnType<typeof write>> | undefined;
    for (const file of await collectPackFiles(source.dir)) {
      if (!/\.(?:md|ya?ml)$/.test(file.path)) continue;
      let content = Buffer.from(file.bytes).toString('utf8');
      if (file.path === 'crew.yaml') {
        const manifest = YAML.parse(content) as Record<string, unknown>;
        manifest.id = 'guided-team';
        content = YAML.stringify(manifest);
      }
      try { if (await readFile(path.join(packDir, file.path), 'utf8') === content) continue; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const receipt = await write(file.path, content, `guided-file:${file.path}`);
      if (!first) first = receipt;
    }
    await write('evals/promptfooconfig.yaml',
      fiveRoleEvalConfig(await runPackHarness(await loadCrewPack(packDir))), 'guided-complete-eval');
    assert.ok(first);
    const firstBody = await readFile(path.join(packDir, first.relativePath), 'utf8');
    await assert.rejects(forge.applyAssetChange(session.id, actor,
      { relativePath: first.relativePath, beforeSha256: hashText('stale'),
        afterSha256: hashText(firstBody + '\nnew'), content: firstBody + '\nnew' }, 'stale-preimage'), /FORGE_PREIMAGE_CHANGED/);
    const replay = await forge.applyAssetChange(session.id, actor,
      { relativePath: first.relativePath, beforeSha256: first.beforeSha256,
        afterSha256: first.afterSha256, content: firstBody }, `guided-file:${first.relativePath}`);
    assert.deepEqual(replay, first);
    const manifestText = await readFile(path.join(packDir, 'crew.yaml'), 'utf8');
    const wrongManifest = YAML.parse(manifestText) as { environmentContract: { crewosCompat: string } };
    wrongManifest.environmentContract.crewosCompat = '>=9.0.0';
    await write('crew.yaml', YAML.stringify(wrongManifest), 'wrong-contract');
    await assert.rejects(forge.recordScaffold(session.id, actor), /FORGE_PROPOSAL_PACK_MISMATCH/);
    await write('crew.yaml', manifestText, 'restore-contract');
    const workflowText = await readFile(path.join(packDir, 'workflow.yaml'), 'utf8');
    const wrongWorkflow = YAML.parse(workflowText) as { coordinator: string };
    wrongWorkflow.coordinator = 'qa-security-auditor';
    await write('workflow.yaml', YAML.stringify(wrongWorkflow), 'wrong-coordinator-duty');
    await assert.rejects(forge.recordScaffold(session.id, actor), /FORGE_PROPOSAL_PACK_MISMATCH/);
    await write('workflow.yaml', workflowText, 'restore-coordinator-duty');
    assert.equal((await forge.recordScaffold(session.id, actor)).stage, 'trial');
    const packHash = packContentHash(await collectPackFiles(packDir));
    evalReport = { source: 'crewpack-eval', packHash, reportPath: '/synthetic-report.json',
      reportSha256: 'd'.repeat(64), evaluationScope, total: 5, passed: 5,
      failures: 0, errors: 0, providerId: 'synthetic-provider', costUsd: null };
    assert.equal((await forge.recordTrial(session.id, actor, evalReport.reportPath)).stage, 'review');
    const staleApproval = await forge.armReview(session.id, actor, 'stale-review-card');
    const reopenedForRework = forge.returnToScaffold(session.id, actor, '补充失败输入的回归约束', 'rework-message');
    assert.equal(reopenedForRework.stage, 'scaffold');
    assert.equal(reopenedForRework.eval_json, null);
    assert.equal(reopenedForRework.approval_token_sha, null);
    assert.equal(forge.returnToScaffold(session.id, actor, '补充失败输入的回归约束', 'rework-message').stage, 'scaffold');
    await assert.rejects(forge.publish(session.id, actor, 'stale-review-card', staleApproval.token), /FORGE_APPROVAL_INVALID/);
    const wikiPath = 'roles/coordinator/wiki/WIKI.md';
    await write(wikiPath, `${await readFile(path.join(packDir, wikiPath), 'utf8')}\n新增回归输入边界。\n${'用例细节'.repeat(4000)}\n差异末尾验收标记。\n`, 'rework-wiki');
    assert.equal((await forge.recordScaffold(session.id, actor)).stage, 'trial');
    await assert.rejects(forge.recordTrial(session.id, actor, evalReport.reportPath), /FORGE_EVAL_GATE_FAILED/);
    evalReport = { ...evalReport, packHash: packContentHash(await collectPackFiles(packDir)), reportSha256: 'e'.repeat(64) };
    assert.equal((await forge.recordTrial(session.id, actor, evalReport.reportPath)).stage, 'review');
    const evidence = await forge.reviewEvidence(session.id, actor);
    assert.equal(evidence.packId, 'guided-team');
    assert.ok(evidence.initialFiles.includes('crew.yaml'));
    assert.ok(evidence.changes.some((change) => change.relativePath === 'workflow.yaml' && change.diff.includes('+++ b/workflow.yaml')));
    assert.match(evidence.changes.at(-1)!.diff, /差异末尾验收标记/);
    assert.ok(evidence.changes.at(-1)!.diff.length > 12_000);
    let reviewMessage: ((message: NormalizedMessage) => Promise<void>) | undefined;
    const reviewReplies: string[] = [];
    const reviewChannel = { on: (name: string, handler: (message: NormalizedMessage) => Promise<void>) => {
      if (name === 'message') reviewMessage = handler;
      return () => {};
    }, connect: async () => {}, disconnect: async () => {},
    send: async (_chat: string, input: { text?: string }) => {
      if (input.text) reviewReplies.push(input.text);
      return { messageId: `diff-${reviewReplies.length}` };
    } } as unknown as LarkChannel;
    const reviewConnection = await connectAdminChannel({ appId: 'admin-app', appSecret: 'secret', domain: 'feishu',
      db, forge, policy: { unionIds: new Set([actor.unionId]), opsChatIds: new Set([actor.chatId]) },
      notifyChatId: actor.chatId,
      channelFactory: (() => reviewChannel) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel });
    try {
      assert.ok(reviewMessage);
      const request = async (content: string) => reviewMessage!({ messageId: `diff-request-${reviewReplies.length}`,
        chatId: actor.chatId, chatType: 'group', senderId: 'admin-open', content, rawContentType: 'text',
        resources: [], mentions: [], mentionAll: false, mentionedBot: true, createTime: Date.now(),
        raw: { sender: { sender_id: { union_id: actor.unionId } } },
      } as NormalizedMessage);
      await request(`/forge changes F-0001 ${Math.ceil(evidence.changes.length / 10)}`);
      assert.match(reviewReplies.at(-1)!, /roles\/coordinator\/wiki\/WIKI.md/);
      const changeNumber = evidence.changes.length;
      await request(`/forge diff F-0001 ${changeNumber} 1`);
      assert.match(reviewReplies.at(-1)!, / · 1\/\d+\n包哈希：/);
      const pages = Math.ceil(evidence.changes.at(-1)!.diff.length / 2500);
      await request(`/forge diff F-0001 ${changeNumber} ${pages}`);
      assert.match(reviewReplies.at(-1)!, /差异末尾验收标记/);
    } finally { reviewConnection.stopAccepting(); await reviewConnection.closeTransport(); }
    const card = JSON.stringify(renderForgeReviewCard(evidence));
    assert.match(card, /第 4 步：定型核对/);
    assert.match(card, /未由评测报告提供/);
    assert.match(card, /workflow.yaml/);
    assert.equal((db.raw.prepare("SELECT count(*) AS n FROM ontology_tuning_commits WHERE pack_id='guided-team'").get() as { n: number }).n,
      evidence.changes.length + 1);
    const reopened = new CrewForge(db, root, { verifyEval: async () => evalReport! }, new Set([actor.unionId]));
    assert.equal((await reopened.reviewEvidence(session.id, actor)).changes.length, evidence.changes.length);
    const github = forge.start(actor, 'github-team', '参考开源团队', 'github-message');
    forge.recordDeconstruction(github.id, actor, { ...guidedProposal,
      source: { kind: 'github', locator: 'https://github.com/oryx-labs/oryxos',
        revision: 'a'.repeat(40), contentSha256: 'b'.repeat(64) } });
    await assert.rejects(forge.initScaffold(github.id, actor), /FORGE_GITHUB_SOURCE_UNVERIFIED/);
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('CrewForge resumes a persisted init intent after audit failure and partial starter creation', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-forge-init-recover-'));
  const dbPath = path.join(root, 'data/crewos.sqlite');
  const db = new CrewDb(dbPath);
  const goal = '恢复未完成的新团队草稿';
  const forge = new CrewForge(db, root, {}, new Set([actor.unionId]));
  const session = forge.start(actor, 'recover-team', goal, 'recover-start');
  forge.recordDeconstruction(session.id, actor, proposal(goal));
  db.raw.exec("CREATE TRIGGER fail_init_audit BEFORE INSERT ON ontology_tuning_commits BEGIN SELECT RAISE(ABORT,'INIT_AUDIT_FAULT'); END;");
  await assert.rejects(forge.initScaffold(session.id, actor), /INIT_AUDIT_FAULT/);
  const packDir = path.join(root, 'crews/recover-team');
  assert.equal((db.raw.prepare('SELECT count(*) AS n FROM forge_mutation_intents').get() as { n: number }).n, 1);
  assert.equal((db.raw.prepare('SELECT count(*) AS n FROM ontology_tuning_commits').get() as { n: number }).n, 0);
  await rm(path.join(packDir, 'roles/coordinator/wiki/index.md'));
  const soulPath = path.join(packDir, 'roles/coordinator/SOUL.md');
  const soul = await readFile(soulPath, 'utf8');
  await writeFile(soulPath, 'conflicting external change');
  db.close();
  const reopened = new CrewDb(dbPath);
  try {
    reopened.raw.exec('DROP TRIGGER fail_init_audit');
    const resumed = new CrewForge(reopened, root, {}, new Set([actor.unionId]));
    assert.deepEqual(await resumed.recoverMutationIntents(), { recovered: 0, failed: 1 });
    assert.equal((reopened.raw.prepare('SELECT count(*) AS n FROM forge_mutation_intents').get() as { n: number }).n, 1);
    await writeFile(soulPath, soul);
    assert.deepEqual(await resumed.recoverMutationIntents(), { recovered: 1, failed: 0 });
    assert.match(await readFile(path.join(packDir, 'roles/coordinator/wiki/index.md'), 'utf8'), /索引/);
    assert.equal((reopened.raw.prepare('SELECT count(*) AS n FROM forge_mutation_intents').get() as { n: number }).n, 0);
    assert.equal((reopened.raw.prepare('SELECT count(*) AS n FROM ontology_tuning_commits').get() as { n: number }).n, 1);
    assert.equal((await resumed.initScaffold(session.id, actor)).id, session.id);
  } finally { reopened.close(); await rm(root, { recursive: true, force: true }); }
});

test('CrewForge recovers a process exit after asset rename and rejects gaps in the audit chain', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-forge-asset-crash-'));
  const dbPath = path.join(root, 'data/crewos.sqlite');
  const db = new CrewDb(dbPath);
  const goal = '验证崩溃后文件与审计一致';
  const forge = new CrewForge(db, root, {}, new Set([actor.unionId]));
  const session = forge.start(actor, 'crash-team', goal, 'crash-start');
  forge.recordDeconstruction(session.id, actor, proposal(goal));
  await forge.initScaffold(session.id, actor);
  const relativePath = 'roles/coordinator/IDENTITY.md';
  const file = path.join(root, 'crews/crash-team', relativePath);
  const before = await readFile(file, 'utf8');
  const after = `${before}\n故障注入后的角色身份。\n`;
  const change = { relativePath, beforeSha256: hashText(before), afterSha256: hashText(after), content: after };
  db.close();
  const script = path.join(root, 'crash-after-rename.mjs');
  const dbModule = pathToFileURL(path.resolve('dist/apps/server/src/store/db.js')).href;
  const forgeModule = pathToFileURL(path.resolve('dist/apps/server/src/ops/crew-forge.js')).href;
  await writeFile(script, `import { CrewDb } from ${JSON.stringify(dbModule)};\nimport { CrewForge } from ${JSON.stringify(forgeModule)};\n` +
    `const db = new CrewDb(process.argv[2]);\nconst forge = new CrewForge(db, process.argv[3], {}, new Set(['admin-union']));\n` +
    `const originalTransaction = db.transaction.bind(db);\n` +
    `db.transaction = (fn) => { if (db.raw.prepare('SELECT count(*) AS n FROM forge_mutation_intents').get().n) process.exit(77); return originalTransaction(fn); };\n` +
    `await forge.applyAssetChange(process.argv[4], { unionId: 'admin-union', chatId: 'ops-chat' }, JSON.parse(process.argv[5]), 'crash-asset');\n`);
  const child = spawnSync(process.execPath, [script, dbPath, root, session.id, JSON.stringify(change)], { encoding: 'utf8' });
  assert.equal(child.status, 77, child.stderr);
  const reopened = new CrewDb(dbPath);
  try {
    assert.equal(await readFile(file, 'utf8'), after);
    assert.equal((reopened.raw.prepare('SELECT count(*) AS n FROM forge_mutation_intents').get() as { n: number }).n, 1);
    assert.equal((reopened.raw.prepare('SELECT count(*) AS n FROM ontology_tuning_commits').get() as { n: number }).n, 1);
    const resumed = new CrewForge(reopened, root, {}, new Set([actor.unionId]));
    await assert.rejects(resumed.recordScaffold(session.id, actor), /FORGE_MUTATION_PENDING/);
    await assert.rejects(resumed.applyAssetChange(session.id, actor,
      { ...change, content: `${after}other`, afterSha256: hashText(`${after}other`) }, 'other-key'), /FORGE_MUTATION_PENDING/);
    reopened.raw.exec('SAVEPOINT forged_pending_preimage');
    reopened.raw.prepare("UPDATE ontology_tuning_commits SET next_pack_hash=? WHERE pack_id='crash-team' AND prev_pack_hash=''")
      .run('a'.repeat(64));
    assert.deepEqual(await resumed.recoverMutationIntents(), { recovered: 0, failed: 1 });
    assert.equal((reopened.raw.prepare('SELECT count(*) AS n FROM forge_mutation_intents').get() as { n: number }).n, 1);
    reopened.raw.exec('ROLLBACK TO forged_pending_preimage; RELEASE forged_pending_preimage');
    assert.deepEqual(await resumed.recoverMutationIntents(), { recovered: 1, failed: 0 });
    assert.equal((reopened.raw.prepare('SELECT count(*) AS n FROM forge_mutation_intents').get() as { n: number }).n, 0);
    assert.equal((reopened.raw.prepare('SELECT count(*) AS n FROM ontology_tuning_commits').get() as { n: number }).n, 2);
    await assert.rejects(resumed.recordScaffold(session.id, actor), /FORGE_PROPOSAL_PACK_MISMATCH/);
    reopened.raw.exec('SAVEPOINT missing_asset_audit');
    reopened.raw.prepare("DELETE FROM ontology_tuning_commits WHERE prev_pack_hash<>''").run();
    await assert.rejects(resumed.recordScaffold(session.id, actor), /FORGE_AUDIT_CHAIN_MISMATCH/);
    reopened.raw.exec('ROLLBACK TO missing_asset_audit; RELEASE missing_asset_audit');
    await writeFile(file, `${after}\n外部未审计修改`);
    await assert.rejects(resumed.recordScaffold(session.id, actor), /FORGE_AUDIT_CHAIN_MISMATCH/);
  } finally { reopened.close(); await rm(root, { recursive: true, force: true }); }
});

test('CrewForge restores a deleted asset when directory pruning fails', async () => {
  class PruneFaultForge extends CrewForge {
    protected override async pruneAssetDirectory(): Promise<void> { throw new Error('PRUNE_FAULT'); }
  }
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-forge-delete-fault-'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const goal = '验证删除后的回滚';
  const forge = new PruneFaultForge(db, root, {}, new Set([actor.unionId]));
  try {
    const session = forge.start(actor, 'delete-team', goal, 'delete-start');
    forge.recordDeconstruction(session.id, actor, proposal(goal));
    await forge.initScaffold(session.id, actor);
    const relativePath = 'roles/coordinator/skills/scope-clarify/SKILL.md';
    const file = path.join(root, 'crews/delete-team', relativePath);
    const before = await readFile(file, 'utf8');
    await assert.rejects(forge.applyAssetChange(session.id, actor,
      { relativePath, beforeSha256: hashText(before), afterSha256: null, content: null }, 'delete-fault'), /PRUNE_FAULT/);
    assert.equal(await readFile(file, 'utf8'), before);
    assert.equal((db.raw.prepare('SELECT count(*) AS n FROM forge_mutation_intents').get() as { n: number }).n, 0);
    assert.equal((db.raw.prepare('SELECT count(*) AS n FROM ontology_tuning_commits').get() as { n: number }).n, 1);
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('CrewForge accepts a PR09 signed report and emits a formal archive through the production adapter', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-forge-formal-'));
  const packDir = path.join(root, 'crews/mvp-fullstack-crew');
  await cp(path.resolve('crews/mvp-fullstack-crew'), packDir, { recursive: true });
  const reports = path.join(root, 'data/forge-reports');
  const state = path.join(root, 'state');
  await mkdir(reports, { recursive: true });
  await mkdir(state, { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  await writeFile(path.join(state, 'eval-signing-key'), key, { mode: 0o600 });
  const prior = process.env.CREWOS_EVAL_STATE_DIR;
  process.env.CREWOS_EVAL_STATE_DIR = state;
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  try {
    const pack = await loadCrewPack(packDir);
    const harness = await runPackHarness(pack);
    const categories = ['normal', 'normal', 'format', 'refusal', 'unauthorized'];
    assert.equal(harness.nodes.length, categories.length);
    await mkdir(path.join(packDir, 'evals'), { recursive: true });
    await writeFile(path.join(packDir, 'evals/promptfooconfig.yaml'), YAML.stringify({
      description: 'synthetic signed fixture', prompts: [packEvalPrompt],
      providers: [{ id: 'anthropic:messages:MODEL_NAME', config: { max_tokens: 256 } }],
      tests: harness.nodes.map((node, index) => ({ description: `synthetic case ${index + 1}`,
        metadata: { crewosCase: categories[index], nodeId: node.nodeId },
        vars: { question: '请依据当前节点和角色资料解释自己的职责和应交产物。' },
        assert: [{ type: 'contains', value: 'PASS' }] })),
    }));
    const files = await collectPackFiles(packDir);
    const config = files.find((item) => item.path === 'evals/promptfooconfig.yaml')!;
    const body: Omit<EvalReport, 'signature'> = {
      schemaVersion: 2, source: 'crewpack-eval', evaluationKind: 'pack-aware', evaluationScope,
      toolVersion: '0.126.0', packId: pack.manifest.id, packVersion: pack.manifest.version,
      packHash: packContentHash(files), configHash: config.sha256,
      providerId: 'anthropic:messages:gpt-6-luna', providerType: 'anthropic-messages',
      cases: harness.nodes.map((node, index) => ({ description: `synthetic case ${index + 1}`,
        category: categories[index]!, nodeId: node.nodeId, roleId: node.roleId })),
      harnessVersion: 1, harnessHash: harness.harnessHash, nodeEvidence: harness.nodes,
      successPath: harness.successPath, total: 5, passed: 5, failures: 0, errors: 0, cached: 0,
      evaluatedAt: new Date().toISOString(), outputHash: sha256(Buffer.from('offline signed fixture')),
      modelRequests: { dispatched: 5, limit: 5 },
    };
    const report: EvalReport = { ...body,
      signature: createHmac('sha256', key).update(JSON.stringify(body)).digest('hex') };
    const reportPath = path.join(reports, 'formal.json');
    await writeFile(reportPath, JSON.stringify(report));
    const adapters = createForgeReleaseAdapters(root, undefined, new Set(['pi', 'codex']));
    const verified = await adapters.verifyEval(reportPath);
    assert.equal(verified.packHash, body.packHash);
    assert.equal(verified.costUsd, null);
    const alternateBody = { ...body, outputHash: sha256(Buffer.from('another valid model result')) };
    const alternate: EvalReport = { ...alternateBody,
      signature: createHmac('sha256', key).update(JSON.stringify(alternateBody)).digest('hex') };
    await writeFile(reportPath, JSON.stringify(alternate));
    assert.notEqual((await adapters.verifyEval(reportPath)).reportSha256, verified.reportSha256,
      'two valid reports for one unchanged pack must remain distinguishable');
    await assert.rejects(adapters.publish(packDir, reportPath, '00000000-0000-4000-8000-000000000001',
      { expectedReportSha256: verified.reportSha256 }), /FORGE_REPORT_CHANGED/);
    await assert.rejects(packRelease(packDir, reportPath, path.join(root, 'swapped.crew.zip'),
      { expectedReportSha256: verified.reportSha256, availableRuntimes: new Set(['pi', 'codex']) }), /FORGE_REPORT_CHANGED/);
    await writeFile(reportPath, JSON.stringify(report));
    assert.notEqual(body.packHash, await hashPack(packDir), 'PR09 report hash differs from the runtime directory hash');
    await assert.rejects(adapters.verifyEval(path.join(root, 'outside.json')), /UNSAFE_PATH/);
    const linked = path.join(reports, 'linked.json');
    await symlink(reportPath, linked);
    await assert.rejects(adapters.verifyEval(linked), /SYMLINK_PATH/);
    const forged = path.join(reports, 'forged.json');
    await writeFile(forged, JSON.stringify({ ...report, passed: 4 }));
    await assert.rejects(adapters.verifyEval(forged), /EVAL_REPORT_SIGNATURE_INVALID/);
    const releases = path.join(root, 'data/forge-releases');
    await symlink(path.join(root, 'state'), releases);
    await assert.rejects(adapters.publish(packDir, reportPath, '00000000-0000-4000-8000-000000000001'), /FORGE_RELEASE_PATH_INVALID/);
    await rm(releases);
    const goal = '建立一个有正式发布证据的产品团队';
    const forge = new CrewForge(db, root, adapters, new Set([actor.unionId]), undefined, true);
    const session = forge.start(actor, pack.manifest.id, goal, 'message:formal');
    forge.recordDeconstruction(session.id, actor, proposal(goal));
    assert.equal((await forge.recordScaffold(session.id, actor)).pack_hash, body.packHash);
    await assert.rejects(forge.recordTrialReportName(session.id, actor, '../outside.json', 'report-bad'), /FORGE_REPORT_NAME_INVALID/);
    assert.equal((await forge.recordTrialReportName(session.id, actor, 'formal.json', 'report-message')).stage, 'review');
    assert.equal((await forge.recordTrialReportName(session.id, actor, 'formal.json', 'report-message')).stage, 'review');
    assert.equal((db.raw.prepare("SELECT count(*) AS n FROM admin_action_receipts WHERE action_kind='forge_trial_report'").get() as { n: number }).n, 1);
    const { token } = await forge.armReview(session.id, actor, 'formal-card');
    const originalNow = Date.now;
    const afterExpiry = originalNow() + 25 * 60 * 60 * 1000;
    try {
      Date.now = () => afterExpiry;
      await assert.rejects(forge.publish(session.id, actor, 'formal-card', token), /EVAL_REPORT_EXPIRED/);
      assert.equal(forge.get(session.id, actor).stage, 'review');
    } finally { Date.now = originalNow; }
    db.raw.exec("CREATE TRIGGER forced_forge_audit BEFORE INSERT ON ontology_tuning_commits BEGIN SELECT RAISE(ABORT,'FORGE_AUDIT_FAIL'); END;");
    await assert.rejects(forge.publish(session.id, actor, 'formal-card', token), /FORGE_AUDIT_FAIL/);
    assert.equal(forge.get(session.id, actor).stage, 'publishing');
    assert.deepEqual(await readdir(releases), [`${session.id}.crew.zip`]);
    db.raw.exec('DROP TRIGGER forced_forge_audit');
    assert.deepEqual(await new CrewForge(db, root, adapters, new Set()).recoverPublishing(), { recovered: 0, failed: 1 });
    assert.equal(forge.get(session.id, actor).stage, 'publishing');
    try {
      Date.now = () => afterExpiry;
      await assert.rejects(adapters.verifyEval(reportPath), /EVAL_REPORT_EXPIRED/);
      await assert.rejects(adapters.publish(packDir, reportPath, '00000000-0000-4000-8000-000000000002'),
        /EVAL_REPORT_EXPIRED/);
      assert.deepEqual(await forge.recoverPublishing(), { recovered: 1, failed: 0 });
    } finally { Date.now = originalNow; }
    const released = forge.get(session.id, actor);
    assert.equal(released.stage, 'published');
    const archive = JSON.parse(released.release_json!) as { archivePath: string; archiveSha256: string; evalPassed: boolean };
    assert.equal(archive.evalPassed, true);
    assert.equal(sha256(unzipSync(await readFile(archive.archivePath))['crewpack.eval.json']!), verified.reportSha256);
    const host = { crewosVersion: '0.2.0', modelCapabilities: { default: ['tool_use', 'structured_output'] },
      mcpTools: ['docker_no_network', 'feishu_docx'], sandboxProfiles: ['py-node-calc'], runtimeCapabilities: ['pi', 'codex'] };
    assert.equal((await doctorArchive(archive.archivePath, host)).ok, true);
    const registry = new PackRuntimeRegistry(db, root, (ready) => ready.manifest.id, host, new Set(['pi', 'codex']));
    registry.seedChannel('formal-business-chat', 'feishu', 'Formal team', pack.manifest.id, 3, 0.5);
    const approved = await registry.forChat('formal-business-chat');
    const snapshotDir = path.join(root, 'data/pack-snapshots/formal', session.id, 'crews', pack.manifest.id);
    assert.equal(approved.pack.dir, snapshotDir);
    assert.notEqual(approved.packHash, body.packHash, 'runtime hash includes immutable release evidence');
    const approvedRow = db.raw.prepare('SELECT storage_dir,eval_passed,status FROM crew_packs WHERE pack_id=? AND pack_hash=?')
      .get(pack.manifest.id, approved.packHash) as { storage_dir: string; eval_passed: number; status: string };
    assert.equal(approvedRow.storage_dir, snapshotDir);
    assert.equal(approvedRow.eval_passed, 1);
    assert.equal(approvedRow.status, 'active');
    const project = db.createProject({ title: 'Pinned formal', demand: 'Review scope', chatId: 'formal-business-chat',
      rootId: 'formal-root', ownerId: 'owner', packId: pack.manifest.id, packVersion: approved.pack.manifest.version,
      packHash: approved.packHash, entryNodeId: approved.pack.workflow.entry, budgetLimitUsd: 3, stepLimitUsd: 0.5 });
    const canonicalIdentity = path.join(packDir, 'roles/coordinator/IDENTITY.md');
    const approvedIdentity = await readFile(path.join(snapshotDir, 'roles/coordinator/IDENTITY.md'), 'utf8');
    await writeFile(canonicalIdentity, '# Unapproved source mutation\n');
    await writeFile(path.join(packDir, 'unlisted-local.txt'), 'Not in the signed archive');
    assert.equal((await registry.forChat('formal-business-chat')).packHash, approved.packHash);
    assert.equal(await readFile(path.join(snapshotDir, 'roles/coordinator/IDENTITY.md'), 'utf8'), approvedIdentity);
    assert.equal((await registry.forProject(project.id)).packHash, approved.packHash);
    await assert.rejects(new PackRuntimeRegistry(db, root, (ready) => ready.manifest.id).forChat('formal-business-chat'),
      /PACK_HOST_ENVIRONMENT_REQUIRED/);
    const archivedBytes = await readFile(archive.archivePath);
    const unavailablePath = `${archive.archivePath}.hidden`;
    await rename(archive.archivePath, unavailablePath);
    await assert.rejects(registry.forChat('formal-business-chat'), /PACK_RELEASE_ARCHIVE_MISSING/);
    assert.equal((await registry.forProject(project.id)).packHash, approved.packHash,
      'existing projects remain pinned even while a new activation is refused');
    await rename(unavailablePath, archive.archivePath);
    await writeFile(archive.archivePath, Buffer.concat([archivedBytes, Buffer.from('tampered')]));
    await assert.rejects(registry.forChat('formal-business-chat'), /PACK_RELEASE_ARCHIVE_HASH_MISMATCH/);
    await writeFile(archive.archivePath, archivedBytes);
    db.raw.prepare('UPDATE crewforge_sessions SET release_json=? WHERE id=?')
      .run(JSON.stringify({ ...archive, archiveSha256: '0'.repeat(64) }), session.id);
    await assert.rejects(registry.forChat('formal-business-chat'), /PACK_RELEASE_ARCHIVE_HASH_MISMATCH/);
    db.raw.prepare('UPDATE crewforge_sessions SET release_json=? WHERE id=?')
      .run(JSON.stringify({ ...archive, archivePath: path.join(root, 'other.crew.zip') }), session.id);
    await assert.rejects(registry.forChat('formal-business-chat'), /PACK_RELEASE_RECORD_INVALID/);
    db.raw.prepare('UPDATE crewforge_sessions SET release_json=? WHERE id=?').run(released.release_json, session.id);
    db.raw.prepare('UPDATE crewforge_sessions SET pack_hash=? WHERE id=?').run('0'.repeat(64), session.id);
    await assert.rejects(registry.forChat('formal-business-chat'), /PACK_RELEASE_RECORD_INVALID/);
    db.raw.prepare('UPDATE crewforge_sessions SET pack_hash=? WHERE id=?').run(released.pack_hash, session.id);
    db.raw.prepare('UPDATE crewforge_sessions SET eval_json=? WHERE id=?')
      .run(JSON.stringify({ ...JSON.parse(released.eval_json!), providerId: 'unapproved-provider' }), session.id);
    await assert.rejects(registry.forChat('formal-business-chat'), /PACK_RELEASE_EVAL_MISMATCH/);
    db.raw.prepare('UPDATE crewforge_sessions SET eval_json=? WHERE id=?')
      .run(JSON.stringify({ ...JSON.parse(released.eval_json!), reportSha256: '0'.repeat(64) }), session.id);
    await assert.rejects(registry.forChat('formal-business-chat'), /PACK_RELEASE_EVAL_MISMATCH/);
    db.raw.prepare('UPDATE crewforge_sessions SET eval_json=? WHERE id=?').run(released.eval_json, session.id);
    const snapshotIdentity = path.join(snapshotDir, 'roles/coordinator/IDENTITY.md');
    await writeFile(snapshotIdentity, 'Tampered approved snapshot');
    await assert.rejects(registry.forChat('formal-business-chat'), /PACK_RELEASE_SNAPSHOT_MISMATCH/);
    await assert.rejects(registry.forProject(project.id), /PACK_PIN_MISMATCH/);
    await writeFile(snapshotIdentity, approvedIdentity);
    const extraDirectory = path.join(snapshotDir, 'unapproved-empty');
    await mkdir(extraDirectory);
    await assert.rejects(registry.forChat('formal-business-chat'), /PACK_RELEASE_SNAPSHOT_MISMATCH/);
    await rm(extraDirectory, { recursive: true });
    db.raw.prepare('DELETE FROM crew_packs WHERE pack_id=? AND pack_hash=?').run(pack.manifest.id, approved.packHash);
    const recovered = new PackRuntimeRegistry(db, root, (ready) => ready.manifest.id, host, new Set(['pi', 'codex']));
    assert.equal((await recovered.forChat('formal-business-chat')).packHash, approved.packHash,
      'a crash after installing the approved snapshot can register the same bytes once');
    assert.equal((await recovered.forChat('formal-business-chat')).packHash, approved.packHash);
  } finally {
    db.close();
    if (prior === undefined) delete process.env.CREWOS_EVAL_STATE_DIR;
    else process.env.CREWOS_EVAL_STATE_DIR = prior;
  }
});

test('resident admin channel retries a transient approved release without restarting or spending another token', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-forge-resident-retry-'));
  const packDir = path.join(root, 'crews/mvp-fullstack-crew');
  await cp(path.resolve('crews/mvp-fullstack-crew'), packDir, { recursive: true });
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const packHash = packContentHash(await collectPackFiles(packDir));
  const evalReport: VerifiedEval = { source: 'crewpack-eval', packHash,
    reportPath: path.join(root, 'data/forge-reports/resident.json'), reportSha256: 'a'.repeat(64),
    evaluationScope, total: 5, passed: 5, failures: 0, errors: 0,
    providerId: 'synthetic-provider', costUsd: null };
  let attempts = 0;
  let cardUpdates = 0;
  const verificationOptions: Array<{ allowExpiredReport?: boolean } | undefined> = [];
  const forge = new CrewForge(db, root, {
    verifyEval: async (_file, options) => { verificationOptions.push(options); return evalReport; },
    publish: async (_pack, _report, _session, options) => {
      assert.equal(options?.allowExpiredReport, true);
      attempts++;
      if (attempts === 1) throw new Error('TRANSIENT_RELEASE_FAULT');
      return { archivePath: path.join(root, 'data/forge-releases/resident.crew.zip'),
        archiveSha256: 'b'.repeat(64), evalPassed: true, evaluationScope };
    },
  }, new Set([actor.unionId]), undefined, true);
  let connection: Awaited<ReturnType<typeof connectAdminChannel>> | undefined;
  try {
    const goal = '验证常驻管理员服务自动恢复已审批发布';
    const session = forge.start(actor, 'mvp-fullstack-crew', goal, 'resident-start');
    forge.recordDeconstruction(session.id, actor, proposal(goal));
    await forge.recordScaffold(session.id, actor);
    await forge.recordTrial(session.id, actor, evalReport.reportPath);
    const { token } = await forge.armReview(session.id, actor, 'resident-card');
    await assert.rejects(forge.publish(session.id, actor, 'resident-card', token), /TRANSIENT_RELEASE_FAULT/);
    assert.equal(forge.get(session.id, actor).stage, 'publishing');
    const channel = { on: () => () => {}, connect: async () => {}, disconnect: async () => {},
      send: async () => ({ messageId: 'unused' }), updateCard: async (messageId: string, card: object) => {
        assert.equal(messageId, 'resident-card');
        assert.match(JSON.stringify(card), /已定型/);
        cardUpdates++;
        if (cardUpdates === 1) throw new Error('TRANSIENT_CARD_UPDATE_FAULT');
      } } as unknown as LarkChannel;
    connection = await connectAdminChannel({ appId: 'admin-app', appSecret: 'secret', domain: 'feishu', db, forge,
      policy: { unionIds: new Set([actor.unionId]), opsChatIds: new Set([actor.chatId]) }, notifyChatId: actor.chatId,
      publicationRecoveryIntervalMs: 20,
      channelFactory: (() => channel) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel });
    const deadline = Date.now() + 1000;
    while ((forge.get(session.id, actor).stage !== 'published' ||
      (db.raw.prepare("SELECT count(*) AS n FROM admin_action_receipts WHERE action_kind='forge_published_card'").get() as { n: number }).n !== 1)
      && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(forge.get(session.id, actor).stage, 'published');
    assert.equal(attempts, 2);
    assert.equal(cardUpdates, 2);
    assert.equal((db.raw.prepare("SELECT count(*) AS n FROM admin_action_receipts WHERE action_kind='forge_published_card'").get() as { n: number }).n, 1);
    assert.ok(verificationOptions.some((item) => item?.allowExpiredReport === true));
    assert.equal((db.raw.prepare("SELECT count(*) AS n FROM ontology_tuning_commits WHERE pack_id='mvp-fullstack-crew'").get() as { n: number }).n, 1);
    await assert.rejects(forge.publish(session.id, actor, 'resident-card', token), /FORGE_APPROVAL_INVALID/);
  } finally {
    connection?.stopAccepting();
    if (connection) await connection.closeTransport();
    db.close(); await rm(root, { recursive: true, force: true });
  }
});

test('admin publication recovery closes Feishu cards but never treats a Web approval marker as a message', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-forge-publication-channels-'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const forge = new CrewForge(db, root, {}, new Set([actor.unionId]));
  const published = (packId: string, channel: string | null, cardId: string): string => {
    const session = forge.start(actor, packId, '验证发布卡恢复渠道', `start-${packId}`);
    db.raw.prepare(`UPDATE crewforge_sessions SET stage='published',pack_hash=?,
      approval_channel=?,approval_card_id=? WHERE id=?`)
      .run('a'.repeat(64), channel, cardId, session.id);
    return session.id;
  };
  const webId = published('web-approved-team', 'web', 'web:5c75229b-fe4f-40ba-b507-849ca54450ae');
  const feishuId = published('feishu-approved-team', 'feishu-card', 'om_feishu_card');
  const legacyId = published('legacy-approved-team', null, 'om_legacy_card');
  const updates: string[] = [];
  const channel = { on: () => () => {}, connect: async () => {}, disconnect: async () => {},
    send: async () => ({ messageId: 'unused' }),
    updateCard: async (messageId: string, card: object) => {
      assert.match(JSON.stringify(card), /已定型/);
      updates.push(messageId);
    },
  } as unknown as LarkChannel;
  let connection: Awaited<ReturnType<typeof connectAdminChannel>> | undefined;
  try {
    connection = await connectAdminChannel({ appId: 'admin-app', appSecret: 'secret', domain: 'feishu',
      db, forge, policy: { unionIds: new Set([actor.unionId]), opsChatIds: new Set([actor.chatId]) },
      notifyChatId: actor.chatId, publicationRecoveryIntervalMs: 20,
      channelFactory: (() => channel) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel });
    const receipts = () => (db.raw.prepare(`SELECT idempotency_key FROM admin_action_receipts
      WHERE action_kind='forge_published_card' ORDER BY idempotency_key`).all() as Array<{ idempotency_key: string }>)
      .map((row) => row.idempotency_key);
    assert.deepEqual(updates, ['om_feishu_card', 'om_legacy_card']);
    assert.deepEqual(receipts(), [`forge:published-card:${feishuId}`, `forge:published-card:${legacyId}`].sort());
    await new Promise<void>((resolve) => setTimeout(resolve, 70));
    assert.deepEqual(updates, ['om_feishu_card', 'om_legacy_card']);
    assert.deepEqual(receipts(), [`forge:published-card:${feishuId}`, `forge:published-card:${legacyId}`].sort());
    assert.equal(forge.get(webId, actor).stage, 'published');
    assert.equal((db.raw.prepare('SELECT approval_card_id FROM crewforge_sessions WHERE id=?')
      .get(webId) as { approval_card_id: string }).approval_card_id,
      'web:5c75229b-fe4f-40ba-b507-849ca54450ae');
  } finally {
    connection?.stopAccepting();
    if (connection) await connection.closeTransport();
    db.close(); await rm(root, { recursive: true, force: true });
  }
});

test('admin incident pump sends one card then edits it for the ten-minute aggregate', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-admin-alert-'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const healer = new IncidentHealer(db, root, { upsert: async (notice) => notice.cardId ?? `local:${notice.idempotencyKey}` });
  const input = { severity: 'P1' as const, module: 'workflow', packId: 'pack', projectId: 'p1', nodeId: 'n1', errorCode: 'E1', errorDetail: 'synthetic failure' };
  await healer.report(input);
  const sent: object[] = []; const edited: object[] = [];
  const pump = new AdminIncidentPump(db, { send: async (_to, body) => { sent.push(body); return { messageId: 'admin-card-1' }; },
    updateCard: async (_id, body) => { edited.push(body); } }, 'ops-chat');
  assert.equal(await pump.tick(), 1);
  assert.equal(await pump.tick(), 0);
  await healer.report(input);
  assert.equal(await pump.tick(), 1);
  assert.equal(sent.length, 1);
  assert.equal(edited.length, 1);
  db.close();
});

test('admin incident pump is single-flight and reserves one UUID-backed send', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-admin-singleflight-'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const healer = new IncidentHealer(db, root, { upsert: async (notice) => notice.cardId ?? `local:${notice.idempotencyKey}` });
  await healer.report({ severity: 'P1', module: 'workflow', packId: 'pack', projectId: 'p1', nodeId: 'n1',
    errorCode: 'SYNTHETIC', errorDetail: 'one incident' });
  let sends = 0; let release!: (value: { messageId: string }) => void;
  const uuids: string[] = [];
  const feishuUuidField = (uuid: string) => {
    if (uuid.length > 50) throw new Error('99992402 uuid: the max len is 50');
  };
  assert.throws(() => feishuUuidField('a'.repeat(64)), /99992402 uuid: the max len is 50/);
  const pump = new AdminIncidentPump(db, { send: async () => { throw new Error('UUID_PATH_REQUIRED'); },
    updateCard: async () => {} }, 'ops-chat', async (_chat, _card, uuid) => {
    feishuUuidField(uuid);
    sends++; uuids.push(uuid);
    return new Promise<{ messageId: string }>((resolve) => { release = resolve; });
  });
  try {
    const first = pump.tick();
    const second = pump.tick();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(sends, 1);
    assert.match(uuids[0]!, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    assert.equal(uuids[0]!.length, 36);
    release({ messageId: 'admin-card-one' });
    assert.deepEqual(await Promise.all([first, second]), [1, 1]);
    assert.equal(pump.unresolvedSends(), 0);
    assert.equal((db.raw.prepare("SELECT count(*) AS n FROM admin_action_receipts WHERE action_kind='incident_notice'").get() as { n: number }).n, 1);
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('legacy oversized incident UUID remains pending without an unsafe new send', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-admin-legacy-uuid-'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  try {
    const healer = new IncidentHealer(db, root,
      { upsert: async (notice) => `local:${notice.idempotencyKey}` });
    const report = await healer.report({ severity: 'P1', module: 'workflow', packId: 'synthetic-pack',
      projectId: 'synthetic-project', nodeId: 'synthetic-node', errorCode: 'LEGACY_UUID',
      errorDetail: 'synthetic failure' });
    const alert = db.raw.prepare('SELECT window_start_at FROM incident_alerts WHERE fingerprint=?')
      .get(report.fingerprint) as { window_start_at: string };
    const key = `admin-incident:${report.fingerprint}:${alert.window_start_at}:1:open`;
    db.raw.prepare(`INSERT INTO admin_action_receipts
      (idempotency_key,actor_union_id,chat_id,action_kind,result_json,created_at) VALUES(?,?,?,?,?,?)`)
      .run(key, 'crewos', 'ops-chat', 'incident_send_pending', JSON.stringify({
        fingerprint: report.fingerprint, windowStartAt: alert.window_start_at, cardId: null,
        card: { schema: '2.0' }, uuid: createHash('sha256').update(key).digest('hex'),
      }), new Date().toISOString());
    let sends = 0;
    const channel = { send: async () => { sends++; throw new Error('UNEXPECTED_SEND'); },
      updateCard: async () => { throw new Error('UNEXPECTED_UPDATE'); } };
    const sender = async () => { sends++; throw new Error('UNEXPECTED_SEND'); };
    assert.equal(await new AdminIncidentPump(db, channel, 'ops-chat', sender).tick(), 0);
    const reopened = new CrewDb(path.join(root, 'data/crewos.sqlite'));
    try {
      const pump = new AdminIncidentPump(reopened, channel, 'ops-chat', sender);
      assert.equal(await pump.tick(), 0);
      assert.equal(pump.unresolvedSends(), 1);
    } finally { reopened.close(); }
    assert.equal(sends, 0);
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('fifty completed incident notices do not starve the next new alert', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-admin-alert-page-'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  try {
    const healer = new IncidentHealer(db, root,
      { upsert: async (notice) => `local:${notice.idempotencyKey}` });
    for (let index = 0; index < 51; index++) {
      const report = await healer.report({ severity: 'P1', module: 'workflow', packId: 'synthetic-pack',
        projectId: `synthetic-project-${index}`, nodeId: 'synthetic-node', errorCode: `PAGE_${index}`,
        errorDetail: 'synthetic failure' });
      const alert = db.raw.prepare('SELECT window_start_at FROM incident_alerts WHERE fingerprint=?')
        .get(report.fingerprint) as { window_start_at: string };
      if (index < 50) {
        const key = `admin-incident:${report.fingerprint}:${alert.window_start_at}:1:open`;
        db.raw.prepare(`INSERT INTO admin_action_receipts
          (idempotency_key,actor_union_id,chat_id,action_kind,result_json,created_at) VALUES(?,?,?,?,?,?)`)
          .run(key, 'crewos', 'ops-chat', 'incident_notice', JSON.stringify({ messageId: `old-card-${index}` }),
            new Date().toISOString());
        db.raw.prepare('UPDATE incident_alerts SET updated_at=? WHERE fingerprint=?')
          .run('2026-11-30T00:00:00.000Z', report.fingerprint);
      }
    }
    let sends = 0;
    const pump = new AdminIncidentPump(db, { send: async () => { throw new Error('UUID_PATH_REQUIRED'); },
      updateCard: async () => { throw new Error('UNEXPECTED_UPDATE'); } }, 'ops-chat',
    async () => { sends++; return { messageId: 'new-alert-card' }; });
    assert.equal(await pump.tick(), 1);
    assert.equal(sends, 1);
    assert.equal(await pump.tick(), 0);
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('fifty legacy oversized pending sends do not starve a valid crash recovery', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-admin-pending-page-'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const now = new Date('2026-11-30T12:00:00.000Z');
  try {
    const healer = new IncidentHealer(db, root,
      { upsert: async (notice) => `local:${notice.idempotencyKey}` });
    for (let index = 0; index < 51; index++) {
      const report = await healer.report({ severity: 'P1', module: 'workflow', packId: 'synthetic-pack',
        projectId: `synthetic-project-${index}`, nodeId: 'synthetic-node', errorCode: `PENDING_${index}`,
        errorDetail: 'synthetic failure' });
      const alert = db.raw.prepare('SELECT window_start_at FROM incident_alerts WHERE fingerprint=?')
        .get(report.fingerprint) as { window_start_at: string };
      const key = `admin-incident:${report.fingerprint}:${alert.window_start_at}:1:open`;
      const hash = createHash('sha256').update(key).digest('hex');
      const uuid = index < 50 ? hash : `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
      db.raw.prepare(`INSERT INTO admin_action_receipts
        (idempotency_key,actor_union_id,chat_id,action_kind,result_json,created_at) VALUES(?,?,?,?,?,?)`)
        .run(key, 'crewos', 'ops-chat', 'incident_send_pending', JSON.stringify({
          fingerprint: report.fingerprint, windowStartAt: alert.window_start_at, cardId: null,
          card: { schema: '2.0' }, uuid,
        }), new Date(now.getTime() - 30 * 60_000 + index * 1000).toISOString());
    }
    let sends = 0;
    const pump = new AdminIncidentPump(db, { send: async () => { throw new Error('UNEXPECTED_SEND'); },
      updateCard: async () => { throw new Error('UNEXPECTED_UPDATE'); } }, 'ops-chat',
    async (_chat, _card, uuid) => {
      assert.equal(uuid.length, 36);
      sends++;
      return { messageId: 'recovered-valid-card' };
    }, () => now);
    assert.equal(await pump.tick(), 1);
    assert.equal(sends, 1);
    assert.equal(pump.unresolvedSends(), 50);
    assert.equal(await pump.tick(), 0);
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('fifty unresolved first sends with newer occurrence counts do not starve another alert', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-admin-unresolved-page-'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  try {
    const healer = new IncidentHealer(db, root,
      { upsert: async (notice) => `local:${notice.idempotencyKey}` });
    for (let index = 0; index < 51; index++) {
      const input = { severity: 'P1' as const, module: 'workflow', packId: 'synthetic-pack',
        projectId: `synthetic-project-${index}`, nodeId: 'synthetic-node',
        errorCode: `UNRESOLVED_${index}`, errorDetail: 'synthetic failure' };
      const report = await healer.report(input);
      if (index < 50) {
        const alert = db.raw.prepare('SELECT window_start_at FROM incident_alerts WHERE fingerprint=?')
          .get(report.fingerprint) as { window_start_at: string };
        const key = `admin-incident:${report.fingerprint}:${alert.window_start_at}:1:open`;
        db.raw.prepare(`INSERT INTO admin_action_receipts
          (idempotency_key,actor_union_id,chat_id,action_kind,result_json,created_at) VALUES(?,?,?,?,?,?)`)
          .run(key, 'crewos', 'ops-chat', 'incident_send_pending', JSON.stringify({
            fingerprint: report.fingerprint, windowStartAt: alert.window_start_at, cardId: null,
            card: { schema: '2.0' }, uuid: createHash('sha256').update(key).digest('hex'),
          }), '2026-11-30T10:00:00.000Z');
        await healer.report(input);
        db.raw.prepare('UPDATE incident_alerts SET updated_at=? WHERE fingerprint=?')
          .run('2026-11-30T00:00:00.000Z', report.fingerprint);
      }
    }
    let sends = 0;
    const pump = new AdminIncidentPump(db, { send: async () => { throw new Error('UUID_PATH_REQUIRED'); },
      updateCard: async () => { throw new Error('UNEXPECTED_UPDATE'); } }, 'ops-chat',
    async () => { sends++; return { messageId: 'next-unblocked-alert' }; },
    () => new Date('2026-11-30T12:00:00.000Z'));
    assert.equal(await pump.tick(), 1);
    assert.equal(sends, 1);
    assert.equal(pump.unresolvedSends(), 50);
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('admin incident outbox reuses the UUID after lost acknowledgement and holds sends beyond the dedupe window', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-admin-outbox-'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const healer = new IncidentHealer(db, root, { upsert: async (notice) => notice.cardId ?? `local:${notice.idempotencyKey}` });
  const input = { severity: 'P1' as const, module: 'workflow', packId: 'pack', projectId: 'p1', nodeId: 'n1',
    errorCode: 'SYNTHETIC', errorDetail: 'one incident' };
  await healer.report(input);
  const sentUuids: string[] = []; const edited: object[] = [];
  const remoteByUuid = new Map<string, string>();
  const now = new Date('2026-11-30T12:00:00.000Z');
  const channel = { send: async () => { throw new Error('UUID_PATH_REQUIRED'); },
    updateCard: async (_id: string, card: object) => { edited.push(card); } };
  const sendWithUuid = async (_chat: string, _card: object, uuid: string) => {
    sentUuids.push(uuid);
    if (!remoteByUuid.has(uuid)) remoteByUuid.set(uuid, `remote-card-${remoteByUuid.size + 1}`);
    return { messageId: remoteByUuid.get(uuid)! };
  };
  const pump = new AdminIncidentPump(db, channel, 'ops-chat', sendWithUuid, () => now);
  try {
    db.raw.exec("CREATE TRIGGER fail_incident_ack BEFORE UPDATE ON admin_action_receipts WHEN NEW.action_kind='incident_notice' BEGIN SELECT RAISE(ABORT,'OUTBOX_ACK_FAULT'); END;");
    await assert.rejects(pump.tick(), /OUTBOX_ACK_FAULT/);
    assert.equal(pump.unresolvedSends(), 1);
    assert.equal(sentUuids.length, 1);
    await healer.report(input);
    db.raw.exec('DROP TRIGGER fail_incident_ack');
    const reopened = new CrewDb(path.join(root, 'data/crewos.sqlite'));
    try {
      const restartedPump = new AdminIncidentPump(reopened, channel, 'ops-chat', sendWithUuid, () => now);
      assert.equal(await restartedPump.tick(), 2, 'recover the first send then update the newer aggregate in place');
    } finally { reopened.close(); }
    assert.deepEqual(sentUuids, [sentUuids[0], sentUuids[0]]);
    assert.equal(edited.length, 1);
    assert.equal(pump.unresolvedSends(), 0);
    const second = await healer.report({ ...input, errorCode: 'SECOND_INCIDENT' });
    db.raw.exec("CREATE TRIGGER fail_incident_ack BEFORE UPDATE ON admin_action_receipts WHEN NEW.action_kind='incident_notice' BEGIN SELECT RAISE(ABORT,'OUTBOX_ACK_FAULT'); END;");
    await assert.rejects(pump.tick(), /OUTBOX_ACK_FAULT/);
    db.raw.exec('DROP TRIGGER fail_incident_ack');
    const sendCount = sentUuids.length;
    db.raw.prepare("UPDATE admin_action_receipts SET created_at=? WHERE action_kind='incident_send_pending'")
      .run('2026-11-30T11:04:00.000Z');
    assert.equal(await pump.tick(), 0);
    assert.equal(sentUuids.length, sendCount);
    assert.equal(pump.unresolvedSends(), 1);
    const pendingKey = (db.raw.prepare("SELECT idempotency_key FROM admin_action_receipts WHERE action_kind='incident_send_pending'")
      .get() as { idempotency_key: string }).idempotency_key;
    const reconciler = new AdminIncidentPump(db, { send: async () => { throw new Error('UNEXPECTED_SEND'); },
      updateCard: async () => {} }, 'ops-chat', undefined, () => now,
    async (messageId, card) => messageId === 'remote-card-2' && JSON.stringify(card).includes(second.fingerprint));
    await assert.rejects(reconciler.reconcilePendingSend(pendingKey, 'wrong-card'), /ADMIN_INCIDENT_REMOTE_MISMATCH/);
    await reconciler.reconcilePendingSend(pendingKey, 'remote-card-2');
    assert.equal(reconciler.unresolvedSends(), 0);
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('hotfix approval checks fenced preimages, actor, card, token, and keeps pinned projects unchanged', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-hotfix-'));
  const packId = 'fullstack-product-crew';
  await cp(path.resolve(`crews/${packId}`), path.join(root, 'crews', packId), { recursive: true });
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const packHash = await hashPack(path.join(root, 'crews', packId));
  const project = db.createProject({ title: 'synthetic incident', demand: 'synthetic incident',
    chatId: 'business-chat', rootId: 'root-message', ownerId: 'owner', packId, packVersion: '1.0.0',
    packHash, entryNodeId: 'start', budgetLimitUsd: 2, stepLimitUsd: 0.4 });
  db.setProjectState(project.id, 'start', 'failed', 'SYNTHETIC_FAILURE');
  const healer = new IncidentHealer(db, root, { upsert: async (notice) => notice.cardId ?? `local:${notice.idempotencyKey}` });
  const report = await healer.report({ severity: 'P1', module: 'workflow', packId, projectId: project.id,
    nodeId: 'start', errorCode: 'SYNTHETIC_FAILURE', errorDetail: 'synthetic error' });
  const row = db.raw.prepare('SELECT window_start_at FROM incident_alerts WHERE fingerprint=?')
    .get(report.fingerprint) as { window_start_at: string };
  const file = path.join(root, 'crews', packId, 'evals/promptfooconfig.yaml');
  const before = await readFile(file, 'utf8');
  const replacement = before + '\n  - description: "Case 06: synthetic failure regression"\n    vars:\n      demand: "synthetic failure"\n    assert:\n      - type: contains\n        value: "synthetic"\n';
  const hotfix = new HotfixApproval(db, root, new Set([actor.unionId]));
  const proposal = { fingerprint: report.fingerprint, windowStartAt: row.window_start_at, packId, packHash,
    rollbackPackHash: packHash, blockedProjectIds: [project.id], diagnosis: '合成测试：角色规则缺失',
    regressionCasePath: 'evals/promptfooconfig.yaml', regressionCaseDescription: 'Case 06: synthetic failure regression',
    changes: [{ relativePath: 'evals/promptfooconfig.yaml',
      beforeSha256: hashText(before), afterSha256: hashText(replacement), replacement }] };
  await assert.rejects(hotfix.propose({ ...proposal, changes: [proposal.changes[0]!,
    { ...proposal.changes[0]!, relativePath: 'apps/server/src/feishu-dev.ts' }] }), /ONTOLOGY_FENCE_DENIED/);
  await hotfix.propose(proposal);
  assert.equal((await hotfix.review(report.fingerprint, actor)).proposal.regressionCaseDescription,
    proposal.regressionCaseDescription);
  db.raw.prepare('UPDATE incident_alerts SET notify_card_id=? WHERE fingerprint=?').run('existing-notice-card', report.fingerprint);
  let onMessage: ((message: NormalizedMessage) => Promise<void>) | undefined;
  let onCardAction: ((event: CardActionEvent) => Promise<void>) | undefined;
  const sent: Array<{ messageId: string; card?: object }> = [];
  const updated: Array<{ messageId: string; card: object }> = [];
  let failFirstApprovalUpdate = true;
  const channel = { on: (name: string, handler: (event: unknown) => Promise<void>) => {
    if (name === 'message') onMessage = handler as (message: NormalizedMessage) => Promise<void>;
    if (name === 'cardAction') onCardAction = handler as (event: CardActionEvent) => Promise<void>;
    return () => {};
  }, connect: async () => {}, disconnect: async () => {},
  send: async (_chat: string, input: { card?: object }) => {
    const messageId = `admin-card-${sent.length + 1}`;
    sent.push({ messageId, ...input }); return { messageId };
  }, updateCard: async (messageId: string, card: object) => {
    updated.push({ messageId, card });
    if (failFirstApprovalUpdate && JSON.stringify(card).includes('hotfix_approve_pending')) {
      failFirstApprovalUpdate = false;
      throw new Error('SYNTHETIC_CARD_UPDATE_FAILED');
    }
  },
  } as unknown as LarkChannel;
  const connection = await connectAdminChannel({ appId: 'admin-app', appSecret: 'secret', domain: 'feishu',
    db, forge: new CrewForge(db, root, {}, new Set([actor.unionId])), hotfix,
    policy: { unionIds: new Set(['admin-union']), opsChatIds: new Set(['ops-chat']) }, notifyChatId: 'ops-chat',
    channelFactory: (() => channel) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel });
  assert.ok(onMessage);
  await onMessage({ messageId: 'review-command', chatId: 'ops-chat', chatType: 'group', senderId: 'admin-open',
    content: `/incident review ${report.fingerprint}`, rawContentType: 'text', resources: [], mentions: [],
    mentionAll: false, mentionedBot: true, createTime: Date.now(),
    raw: { sender: { sender_id: { union_id: 'admin-union' } } },
  } as NormalizedMessage);
  const staleCardId = sent[0]!.messageId;
  const staleCard = updated.find((item) => item.messageId === staleCardId)!.card as {
    body: { elements: Array<{ tag: string; behaviors?: Array<{ value: { token: string } }> }> } };
  const staleToken = staleCard.body.elements.find((item) => item.tag === 'button')!.behaviors![0]!.value.token;
  await onMessage({ messageId: 'review-command-retry', chatId: 'ops-chat', chatType: 'group', senderId: 'admin-open',
    content: `/incident review ${report.fingerprint}`, rawContentType: 'text', resources: [], mentions: [],
    mentionAll: false, mentionedBot: true, createTime: Date.now(),
    raw: { sender: { sender_id: { union_id: 'admin-union' } } },
  } as NormalizedMessage);
  const cardId = [...sent].reverse().find((item) => item.card)!.messageId;
  const approvalCard = updated.find((item) => item.messageId === cardId)!.card as {
    body: { elements: Array<{ tag: string; behaviors?: Array<{ value: { token: string } }> }> } };
  const token = approvalCard.body.elements.find((item) => item.tag === 'button')!.behaviors![0]!.value.token;
  assert.notEqual(token, staleToken);
  await assert.rejects(hotfix.approve(report.fingerprint, row.window_start_at, actor, staleCardId, staleToken),
    /HOTFIX_APPROVAL_INVALID/);
  await assert.rejects(hotfix.approve(report.fingerprint, row.window_start_at, { unionId: 'other', chatId: actor.chatId }, cardId, token),
    /HOTFIX_FORBIDDEN/);
  await assert.rejects(hotfix.approve(report.fingerprint, row.window_start_at, actor, 'different-card', token),
    /HOTFIX_APPROVAL_INVALID/);
  await assert.rejects(hotfix.approve(report.fingerprint, row.window_start_at, actor, cardId, 'wrong'),
    /HOTFIX_APPROVAL_INVALID/);
  assert.ok(onCardAction);
  await onCardAction({ messageId: cardId, chatId: 'ops-chat', operator: { openId: 'admin-open' },
    action: { tag: 'button', value: { action: 'hotfix_approve_pending', fingerprint: report.fingerprint,
      windowStartAt: row.window_start_at, token } }, raw: { operator: { union_id: actor.unionId } },
  } as CardActionEvent);
  await assert.rejects(hotfix.approve(report.fingerprint, row.window_start_at, actor, cardId, token),
    /HOTFIX_APPROVAL_INVALID/);
  assert.match(JSON.stringify(updated.at(-1)?.card), /热修待评测发布/);
  assert.equal(await readFile(file, 'utf8'), before);
  assert.equal(db.getProject(project.id)?.pack_hash, packHash);
  assert.equal(db.getProject(project.id)?.status, 'failed');
  assert.equal((db.raw.prepare('SELECT heal_status FROM incident_alerts WHERE fingerprint=?').get(report.fingerprint) as { heal_status: string }).heal_status,
    'approved_pending_release');
  const approvedAlert = db.raw.prepare('SELECT * FROM incident_alerts WHERE fingerprint=?')
    .get(report.fingerprint) as unknown as Parameters<typeof renderIncidentCard>[0];
  const approvedCard = JSON.stringify(renderIncidentCard(approvedAlert));
  assert.match(approvedCard, /审批已记录；补丁等待独立评测与不可变版本发布，失败项目尚未续跑/);
  assert.doesNotMatch(approvedCard, /诊断与补丁仍待受控评测|hotfix_approve_pending/);
  connection.stopAccepting();
  await connection.closeTransport();
  db.close();
});
