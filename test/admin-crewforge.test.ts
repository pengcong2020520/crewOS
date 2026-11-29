import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CardActionEvent, NormalizedMessage } from '@larksuiteoapi/node-sdk';
import { CrewDb } from '../apps/server/src/store/db.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { authorizeAdminCard, authorizeAdminMessage } from '../apps/server/src/gateway/admin-policy.js';
import { CrewForge, forgeLabel, type ForgeProposal, type VerifiedEval } from '../apps/server/src/ops/crew-forge.js';
import { AdminIncidentPump } from '../apps/server/src/gateway/admin-channel.js';
import { IncidentHealer } from '../apps/server/src/ops/incident-healer.js';
import { HotfixApproval } from '../apps/server/src/ops/hotfix-approval.js';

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

test('CrewForge persists four-stage evidence and rejects forged or stale release approval', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-forge-'));
  await cp(path.resolve('crews/mvp-fullstack-crew'), path.join(root, 'crews/mvp-fullstack-crew'), { recursive: true });
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const goal = '建立一个完整产品交付团队';
  const packHash = await hashPack(path.join(root, 'crews/mvp-fullstack-crew'));
  const valid: VerifiedEval = { source: 'crewpack-eval', packHash, reportPath: '/signed-report.json',
    reportSha256: 'b'.repeat(64), total: 5, passed: 5, failures: 0, errors: 0, providerId: 'real-provider', costUsd: 0.03 };
  let evalResult = valid;
  let publishCount = 0;
  const forge = new CrewForge(db, root, { verifyEval: async () => evalResult,
    publish: async () => { publishCount++; return { archivePath: '/safe/release.crew.zip', archiveSha256: 'c'.repeat(64), evalPassed: true }; } }, new Set([actor.unionId]));
  const started = forge.start(actor, 'mvp-fullstack-crew', goal, 'message:m1');
  assert.equal(forgeLabel(started), 'F-0001');
  assert.equal(forge.get('F-0001', actor).id, started.id);
  assert.equal(forge.start(actor, 'mvp-fullstack-crew', goal, 'message:m1').id, started.id);
  assert.throws(() => forge.get(started.id, { unionId: 'other', chatId: actor.chatId }), /FORGE_FORBIDDEN/);
  assert.throws(() => forge.recordDeconstruction(started.id, actor, { ...proposal(goal), roles: proposal(goal).roles.slice(0, 2) }), /FORGE_ROLE_TOPOLOGY_INVALID/);
  assert.equal(forge.recordDeconstruction(started.id, actor, proposal(goal)).stage, 'scaffold');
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
  const token = hotfix.arm(report.fingerprint, row.window_start_at, actor, 'admin-card-1');
  await assert.rejects(hotfix.approve(report.fingerprint, row.window_start_at, { unionId: 'other', chatId: actor.chatId }, 'admin-card-1', token),
    /HOTFIX_FORBIDDEN/);
  await assert.rejects(hotfix.approve(report.fingerprint, row.window_start_at, actor, 'different-card', token),
    /HOTFIX_APPROVAL_INVALID/);
  await assert.rejects(hotfix.approve(report.fingerprint, row.window_start_at, actor, 'admin-card-1', 'wrong'),
    /HOTFIX_APPROVAL_INVALID/);
  await hotfix.approve(report.fingerprint, row.window_start_at, actor, 'admin-card-1', token);
  await assert.rejects(hotfix.approve(report.fingerprint, row.window_start_at, actor, 'admin-card-1', token),
    /HOTFIX_APPROVAL_INVALID/);
  assert.equal(await readFile(file, 'utf8'), before);
  assert.equal(db.getProject(project.id)?.pack_hash, packHash);
  assert.equal(db.getProject(project.id)?.status, 'failed');
  assert.equal((db.raw.prepare('SELECT heal_status FROM incident_alerts WHERE fingerprint=?').get(report.fingerprint) as { heal_status: string }).heal_status,
    'approved_pending_release');
  db.close();
});
