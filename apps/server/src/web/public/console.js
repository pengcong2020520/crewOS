import { createRefreshCoordinator } from './refresh-coordinator.js';
import { diffLines } from './revision-diff.js';
import { createRevisionViewState, groupArtifactRevisions, reconcileVisibleSelection, revisionPair } from './revision-selection.js';
import { createConsolePrivateState } from './private-state.js';

const state = { snapshot: null, chatId: null, projectId: null, detail: null, source: null,
  latestLanes: null, detailRequest: 0, previewKey: null, auth: null, studio: null, studioKey: null,
  pairing: null, pairingTimer: null, pendingCommand: null, controlling: false, controlsKey: null, configKey: null,
  authRevision: 0, sessionTimer: null, confirmation: null };
let tabStorage;
try { tabStorage = globalThis.sessionStorage; } catch { /* Unavailable storage keeps mutations disabled. */ }
const privateState = createConsolePrivateState({ storage: tabStorage });
const revisionView = createRevisionViewState();
const $ = (id) => document.getElementById(id);

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function money(value) { return `$${Number(value || 0).toFixed(4)}`; }
function pendingMoney(value) { return value > 0 && value < .00005 ? `$${Number(value).toPrecision(3)}` : money(value); }
function statusLabel({ status, owner }) {
  if (status === 'waiting_gate') return owner ? '等你确认' : '等待负责人确认';
  return ({ queued: '排队', running: '执行中', budget_paused: '预算暂停', done: '已完成', failed: '执行失败', stopped: '已停止' })[status] || '状态待核对';
}
function columnFor({ status, owner }) {
  if (status === 'queued' || status === 'running') return 0;
  if (status === 'done' || status === 'stopped') return 3;
  return owner ? 1 : 2;
}
function statusClass(status) {
  return status === 'done' ? 'done' : status === 'failed' || status === 'stopped' ? 'failed'
    : status === 'waiting_gate' || status === 'budget_paused' ? 'waiting' : 'running';
}
function shortId(project) { return project.code; }
function channelLabel(channel) {
  const name = channel?.name?.trim();
  return name && !/^oc_[a-f0-9]{32}$/i.test(name) ? name
    : `业务群 ${(state.snapshot?.channels.findIndex(item => item.chatId === channel?.chatId) ?? -1) + 1}`;
}

// Confirmation holds a frozen command, never live form nodes or a mutable SSE snapshot.
function confirmationTarget(action) {
  const channel = state.snapshot?.channels.find(item => item.chatId === state.chatId);
  if (!channel) return null;
  if (action === 'channel_config') return JSON.stringify([channel.chatId, channel.packId,
    channel.configHash, channel.defaultBudgetUsd, channel.stepBudgetUsd, channel.context]);
  const project = state.snapshot.projects.find(item => item.id === state.projectId && item.chatId === state.chatId);
  const detail = state.detail;
  if (!project || detail?.project.id !== project.id || detail.project.chatId !== state.chatId) return null;
  if (action === 'retry' && (project.status !== 'failed' || detail.project.status !== 'failed'
    || detail.billing?.unsettledRuntime?.attempts)) return null;
  if (action === 'budget_raise' && (project.status !== 'budget_paused' || detail.project.status !== 'budget_paused'
    || detail.billing?.unsettledRuntime?.attempts || detail.budgetNotice?.canRaise === false)) return null;
  const fields = item => [item.id, item.chatId, item.title, item.code, item.status, item.nodeId, item.packId,
    item.packVersion, item.budgetUsd, item.spentUsd, item.updatedAt];
  const target = [fields(project), fields(detail.project), detail.stepBudgetUsd, detail.controls];
  if (action === 'preview_stop') {
    const lease = detail.preview;
    if (project.status !== 'done' || detail.project.status !== 'done' || !lease
      || typeof lease.leaseId !== 'string' || !/^[a-f0-9-]{36}$/.test(lease.leaseId)
      || !Number.isFinite(Date.parse(lease.expiresAt)) || Date.parse(lease.expiresAt) <= Date.now()) return null;
    target.push([lease.leaseId, lease.url, lease.expiresAt]);
  }
  return JSON.stringify(target);
}
function confirmationIsCurrent(pending) {
  return Boolean(pending && !state.controlling && privateState.isCurrent(pending.ticket)
    && pending.authRevision === state.authRevision && state.auth?.paired && state.auth.controlsAvailable
    && state.auth.chatId === pending.chatId && state.chatId === pending.chatId && state.projectId === pending.projectId
    && confirmationTarget(pending.command.action) === pending.target);
}
function clearConfirmation(reason = '', restoreFocus = false) {
  const pending = state.confirmation;
  if (!pending) return;
  state.confirmation = null;
  $('control-confirmation').hidden = true;
  $('confirmation-title').textContent = '';
  $('confirmation-impact').textContent = '';
  $('confirmation-values').replaceChildren();
  if (pending.trigger?.isConnected) {
    pending.trigger.disabled = state.controlling;
  }
  if (reason) $('control-result').textContent = reason;
  renderControls();
  if (restoreFocus) {
    const origin = pending.trigger?.isConnected ? pending.trigger : pending.triggerId ? $(pending.triggerId) : null;
    origin?.focus();
  }
}
function reconcileConfirmation() {
  if (state.confirmation && !confirmationIsCurrent(state.confirmation)) {
    clearConfirmation('身份、选择或目标状态已变化；操作尚未发送，请核对后重新提交。');
  }
}
function contextSummary(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text ? `${text.length > 140 ? `${text.slice(0, 140)}…` : text}（${String(value).length} 字）` : '未填写';
}
function prepareControl(command, trigger) {
  if (state.controlling || state.confirmation) return;
  if (state.pendingCommand) {
    $('control-result').textContent = '上一条操作尚待确认，请先核对原操作。'; return;
  }
  const ticket = Object.freeze(privateState.capture());
  const target = confirmationTarget(command.action);
  if (!target || !state.auth?.paired || !state.auth.controlsAvailable || state.auth.chatId !== state.chatId
    || !privateState.isCurrent(ticket)) {
    $('control-result').textContent = '身份或目标状态暂不可用，请刷新后重新连接并核对。'; return;
  }
  const channel = state.snapshot.channels.find(item => item.chatId === state.chatId);
  const project = state.detail?.project;
  if (command.action === 'channel_config' ? command.expectedConfigHash !== channel.configHash
    : !state.detail.controls?.owner || command.projectId !== state.projectId || command.projectId !== project.id
      || command.action === 'preview_stop' && command.leaseId !== state.detail.preview?.leaseId) {
    $('control-result').textContent = '操作对象或权限已变化，请重新选择。'; return;
  }
  const frozen = Object.freeze({ ...command, requestId: crypto.randomUUID() });
  const rows = [['业务群', channelLabel(channel)]];
  let title, impact, accept;
  if (command.action === 'channel_config') {
    title = '确认更新本群配置'; accept = '确认更新群配置';
    impact = '只影响之后明确创建的新项目；已有项目保留原团队、预算与背景。';
    rows.push(['默认团队', `${channel.packId} → ${frozen.defaultPackId}`],
      ['新项目总额', `${money(channel.defaultBudgetUsd)} → ${money(frozen.defaultBudgetCents / 100)}`],
      ['单步额度', `${money(channel.stepBudgetUsd)} → ${money(frozen.stepBudgetCents / 100)}`],
      ['原群背景', contextSummary(channel.context)], ['新群背景', contextSummary(frozen.context)]);
  } else {
    rows.push(['项目', `${project.code} · ${project.title}`], ['当前步骤', project.nodeId]);
    if (command.action === 'preview_stop') {
      title = '确认停止预览'; accept = '确认停止预览';
      impact = '停止预览访问并回收容器，项目完成状态、文档、费用保留。';
      rows.push(['预览到期', new Date(state.detail.preview.expiresAt).toLocaleString('zh-CN')]);
    } else if (command.action === 'stop') {
      title = '确认停止项目'; accept = '确认停止';
      impact = '停止当前执行与后续调度；已发生的费用和已有交付保留。';
    } else if (command.action === 'retry') {
      title = '确认从失败步骤重试'; accept = '确认重试';
      impact = '从当前失败步骤发起新的尝试，可能产生新的模型费用；原费用保留。';
    } else {
      title = '确认提高预算并重新执行'; accept = '确认提高并重试';
      impact = '按下列新额度重新执行预算暂停的步骤，可能再次计费；原费用保留。';
      rows.push(['项目总额', `${money(project.budgetUsd)} → ${money(frozen.totalCents / 100)}`],
        ['单步额度', `${money(state.detail.stepBudgetUsd)} → ${money(frozen.stepCents / 100)}`]);
    }
    rows.push(['已登记费用', money(project.spentUsd)]);
  }
  state.confirmation = Object.freeze({ command: frozen, ticket, target, trigger, triggerId: trigger?.id,
    authRevision: state.authRevision, chatId: state.chatId, projectId: state.projectId });
  $('confirmation-title').textContent = title;
  $('confirmation-impact').textContent = impact;
  $('confirmation-values').replaceChildren(...rows.map(([label, value]) => {
    const row = element('div', 'confirmation-row');
    row.append(element('dt', '', label), element('dd', '', value)); return row;
  }));
  $('confirmation-accept').textContent = accept;
  $('control-confirmation').hidden = false;
  if (trigger) trigger.disabled = true;
  renderControls();
  $('control-confirmation').focus();
}
$('confirmation-cancel').addEventListener('click', () => clearConfirmation('已取消，操作尚未发送。', true));
$('control-confirmation').addEventListener('keydown', event => {
  if (event.key === 'Escape') { event.preventDefault(); clearConfirmation('已取消，操作尚未发送。', true); }
});
$('confirmation-accept').addEventListener('click', () => {
  const pending = state.confirmation;
  if (!pending) return;
  if (!confirmationIsCurrent(pending)) { reconcileConfirmation(); return; }
  clearConfirmation();
  return runControl(pending.command);
});

async function showRevision(group, baseVersion, targetVersion) {
  const projectId = state.projectId;
  const pair = revisionPair(group, baseVersion, targetVersion);
  if (!projectId || !pair) return;
  const request = revisionView.select(projectId, pair);
  const panel = $('artifact-diff');
  panel.replaceChildren(element('span', 'muted', '正在读取已验证的版本快照…'));
  const base = `/api/projects/${projectId}/artifacts/${encodeURIComponent(pair.artifactId)}/revisions/`;
  try {
    const [currentResponse, priorResponse] = await Promise.all([
      fetch(`${base}${pair.targetVersion}`),
      pair.baseVersion === pair.targetVersion ? Promise.resolve(null) : fetch(`${base}${pair.baseVersion}`),
    ]);
    if (!currentResponse.ok || (priorResponse && !priorResponse.ok)) throw new Error('REVISION_UNAVAILABLE');
    const current = await currentResponse.json();
    const prior = priorResponse ? await priorResponse.json() : null;
    if (current.artifactId !== pair.artifactId || current.version !== pair.targetVersion ||
      typeof current.content !== 'string' ||
      (prior && (prior.artifactId !== pair.artifactId || prior.version !== pair.baseVersion || typeof prior.content !== 'string'))) {
      throw new Error('REVISION_ID_MISMATCH');
    }
    if (state.projectId !== projectId || state.detail?.project.id !== projectId || !revisionView.isCurrent(request)) return;
    panel.replaceChildren(element('strong', '', `${pair.artifactId} · ${prior ? `v${pair.baseVersion} → v${pair.targetVersion}` : `v${pair.targetVersion} 内容`}`));
    if (pair.baseVersion === pair.targetVersion) {
      panel.append(element('pre', 'diff-lines artifact-content', current.content));
      return;
    }
    const comparison = diffLines(prior.content, current.content);
    if (comparison.kind === 'too_large') {
      panel.append(element('p', 'muted', '版本较长，逐行差异超出展示上限；快照已保留在项目私有工作区。'));
      return;
    }
    const lines = element('pre', 'diff-lines');
    for (const line of comparison.lines) {
      const prefix = line.type === 'added' ? '+' : line.type === 'removed' ? '−' : ' ';
      lines.append(element('span', `diff-line ${line.type}`, `${prefix} ${line.text}\n`));
    }
    panel.append(lines);
  } catch {
    if (state.projectId === projectId && state.detail?.project.id === projectId && revisionView.isCurrent(request)) {
      panel.replaceChildren(element('p', 'muted', '版本快照不可读取或校验未通过。'));
    }
  }
}

function renderChannels() {
  const select = $('channel-select');
  select.replaceChildren();
  const channels = state.snapshot.channels;
  for (const channel of channels) {
    const option = element('option', '', channelLabel(channel));
    option.value = channel.chatId;
    option.selected = channel.chatId === state.chatId;
    select.append(option);
  }
  select.disabled = channels.length < 2;
  $('pack-name').textContent = channels.find((item) => item.chatId === state.chatId)?.packId || '未配置战队包';
}

function renderLanes(projects) {
  if (state.snapshot.lanes) {
    const container = $('lane-summary');
    container.replaceChildren();
    for (const [key, label] of [['control', 'Control / Chat'], ['standard', 'Standard'], ['heavy', 'Heavy']]) {
      const value = state.snapshot.lanes[key];
      if (!value) continue;
      const item = element('span', 'lane');
      item.append(document.createTextNode(`${label} `), element('b', '', `${value.active} / ${value.capacity}`));
      if (value.waiting) item.append(document.createTextNode(` · 等待 ${value.waiting}`));
      container.append(item);
    }
    return;
  }
  const running = projects.filter((item) => item.status === 'running').length;
  const queued = projects.filter((item) => item.status === 'queued').length;
  const waiting = projects.filter((item) => ['waiting_gate', 'budget_paused'].includes(item.status)).length;
  const container = $('lane-summary');
  container.replaceChildren();
  for (const [label, value] of [['执行中', running], ['排队', queued], ['待确认', waiting]]) {
    const item = element('span', 'lane');
    item.append(document.createTextNode(`${label} `), element('b', '', value));
    container.append(item);
  }
  container.append(element('span', 'lane', '车道实时容量尚未接通'));
}

function renderBoard() {
  const projects = state.snapshot.projects.filter((item) => item.chatId === state.chatId);
  $('board-count').textContent = `${projects.length} 个项目 · 来自服务端实时状态`;
  renderLanes(projects);
  const groups = [[], [], [], []];
  for (const project of projects) groups[columnFor(project)].push(project);
  const board = $('board');
  board.replaceChildren();
  const labels = ['进行中', '待我处理', '等待负责人', '已结束'];
  groups.forEach((group, index) => {
    const column = element('div', 'board-column');
    const heading = element('div', 'board-heading');
    heading.append(element('span', '', labels[index]), element('small', '', group.length));
    column.append(heading);
    if (!group.length) column.append(element('div', 'empty-column', '暂无项目'));
    for (const project of group) {
      const button = element('button', `project-card${state.projectId === project.id ? ' selected' : ''}`);
      button.type = 'button';
      button.setAttribute('aria-label', `查看 ${project.title}`);
      button.append(element('span', 'id', `${shortId(project)} · ${statusLabel(project)}`),
        element('strong', '', project.title), element('span', 'node', project.waitLabel || (project.owner ? '我负责' : '')),
        element('span', 'money', `${project.budgetWarning && !['budget_paused', 'done', 'stopped'].includes(project.status) ? '预算预警 · ' : ''}${money(project.spentUsd)} / ${money(project.budgetUsd)}`));
      button.addEventListener('click', () => {
        state.projectId = project.id;
        clearDetail();
        renderBoard();
        void loadDetail();
      });
      column.append(button);
    }
    board.append(column);
  });
}

function clearDetail() {
  clearConfirmation('项目选择或详情已变化；操作尚未发送，请重新确认。');
  state.detail = null;
  state.detailRequest++;
  revisionView.reset();
  state.previewKey = null;
  $('project-title').textContent = state.projectId ? '正在读取项目…' : '选择一个项目';
  $('project-meta').textContent = state.projectId ? '正在读取已授权的项目详情。' : '从看板选择项目，查看锁定的步骤、产物与账单。';
  $('project-state').textContent = '';
  for (const id of ['workflow', 'budget', 'traces', 'artifacts', 'artifact-diff', 'preview', 'roles']) $(id).replaceChildren();
  $('project-controls').replaceChildren();
  state.controlsKey = null;
}

// SSE refreshes re-render the detail; rebuilding an unchanged iframe would reload the preview.
function renderPreview(project, lease) {
  const key = JSON.stringify([project.id, lease?.url ?? null, lease?.expiresAt ?? null]);
  if (key === state.previewKey) return;
  state.previewKey = key;
  const preview = $('preview');
  preview.className = '';
  preview.replaceChildren();
  if (!lease) {
    preview.append(element('div', 'empty-state', '该项目暂无有效预览租约。终审批准后自动尝试启动；就绪会在项目话题回帖，可在此查看。'));
    return;
  }
  const frame = element('iframe', 'preview-frame');
  frame.title = `${project.title} · 隔离预览`;
  frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-same-origin');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.setAttribute('loading', 'lazy');
  frame.src = lease.url;
  preview.append(frame, element('div', 'muted', `预览到期：${new Date(lease.expiresAt).toLocaleString('zh-CN')}`));
}

function renderDetail() {
  const detail = state.detail;
  if (!detail) return;
  const project = detail.project;
  renderControls();
  $('project-title').textContent = `${shortId(project)} ${project.title}`;
  const currentStep = detail.workflow.nodes?.find((node) => node.id === project.nodeId);
  $('project-meta').textContent = `${project.packId} · ${project.packVersion} · 当前步骤 ${currentStep?.label || project.nodeId} · 最近更新 ${new Date(project.updatedAt).toLocaleString('zh-CN')}`;
  const stateNode = $('project-state');
  stateNode.className = `status-pill ${statusClass(project.status)}`;
  stateNode.textContent = statusLabel(project);

  const steps = $('workflow');
  steps.className = 'workflow-list';
  steps.replaceChildren();
  if (!detail.workflow.nodes?.length) steps.append(element('span', 'empty-state', '锁定的工作流快照暂不可用。'));
  else detail.workflow.nodes.forEach((node, index) => {
    if (index) steps.append(element('span', 'workflow-arrow', '→'));
    const checkpoint = detail.steps.find((item) => item.node_id === node.id && item.status === 'done');
    const box = element('div', `workflow-step${node.id === project.nodeId ? ' current' : checkpoint ? ' done' : ''}`);
    const typeLabel = ({ task: '执行', review: '审查', human_gate: '确认', done: '结束' })[node.type] || node.type;
    box.append(element('strong', '', node.label || node.id), element('span', '', `${typeLabel} · ${node.role || '系统'}${checkpoint ? ' · 已完成' : ''}`));
    steps.append(box);
  });

  const budget = $('budget');
  budget.className = '';
  budget.replaceChildren();
  const total = element('div', 'budget-total');
  total.append(element('span', '', '项目账单'), element('span', '', `${money(project.spentUsd)} / ${money(project.budgetUsd)}`));
  const track = element('div', 'budget-track');
  const fill = element('div', 'budget-fill');
  const ratio = project.budgetUsd > 0 ? project.spentUsd / project.budgetUsd : 0;
  fill.style.width = `${Math.min(100, Math.max(0, ratio * 100))}%`;
  if (ratio >= 1) fill.classList.add('stop'); else if (project.budgetWarning ?? ratio >= .8) fill.classList.add('warning');
  track.append(fill);
  budget.append(total, track, element('div', 'muted', `${Math.round(ratio * 100)}% 已使用 · 数据来自项目账本`));
  if (detail.budgetNotice?.message) budget.append(element('p', 'control-result', detail.budgetNotice.message));
  const traces = $('traces');
  traces.replaceChildren();
  const billing = detail.billing;
  if (!billing) {
    traces.append(element('div', 'empty-state', '计费事件明细暂不可用；完成书签不能代表全部费用。'));
  } else {
    budget.append(element('div', 'muted', `保留的计费明细合计 ${money(billing.explainedUsd)} · 项目累计 ${money(billing.totalUsd)}`));
    if (billing.unsettledRuntime?.attempts) {
      budget.append(element('p', 'control-result', `已确认部分，仍待核账：${billing.unsettledRuntime.attempts} 次运行时尝试未结算；已知部分 ${pendingMoney(billing.unsettledRuntime.knownPartialUsd)}，其中已入账 ${pendingMoney(billing.unsettledRuntime.chargedPartialUsd)}。未决金额不重复加入项目累计。`));
    }
    if (billing.differenceUsd !== 0) {
      budget.append(element('p', 'control-result', billing.differenceUsd > 0
        ? `未归因金额 ${money(billing.differenceUsd)}：现有计费事件不足以解释项目累计，需进一步核账。`
        : `未归因差异 −${money(Math.abs(billing.differenceUsd))}：计费明细高于项目累计，需进一步核账。`));
    } else if (!billing.unsettledRuntime?.attempts) budget.append(element('div', 'muted', '保留的计费事件与项目累计一致；实际费用以服务商账单为准。'));
    if (billing.unpricedEntries) budget.append(element('p', 'muted', `${billing.unpricedEntries} 条记录缺少有效费用，未按零计入明细合计。`));
    traces.append(element('p', 'muted', `计费明细 · 最近 ${billing.shownEntries} 笔／共 ${billing.totalEntries} 笔${billing.hasMore ? '；合计包含未展开的记录' : ''}`));
    if (!billing.entries.length) traces.append(element('div', 'empty-state', '尚无可展示的已登记计费事件。'));
  }
  const billingLabels = { telemetry_span: '执行尝试', agent_execution_failed: '失败尝试',
    agent_execution_budget_paused: '预算暂停尝试', agent_execution_cancelled: '取消尝试',
    role_chat_usage: '角色讨论', agent_reply: '历史角色问答',
    runtime_attempt_reconciled: '供应商终账人工补记' };
  for (const item of billing?.entries || []) {
    const row = element('div', 'trace-row');
    const step = detail.workflow.nodes?.find(node => node.id === item.nodeId);
    const info = element('span', '', `${billingLabels[item.kind] || '计费记录'} · ${step?.label || item.nodeId || item.roleId || '项目用量'} · ${item.model || '模型未记录'}`);
    const time = item.createdAt ? new Date(item.createdAt).toLocaleString('zh-CN') : '时间未记录';
    info.append(element('div', 'muted', `记录 #${item.seq} · ${time}${item.durationMs !== null ? ` · ${item.durationMs}ms` : ''}`));
    row.append(info, element('span', '', money(item.costUsd)));
    traces.append(row);
  }

  if (revisionView.shouldRender(detail)) {
    const artifacts = $('artifacts');
    artifacts.className = '';
    artifacts.replaceChildren();
    $('artifact-diff').replaceChildren();
    if (!detail.artifacts.length && !detail.documents.length) artifacts.append(element('div', 'empty-state', '当前没有可查看的产物修订。'));
    let selectedGroup = null;
    for (const group of groupArtifactRevisions(detail.artifacts)) {
      const latest = group.revisions.at(-1);
      const row = element('div', 'artifact-row');
      const versionLabel = group.revisions.length === 1 ? `v${latest.version}` : `v1–v${latest.version}`;
      row.append(element('strong', '', `${group.artifactId} · ${versionLabel}`),
        element('small', '', `${latest.rel_path} · 最新 sha256:${latest.content_sha256.slice(0, 12)}`));
      const controls = element('div', 'revision-controls');
      const makeSelect = (labelText, selectedVersion) => {
        const label = element('label', 'revision-label', labelText);
        const select = element('select', 'revision-select');
        select.setAttribute('aria-label', `${group.artifactId} ${labelText}`);
        for (const item of group.revisions) {
          const option = element('option', '', `v${item.version}`);
          option.value = String(item.version);
          select.append(option);
        }
        select.value = String(selectedVersion);
        select.disabled = group.revisions.length === 1;
        label.append(select);
        controls.append(label);
        return select;
      };
      const previous = group.revisions.at(-2) ?? latest;
      const saved = revisionView.selection?.projectId === project.id &&
        revisionView.selection.artifactId === group.artifactId &&
        revisionPair(group, revisionView.selection.baseVersion, revisionView.selection.targetVersion)
        ? revisionView.selection : null;
      const from = makeSelect('基线版本', saved?.baseVersion ?? previous.version);
      const to = makeSelect('对照版本', saved?.targetVersion ?? latest.version);
      const compare = element('button', 'revision-compare');
      compare.type = 'button';
      const comparisonLabel = () => { compare.textContent = Number(from.value) === Number(to.value) ? '查看内容' : '查看差异'; };
      from.addEventListener('change', comparisonLabel);
      to.addEventListener('change', comparisonLabel);
      comparisonLabel();
      compare.addEventListener('click', () => showRevision(group, Number(from.value), Number(to.value)));
      controls.append(compare);
      row.append(controls);
      artifacts.append(row);
      if (saved) selectedGroup = { group, baseVersion: saved.baseVersion, targetVersion: saved.targetVersion };
    }
    if (selectedGroup) void showRevision(selectedGroup.group, selectedGroup.baseVersion, selectedGroup.targetVersion);
    for (const item of detail.documents) {
      const row = element('div', 'artifact-row');
      row.append(element('strong', '', `${item.artifact_id} · 飞书文档`));
      const link = element('a', '', '打开已同步文档 ↗');
      link.href = `https://feishu.cn/docx/${encodeURIComponent(item.feishu_doc_id)}`;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      row.append(link);
      artifacts.append(row);
    }
  }

  renderPreview(project, detail.preview);

  const roles = $('roles');
  roles.replaceChildren();
  if (!detail.roles.length) roles.append(element('span', 'muted', '角色快照暂不可用。'));
  else for (const role of detail.roles) {
    const chip = element('span', 'role-chip');
    chip.append(element('b', '', role.id), element('small', '', role.runtime));
    roles.append(chip);
  }
}

async function loadDetail() {
  if (!state.projectId) return;
  const projectId = state.projectId;
  const request = ++state.detailRequest;
  try {
    const response = await fetch(`/api/projects/${projectId}`);
    if (!response.ok) throw new Error('PROJECT_UNAVAILABLE');
    const detail = await response.json();
    if (detail.project.id !== projectId || state.projectId !== projectId || state.detailRequest !== request) return;
    state.detail = detail;
    reconcileConfirmation();
    renderDetail();
  } catch {
    if (state.projectId === projectId && state.detailRequest === request) {
      clearDetail();
      $('project-meta').textContent = '项目详情暂时不可用，请稍后重试。';
    }
  }
}

async function loadSnapshot() {
  const identity = state.auth;
  const response = await fetch('/api/snapshot');
  if (response.status === 401 && identity === state.auth) {
    applySession({ enabled: true, paired: false }); renderAccess();
  }
  if (!response.ok) throw new Error('SNAPSHOT_UNAVAILABLE');
  const data = await response.json();
  if (identity !== state.auth) throw new Error('STALE_SESSION');
  return data;
}

async function applySnapshot(snapshot) {
  if (state.latestLanes) snapshot.lanes = state.latestLanes;
  state.snapshot = snapshot;
  const selection = reconcileVisibleSelection(snapshot, state.chatId, state.projectId);
  const changed = selection.chatId !== state.chatId || selection.projectId !== state.projectId;
  state.chatId = selection.chatId;
  state.projectId = selection.projectId;
  if (changed) clearDetail();
  reconcileConfirmation();
  renderChannels();
  renderBoard();
  renderChannelConfig();
  $('event-seq').textContent = `seq ${state.snapshot.seq}`;
  if (state.projectId) await loadDetail();
}

let refresh = createRefreshCoordinator(loadSnapshot, applySnapshot);

function connect(seq) {
  state.source?.close();
  const source = new EventSource(`/api/stream?sinceSeq=${seq}`);
  state.source = source;
  source.addEventListener('open', () => { $('connection-dot').classList.add('online'); $('connection-text').textContent = '实时连接'; });
  source.addEventListener('error', () => {
    if (state.source !== source) return;
    $('connection-dot').classList.remove('online'); $('connection-text').textContent = '正在重连';
    if (source.readyState === EventSource.CLOSED) {
      state.source = null;
      void loadSession().catch(showError);
    }
  });
  source.addEventListener('project_event', (event) => { void refresh.request(Number(event.lastEventId)).catch(showError); });
  source.addEventListener('reset', (event) => { void refresh.request(Number(event.lastEventId)).catch(showError); });
  source.addEventListener('lane_snapshot', (event) => {
    if (source !== state.source || !state.snapshot) return;
    state.latestLanes = JSON.parse(event.data);
    state.snapshot.lanes = state.latestLanes;
    renderLanes(state.snapshot.projects.filter((item) => item.chatId === state.chatId));
    void refresh.request().catch(showError);
  });
}

function showError() { $('connection-dot').classList.remove('online'); $('connection-text').textContent = '数据暂不可用'; }
$('channel-select').addEventListener('change', (event) => {
  state.chatId = event.target.value;
  state.projectId = null;
  clearDetail();
  renderChannels();
  renderBoard();
  renderChannelConfig();
});
function button(label, callback, disabled = false, id) {
  const node = element('button', 'action-button', label);
  if (id) node.id = id;
  node.type = 'button'; node.disabled = disabled;
  node.addEventListener('click', callback); return node;
}
function input(label, value, type = 'text') {
  const box = element('label', 'field', label);
  const control = element('input'); control.type = type; control.value = value;
  if (type === 'number') { control.min = '.01'; control.step = '.01'; control.max = '10'; }
  box.append(control); return { box, control };
}
async function postJson(url, value, csrf) {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json',
    ...(csrf ? { 'x-csrf-token': csrf } : {}) }, body: JSON.stringify(value) });
  const result = await response.json();
  return { response, result };
}
function renderAccess() {
  const auth = state.auth;
  $('access-status').textContent = auth?.paired ? '飞书身份已连接' : auth?.enabled === false ? '当前为只读浏览' : '连接飞书后查看项目';
  $('access-help').textContent = auth?.paired
    ? `本次身份仅能操作确认的业务群；${new Date(auth.expiresAt).toLocaleTimeString('zh-CN')} 到期。`
    : auth?.enabled === false ? '本服务尚未启用身份配对；所有管理操作保持关闭。' : '点击连接后，在飞书业务群发送显示的配对指令。';
  $('pair-button').hidden = Boolean(auth?.paired);
  $('pair-button').disabled = auth?.enabled === false || Boolean(state.pairing);
  $('logout-button').hidden = !auth?.paired;
  renderControls(); renderChannelConfig();
}
function applySession(auth, { preserveIntent = false } = {}) {
  clearConfirmation('身份状态已变化；操作尚未发送，请重新确认。');
  const same = auth?.paired && state.auth?.paired && auth.identityDigest === state.auth.identityDigest;
  state.auth = auth;
  if (preserveIntent) privateState.suspend(); else privateState.bind(auth);
  state.pendingCommand = preserveIntent ? null : privateState.pending();
  clearTimeout(state.sessionTimer);
  if (!same) {
    state.studio = null; state.studioKey = null;
    state.source?.close(); state.source = null;
    refresh = createRefreshCoordinator(loadSnapshot, applySnapshot);
    state.snapshot = null; state.latestLanes = null; state.projectId = null; state.chatId = null;
    $('channel-select').replaceChildren(); $('board').replaceChildren(); $('lane-summary').replaceChildren();
    $('pack-name').textContent = ''; $('board-count').textContent = ''; $('event-seq').textContent = '';
    $('connection-dot').classList.remove('online'); $('connection-text').textContent = '未连接';
    $('channel-config').replaceChildren(); state.configKey = null;
    $('control-result').textContent = '';
    clearDetail(); renderStudio();
  }
  if (auth?.paired && privateState.isCurrent(privateState.capture())) {
    state.sessionTimer = setTimeout(() => {
      state.authRevision++;
      applySession({ enabled: auth.enabled, paired: false }); renderAccess();
    }, Math.max(0, auth.expiresAt - Date.now()));
  }
}
async function loadSession() {
  const revision = ++state.authRevision;
  reconcileConfirmation();
  let auth;
  try {
    const response = await fetch('/api/session');
    if (!response.ok) throw new Error('SESSION_UNAVAILABLE');
    auth = await response.json();
  } catch (error) {
    if (revision === state.authRevision) { applySession({ enabled: true, paired: false }, { preserveIntent: true }); renderAccess(); }
    throw error;
  }
  if (revision !== state.authRevision) return;
  applySession(auth); renderAccess();
  const ticket = privateState.capture();
  if (auth.enabled && !auth.paired) return;
  await refresh.request().catch(showError);
  if (revision !== state.authRevision || state.auth !== auth) return;
  if (state.snapshot && !state.source && typeof EventSource === 'function') connect(state.snapshot.seq);
  if (privateState.isCurrent(ticket)) await loadStudio();
}
async function pollPairing() {
  const pair = state.pairing;
  if (!pair) return;
  if (Date.now() >= pair.expiresAt) { state.pairing = null; $('pairing-code').hidden = true; renderAccess(); return; }
  try {
    const { response, result } = await postJson('/api/pairing/exchange', { pollToken: pair.pollToken });
    if (state.pairing !== pair) return;
    if (response.ok && result.paired) {
      state.pairing = null; $('pairing-code').hidden = true;
      await loadSession(); return;
    }
    if (result.status === 'invalid') { state.pairing = null; $('pairing-code').hidden = true; renderAccess(); return; }
  } catch { /* The private poll token stays in memory and never enters the URL. */ }
  state.pairingTimer = setTimeout(() => void pollPairing(), 1800);
}
$('pair-button').addEventListener('click', async () => {
  $('pair-button').disabled = true;
  try {
    const { response, result } = await postJson('/api/pairing', {});
    if (!response.ok) throw new Error('PAIRING_UNAVAILABLE');
    state.pairing = result;
    $('pairing-code').textContent = `/console ${result.code}`; $('pairing-code').hidden = false;
    renderAccess(); void pollPairing();
  } catch { $('access-help').textContent = '暂时无法开始配对，请稍后重试。'; $('pair-button').disabled = false; }
});
$('logout-button').addEventListener('click', async () => {
  const csrf = state.auth?.csrf;
  state.authRevision++;
  applySession({ enabled: true, paired: false }); renderAccess();
  try { const { response } = await postJson('/api/logout', {}, csrf); if (!response.ok) throw new Error('LOGOUT_FAILED'); }
  catch { $('access-help').textContent = '退出尚未确认；私有内容已收起，请重新连接身份后核对。'; return; }
});
async function runControl(command) {
  if (state.controlling || !state.auth?.paired) return;
  clearConfirmation('已开始其他操作，待确认内容已取消。');
  const mutating = !['status', 'budget'].includes(command.action);
  if (mutating && state.pendingCommand && command.requestId !== state.pendingCommand.requestId) {
    $('control-result').textContent = '上一条操作尚待确认，请先重试原操作或在飞书核对。'; return;
  }
  const request = { ...command, requestId: command.requestId || crypto.randomUUID() };
  const ticket = privateState.capture();
  if (!privateState.isCurrent(ticket)) { applySession({ enabled: true, paired: false }); renderAccess(); return; }
  if (mutating) {
    if (!privateState.remember(request)) { $('control-result').textContent = '无法安全保留这条操作编号，尚未发送；请检查浏览器会话存储后再试。'; return; }
    state.pendingCommand = privateState.pending();
  }
  state.controlling = true; renderControls();
  $('control-result').textContent = '正在核对并执行操作…';
  try {
    const { response, result } = await postJson('/api/control', request, state.auth.csrf);
    if (!privateState.isCurrent(ticket)) return;
    if (mutating && !result.uncertain && response.status < 500) { privateState.settle(request.requestId); state.pendingCommand = privateState.pending(); }
    $('control-result').textContent = result.message || ({ PAIRING_REQUIRED: '身份已到期，请重新连接。',
      PROJECT_OWNER_REQUIRED: '只有项目负责人可以操作。', CSRF_REQUIRED: '身份校验已失效，请重新连接。' })[result.error]
      || '操作未执行，请刷新项目状态。';
    if (response.status === 401 || response.status === 403 && result.error === 'CSRF_REQUIRED') await loadSession();
    await refresh.request();
  } catch {
    if (privateState.isCurrent(ticket)) $('control-result').textContent = mutating ? '未能确认操作结果；原操作编号已保留，请用“核对原操作”确认，刷新页面后仍可继续核对。' : '查询暂不可用，请稍后重试。';
  } finally { state.controlling = false; renderControls(); }
}
function renderControls() {
  const detail = state.detail;
  const key = JSON.stringify([detail?.project.id, detail?.project.status, detail?.project.budgetUsd, detail?.stepBudgetUsd,
    detail?.preview?.leaseId, detail?.preview?.url, detail?.preview?.expiresAt,
    detail?.controls, detail?.billing?.unsettledRuntime?.attempts, detail?.budgetNotice, state.auth?.paired, state.auth?.chatId,
    state.auth?.identityDigest, state.auth?.controlsAvailable, state.controlling,
    state.pendingCommand?.requestId, state.confirmation?.command.requestId]);
  if (key === state.controlsKey) return;
  state.controlsKey = key;
  const box = $('project-controls'); box.replaceChildren();
  if (state.pendingCommand) {
    const target = state.snapshot?.projects.find((item) => item.id === state.pendingCommand.projectId)?.code || '群配置';
    box.append(button(`核对原操作 · ${target}`, () => void runControl(state.pendingCommand), state.controlling));
  }
  if (!detail) return;
  if (!state.auth?.paired) { box.append(element('p', 'muted', '连接飞书身份后，可管理自己负责的项目。')); return; }
  if (!state.auth.controlsAvailable) { box.append(element('p', 'muted', '本服务尚未连接项目操作入口。')); return; }
  const project = detail.project;
  if (project.chatId !== state.auth.chatId) { box.append(element('p', 'muted', '本次身份未连接这个业务群，项目仅可浏览。')); return; }
  const busy = state.controlling || Boolean(state.confirmation);
  box.append(button('查看状态', () => void runControl({ action: 'status', projectId: project.id }), busy),
    button('核对预算', () => void runControl({ action: 'budget', projectId: project.id }), busy));
  if (!detail.controls?.owner) box.append(element('span', 'muted', '仅项目负责人可停止、重试或提高预算。'));
  else {
    if (confirmationTarget('preview_stop')) box.append(button('停止预览', event => {
      prepareControl({ action: 'preview_stop', projectId: project.id, leaseId: detail.preview.leaseId }, event.currentTarget);
    }, busy, 'preview-stop-control'));
    if (!['done', 'stopped'].includes(project.status)) box.append(button('停止项目', event => {
      prepareControl({ action: 'stop', projectId: project.id }, event.currentTarget);
    }, busy, 'stop-control'));
    if (project.status === 'failed') {
      if (detail.billing?.unsettledRuntime?.attempts) box.append(element('span', 'muted', '费用待核对，暂不能重试。'));
      else box.append(button('从失败步骤重试', event => {
        prepareControl({ action: 'retry', projectId: project.id }, event.currentTarget);
      }, busy, 'retry-control'));
    }
    if (project.status === 'budget_paused' && detail.billing?.unsettledRuntime?.attempts) {
      box.append(element('span', 'muted', '费用待核对，暂不能提额。请联系管理员核对回执。'));
    } else if (project.status === 'budget_paused' && detail.budgetNotice?.canRaise !== false) {
      const form = element('form', 'inline-form');
      const step = input('单步额度（USD）', Math.min(2, (detail.stepBudgetUsd || .4) + .1).toFixed(2), 'number');
      step.control.max = '2';
      const total = input('项目总额（USD）', Math.min(10, project.budgetUsd + 1).toFixed(2), 'number');
      const submit = element('button', 'action-button', '提高预算并重新执行'); submit.type = 'submit'; submit.disabled = busy;
      submit.id = 'budget-raise-control';
      form.append(step.box, total.box, submit, element('span', 'muted', '保留原费用；新尝试可能计费。'));
      form.addEventListener('submit', (event) => { event.preventDefault();
        prepareControl({ action: 'budget_raise', projectId: project.id,
          stepCents: Math.round(Number(step.control.value) * 100), totalCents: Math.round(Number(total.control.value) * 100) }, submit);
      }); box.append(form);
    }
  }
}
async function loadStudio() {
  const ticket = privateState.capture();
  if (!state.auth?.paired || !privateState.isCurrent(ticket)) return;
  try {
    const response = await fetch('/api/studio');
    if (!response.ok) throw new Error('STUDIO_UNAVAILABLE');
    const studio = await response.json();
    if (!privateState.isCurrent(ticket)) return;
    state.studio = studio; renderStudio();
  } catch { if (privateState.isCurrent(ticket)) $('studio-status').textContent = '已登记团队版本暂不可读取，请稍后刷新。'; }
}
function admissionLabel(release) {
  if (release.admission === 'candidate') return '业务候选';
  if (release.admission === 'archived') return '归档';
  if (release.admission === 'verified') return '正式评测已核验';
  if (release.admission === 'unverified') return '活动登记，评测证据不完整';
  return '快照不可核验';
}
function evaluationLabel(release) {
  if (release.admission === 'archived') return '仅供历史查询';
  if (release.admission === 'candidate') return '候选快照未正式发布';
  if (release.admission === 'verified' && release.evalPassed) return '通过，报告签名及绑定已核验';
  if (!release.registryEvalPassed) return '未登记通过记录';
  if (!release.antiHollowPassed) return '反空壳检查未通过';
  return '缺少可核验的签名报告';
}
function renderStudio() {
  if (!state.auth?.paired || !privateState.isCurrent(privateState.capture())) state.studio = null;
  const studio = state.studio;
  const select = $('studio-pack'); select.replaceChildren();
  for (const id of ['studio-roles', 'studio-workflow', 'studio-evals', 'studio-release']) $(id).replaceChildren();
  if (!studio) { $('studio-status').textContent = '连接飞书身份后，只读查看本群已登记版本；不会读取工作区草稿。'; return; }
  for (const pack of studio.packs) {
    const option = element('option', '', `${pack.id} · ${pack.version} · ${admissionLabel(pack.release)} · ${pack.objects.join(' / ')}`);
    option.value = pack.hash; select.append(option);
  }
  state.studioKey = studio.packs.some((pack) => pack.hash === state.studioKey) ? state.studioKey : studio.packs[0]?.hash;
  select.value = state.studioKey || ''; select.disabled = !studio.packs.length;
  $('studio-status').textContent = studio.unavailable || '只读已登记快照；群默认团队与项目锁定版本分别显示。';
  const pack = studio.packs.find((item) => item.hash === state.studioKey);
  if (!pack) return;
  if (pack.unavailable) { $('studio-roles').append(element('p', 'muted', pack.unavailable)); return; }
  for (const role of pack.roles) {
    const section = element('details', 'role-doc'); section.append(element('summary', '', `${role.name} · ${role.runtime}`));
    section.append(element('p', 'muted', `可读：${role.readDirs.join('、')}；可写：${role.writeDirs.join('、')}`));
    for (const page of [{ title: '身份', content: role.identity }, { title: '工作原则', content: role.soul },
      { title: '角色说明', content: role.instructions }, ...role.skills.map((item) => ({ title: `Skill · ${item.id}`, content: item.content })),
      ...role.wiki.map((item) => ({ title: `Wiki · ${item.path}`, content: item.content }))]) {
      section.append(element('strong', '', page.title), element('pre', 'studio-text', page.content));
    }
    $('studio-roles').append(section);
  }
  $('studio-workflow').append(element('p', 'muted', `${pack.objects.join(' / ')} · ${pack.hash.slice(0, 12)} · 只读`),
    element('pre', 'studio-text', pack.workflow.map((node) => `${node.label || node.id} [${node.type}] ${node.role || '系统'} → ${pack.workflow.find((next) => next.id === (node.next || node.onPass))?.label || node.next || node.onPass || '结束'}`).join('\n')));
  $('studio-evals').append(element('p', 'muted', pack.cases.length ? `${pack.cases.length} 道已声明评测题` : '当前快照未提供可展示的评测题。'));
  for (const item of pack.cases) { const section = element('details', 'role-doc');
    section.append(element('summary', '', item.description || '评测场景'), element('pre', 'studio-text', item.question)); $('studio-evals').append(section); }
  const report = pack.release.report;
  $('studio-evals').append(element('p', 'muted', Number.isFinite(report?.total)
    ? `报告：${report.passed}/${report.total} · ${report.evaluatedAt || '时间未登记'} · ${report.evaluationScope || report.scope || '范围未登记'}${report.signed === true ? ' · 签名已核验' : ''}` : '暂无可核验的已登记评测摘要；未自动调用模型。'));
  $('studio-release').append(element('p', '', `运行登记 · ${admissionLabel(pack.release)}`),
    element('p', '', `反空壳检查 · ${pack.release.antiHollowPassed ? '通过' : '未通过'}`),
    element('p', '', `工坊正式评测 · ${evaluationLabel(pack.release)}`),
    element('p', 'muted', studio.editing.reason));
}
function renderChannelConfig() {
  const channel = state.snapshot?.channels.find((item) => item.chatId === state.chatId);
  const key = JSON.stringify([channel?.chatId, channel?.configHash, channel?.context, state.auth?.paired, state.auth?.chatId, state.auth?.controlsAvailable]);
  if (key === state.configKey) return;
  state.configKey = key;
  const box = $('channel-config'); box.replaceChildren();
  if (!channel) return;
  box.append(element('h4', '', '本群新项目配置'), element('p', 'muted', '只影响以后明确创建的项目，已有项目继续使用原锁定团队和预算。'));
  if (!state.auth?.paired || state.auth.chatId !== channel.chatId || !state.auth.controlsAvailable) {
    box.append(element('p', 'muted', `默认团队：${channel.packId} · 项目额度 ${money(channel.defaultBudgetUsd)}`)); return;
  }
  const form = element('form', 'config-form');
  const pack = input('默认团队 ID', channel.packId);
  const budget = input('新项目总额（USD）', Number(channel.defaultBudgetUsd).toFixed(2), 'number');
  const step = input('新项目单步额度（USD）', Number(channel.stepBudgetUsd).toFixed(2), 'number'); step.control.max = '2';
  const context = element('label', 'field', '群背景（最多1000字）');
  const area = element('textarea'); area.value = channel.context || ''; area.maxLength = 1000; context.append(area);
  const submit = element('button', 'action-button', '更新群配置（需管理员）'); submit.type = 'submit';
  submit.id = 'channel-config-control';
  form.append(pack.box, budget.box, step.box, context, submit);
  form.addEventListener('submit', (event) => { event.preventDefault();
    prepareControl({ action: 'channel_config',
      defaultPackId: pack.control.value.trim(), defaultBudgetCents: Math.round(Number(budget.control.value) * 100),
      stepBudgetCents: Math.round(Number(step.control.value) * 100), expectedConfigHash: channel.configHash, context: area.value }, submit);
  }); box.append(form);
}
$('studio-refresh').addEventListener('click', () => void loadStudio());
$('studio-pack').addEventListener('change', (event) => { state.studioKey = event.target.value; renderStudio(); });
void loadSession().catch(() => {});
