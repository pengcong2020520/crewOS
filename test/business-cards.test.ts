import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderBusinessHelpCard, renderChannelConfigCard, renderDiscussionBudgetCard, renderProjectSummaryCard,
  type BusinessCard, type ChannelConfigCardInput, type ProjectSummaryCardInput } from '../apps/server/src/gateway/business-cards.js';

type Node = Record<string, unknown>;
function nodes(value: unknown): Node[] {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap(nodes);
  const item = value as Node;
  return [item, ...Object.values(item).flatMap(nodes)];
}
function callbacks(card: BusinessCard): Node[] {
  return nodes(card.body).filter((item) => item.type === 'callback').map((item) => item.value as Node);
}
function visible(card: BusinessCard): string {
  return nodes(card).filter((item) => item.tag === 'plain_text' || item.tag === 'markdown').map((item) => item.content).join('\n');
}
const config: ChannelConfigCardInput = {
  chatName: '业务协作群', packs: [{ id: 'brief-crew', name: '文档团队' }, { id: 'product-crew', name: '产品团队' }],
  current: { packId: 'product-crew', projectBudgetUsd: 2.5, stepBudgetUsd: 0.45, context: '仅设计，不对外发布。\n请保留这条限制。' },
  token: 'bound_config_token', version: 3,
};
const project: ProjectSummaryCardInput = { code: 'P-0012', title: '读书会报名页', status: 'waiting_gate',
  stageLabel: '确认范围', roleName: '产品经理', spentUsd: 0.00463994, budgetUsd: 0.1, token: 'bound_project_token' };

test('config preserves the selected team and editable values without placing settings inside callback authority', () => {
  const card = renderChannelConfigCard(config);
  const fields = nodes(card.body).filter((node) => ['select_static', 'input'].includes(String(node.tag)));
  assert.deepEqual(fields.map((field) => field.name), ['pack_id', 'project_budget', 'step_budget', 'channel_context']);
  assert.equal(fields[0]!.initial_option, 'product-crew');
  assert.equal(fields[1]!.default_value, '2.50');
  assert.equal(fields[2]!.default_value, '0.45');
  assert.equal(fields[3]!.default_value, config.current.context);
  assert.deepEqual(callbacks(card), [{ action: 'crewos_channel_config', token: config.token, version: 3 }]);
  assert.match(visible(card), /仅影响新项目/);
  assert.ok(nodes(card).some((node) => node.tag === 'button' && node.form_action_type === 'submit'));
});

test('raw group identifiers receive readable presentation without changing callbacks or saved configuration', () => {
  const raw = `oc_${'a'.repeat(32)}`;
  const original = renderChannelConfigCard(config);
  const substituted = renderChannelConfigCard({ ...config, chatName: raw });
  assert.match(visible(substituted), /当前业务群/);
  assert.ok(!visible(substituted).includes(raw));
  assert.deepEqual(callbacks(substituted), callbacks(original));
  assert.deepEqual(nodes(substituted).filter(node => node.tag === 'input'), nodes(original).filter(node => node.tag === 'input'));
  assert.match(visible(renderBusinessHelpCard({ configured: true, chatName: raw })), /当前业务群已配置/);
  assert.ok(!visible(renderBusinessHelpCard({ configured: true, chatName: raw })).includes(raw));
  assert.match(visible(renderBusinessHelpCard({ configured: true, chatName: '售后业务群' })), /售后业务群已配置/);
  assert.equal(config.chatName, '业务协作群');
});

test('invalid budgets, missing teams and stale configuration identity fail before rendering a misleading form', () => {
  for (const current of [
    { ...config.current, projectBudgetUsd: NaN }, { ...config.current, stepBudgetUsd: Infinity },
    { ...config.current, stepBudgetUsd: -1 }, { ...config.current, stepBudgetUsd: 0 },
    { ...config.current, stepBudgetUsd: 0.451 }, { ...config.current, projectBudgetUsd: 0.1, stepBudgetUsd: 0.2 },
  ]) assert.throws(() => renderChannelConfigCard({ ...config, current }), /BUSINESS_CARD_BUDGET_INVALID/);
  assert.throws(() => renderChannelConfigCard({ ...config, packs: [] }), /PACK_INVALID/);
  assert.throws(() => renderChannelConfigCard({ ...config, token: '' }), /TOKEN_INVALID/);
  assert.throws(() => renderChannelConfigCard({ ...config, version: 0.5 }), /VERSION_INVALID/);
  assert.throws(() => renderChannelConfigCard({ ...config, current: { ...config.current, context: '字'.repeat(1001) } }), /CONTEXT_INVALID/);
  assert.equal(renderChannelConfigCard({ ...config, current: { ...config.current, projectBudgetUsd: 0.29, stepBudgetUsd: 0.01 } }).schema, '2.0');
});

test('an unavailable current team can be repaired only by explicitly selecting an available executable team', () => {
  const card = renderChannelConfigCard({ ...config, packs: [config.packs[0]!] });
  const select = nodes(card).find(node => node.tag === 'select_static')!;
  assert.equal(select.required, true);
  assert.equal(select.initial_option, undefined);
  assert.equal(select.initial_index, undefined);
  assert.match(visible(card), /当前团队不可用，请选择可执行团队/);
  assert.deepEqual((select.options as Array<{ value: string }>).map(option => option.value), ['brief-crew']);
  assert.ok(!JSON.stringify(select).includes('product-crew'), 'Do not reintroduce the unavailable team as a submittable option');
  assert.throws(() => renderChannelConfigCard({ ...config, packs: [] }), /PACK_INVALID/);
});

test('the same project summary moves from waiting to failed to done with only valid actions and bounded viewing links', () => {
  const documents = Array.from({ length: 5 }, (_, i) => ({ label: `交付 ${i + 1}`, url: `https://example.feishu.cn/docx/doc${i}` }));
  const waiting = renderProjectSummaryCard({ ...project, threadUrl: 'https://applink.feishu.cn/client/thread/open?thread_id=example', documents });
  assert.match(waiting.header.title.content, /^P-0012 · 读书会报名页$/);
  assert.match(visible(waiting), /等你确认.*确认范围｜产品经理/);
  assert.match(visible(waiting), /\$0\.0046 \/ \$0\.10/);
  assert.deepEqual(callbacks(waiting).map((item) => item.operation), ['status', 'budget', 'stop']);
  assert.deepEqual(callbacks(waiting)[0], { action: 'crewos_project_control', token: project.token, operation: 'status' });
  const views = nodes(waiting).filter((item) => item.type === 'open_url');
  assert.equal(views.length, 4); // One thread and at most three delivery documents.
  assert.ok(views.every((item) => !('value' in item)));
  assert.match(visible(waiting), /仅跳转，不会确认或推进流程/);
  const failed = renderProjectSummaryCard({ ...project, status: 'failed' });
  assert.deepEqual(callbacks(failed).map((item) => item.operation), ['status', 'budget', 'retry']);
  const awaitingSettlement = renderProjectSummaryCard({ ...project, status: 'failed',
    runtimeUnsettled: { attempts: 1, knownPartialUsd: .03, chargedPartialUsd: .02 } });
  assert.deepEqual(callbacks(awaitingSettlement).map((item) => item.operation), ['status', 'budget']);
  assert.match(visible(awaitingSettlement), /费用待核对，暂不能重试/);
  assert.match(visible(awaitingSettlement), /已知部分 \$0\.0300，其中已入账 \$0\.0200/);
  assert.doesNotMatch(visible(awaitingSettlement), /处理阻塞原因后重试|重试这一步/);
  const settled = renderProjectSummaryCard({ ...project, status: 'failed',
    runtimeUnsettled: { attempts: 0, knownPartialUsd: 0, chargedPartialUsd: 0 } });
  assert.deepEqual(callbacks(settled).map((item) => item.operation), ['status', 'budget', 'retry']);
  const done = renderProjectSummaryCard({ ...project, status: 'done', documents });
  assert.deepEqual(callbacks(done).map((item) => item.operation), ['status', 'budget']);
  assert.match(visible(done), /已完成/);
  assert.doesNotMatch(visible(done), /停止项目|重试这一步/);
  assert.deepEqual(callbacks(renderProjectSummaryCard({ ...project, token: undefined })), []);
  assert.deepEqual(callbacks(renderProjectSummaryCard({ ...project, token: '' })), []);
  for (const status of ['unrecognized', 'toString', '__proto__']) {
    const unknown = renderProjectSummaryCard({ ...project, status });
    assert.deepEqual(callbacks(unknown).map((item) => item.operation), ['status', 'budget']);
    assert.match(visible(unknown), /状态待确认/);
  }
});

test('untrusted labels cannot inject mentions or links, disclose internal identifiers, or add unsafe navigation', () => {
  const card = renderProjectSummaryCard({ ...project, title: '<at id=all>所有人</at> **标题** ' + '长'.repeat(100),
    stageLabel: '[伪造审批](https://evil.example)', roleName: '<at id=all>角色</at>', threadUrl: 'javascript:alert(1)',
    documents: [
      { label: '不安全', url: 'file:///etc/passwd' }, { label: '账号', url: 'https://name:password@example.com/' },
      { label: '<at id=all>文档</at>', url: 'https://example.feishu.cn/docx/safe' },
    ] });
  const body = nodes(card.body).filter((node) => node.tag === 'markdown').map((node) => node.content).join('\n');
  assert.doesNotMatch(body, /<at|\[伪造审批\]\(/);
  assert.match(body, /&lt;at/);
  assert.ok(Array.from(card.header.title.content).length < 80);
  assert.deepEqual(nodes(card).filter((node) => node.type === 'open_url').map((node) => node.default_url), ['https://example.feishu.cn/docx/safe']);
  for (const title of ['Error: raw transport failure', '/Users/example/workspace/private.md', 'c2a2e1b1-1234-4321-9876-123456789abc']) { // privacy-check: allow home-path synthetic fixture
    const output = visible(renderProjectSummaryCard({ ...project, title }));
    assert.ok(!output.includes(title));
  }
  assert.throws(() => renderProjectSummaryCard({ ...project, code: 'c2a2e1b1-1234-4321-9876-123456789abc' }), /PROJECT_CODE_INVALID/);
  assert.throws(() => renderProjectSummaryCard({ ...project, spentUsd: Infinity }), /BUDGET_INVALID/);
  assert.throws(() => renderProjectSummaryCard({ ...project, token: 'bad token' }), /TOKEN_INVALID/);
  assert.ok(!nodes(card).some((node) => node.tag === 'action')); // Card 1.0 action containers are unsupported in Card 2.0.
});

test('help explains conversation versus explicit project creation, including an unconfigured group without fake actions', () => {
  for (const configured of [false, true]) {
    const help = renderBusinessHelpCard({ configured, chatName: '协作群' });
    assert.match(visible(help), /直接 @我提问或聊想法即可，不会自动立项/);
    assert.match(visible(help), /\/new 需求/);
    assert.match(visible(help), /\/bind/);
    assert.match(visible(help), /\/status/);
    assert.deepEqual(callbacks(help), []);
    assert.ok(!nodes(help).some((node) => node.tag === 'button'));
    assert.equal(visible(help).includes('尚未配置团队'), !configured);
  }
});

test('discussion budget separates settled estimates from unknown reservations and shows zero as a real value', () => {
  const usage = { dayKey: '2026-12-02', spentUsd: 0.00463994, reservedUsd: 0.03,
    dailyLimitUsd: 0.1, completedTurns: 2, unknownTurns: 1 };
  const card = renderDiscussionBudgetCard(usage);
  const content = visible(card);
  assert.match(content, /群内讨论用量/);
  assert.match(content, /UTC 计费日：2026-12-02/);
  assert.match(content, /已登记估算费用：\$0\.0046 \/ 日上限 \$0\.10/);
  assert.match(content, /未闭合预留：\$0\.0300/);
  assert.match(content, /已闭合 2 轮 · 未闭合 1 轮/);
  assert.match(content, /并非已实扣费用/);
  assert.match(content, /\/budget P-xxxx/);
  assert.deepEqual(callbacks(card), []);
  const zero = visible(renderDiscussionBudgetCard({ ...usage, spentUsd: 0, reservedUsd: 0,
    dailyLimitUsd: 0, completedTurns: 0, unknownTurns: 0 }));
  assert.match(zero, /已登记估算费用：\$0\.0000 \/ 日上限 \$0\.00/);
  assert.match(zero, /未闭合预留：\$0\.0000/);
  assert.match(zero, /已闭合 0 轮 · 未闭合 0 轮/);
  assert.doesNotMatch(zero, /未提供|暂无|未知费用/);
});

test('discussion budget rejects impossible UTC days and invalid fee or turn counters instead of displaying NaN or invented totals', () => {
  const usage = { dayKey: '2026-12-02', spentUsd: 0, reservedUsd: 0, dailyLimitUsd: 0.1,
    completedTurns: 0, unknownTurns: 0 };
  for (const dayKey of ['2026-02-30', '2026-13-01', '2026-12-02T08:00:00+08:00', '<at id=all>']) {
    assert.throws(() => renderDiscussionBudgetCard({ ...usage, dayKey }), /DAY_INVALID/);
  }
  for (const values of [{ spentUsd: NaN }, { reservedUsd: -1 }, { dailyLimitUsd: Infinity }]) {
    assert.throws(() => renderDiscussionBudgetCard({ ...usage, ...values }), /BUDGET_INVALID/);
  }
  for (const values of [{ completedTurns: 0.5 }, { unknownTurns: -1 }, { unknownTurns: Number.MAX_SAFE_INTEGER + 1 }]) {
    assert.throws(() => renderDiscussionBudgetCard({ ...usage, ...values }), /TURN_COUNT_INVALID/);
  }
});
