import { createRefreshCoordinator } from './refresh-coordinator.js';
import { diffLines } from './revision-diff.js';
import { createRevisionViewState, groupArtifactRevisions, reconcileVisibleSelection, revisionPair } from './revision-selection.js';

const state = { snapshot: null, chatId: null, projectId: null, detail: null, source: null,
  latestLanes: null, detailRequest: 0, previewKey: null };
const revisionView = createRevisionViewState();
const $ = (id) => document.getElementById(id);

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function money(value) { return `$${Number(value || 0).toFixed(4)}`; }
function statusLabel(status) {
  return ({ queued: '排队', running: '执行中', waiting_gate: '待确认', budget_paused: '预算暂停', done: '已完成', failed: '异常', stopped: '已停止' })[status] || status;
}
function columnFor(status) {
  if (status === 'queued') return 0;
  if (status === 'running') return 1;
  if (status === 'waiting_gate' || status === 'budget_paused') return 2;
  return 3;
}
function statusClass(status) {
  return status === 'done' ? 'done' : status === 'failed' || status === 'stopped' ? 'failed'
    : status === 'waiting_gate' || status === 'budget_paused' ? 'waiting' : 'running';
}
function shortId(project) { return project.code; }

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
      (prior && (prior.artifactId !== pair.artifactId || prior.version !== pair.baseVersion))) {
      throw new Error('REVISION_ID_MISMATCH');
    }
    if (state.projectId !== projectId || state.detail?.project.id !== projectId || !revisionView.isCurrent(request)) return;
    const comparison = diffLines(prior?.content ?? '', current.content);
    panel.replaceChildren(element('strong', '', `${pair.artifactId} · ${prior ? `v${pair.baseVersion} → v${pair.targetVersion}` : `v${pair.targetVersion} 内容`}`));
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
    const option = element('option', '', channel.name || channel.chatId);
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
    for (const [key, label] of [['control', 'Control / Chat'], ['standard', 'Standard'], ['heavy_acp', 'Heavy ACP']]) {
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
  for (const project of projects) groups[columnFor(project.status)].push(project);
  const board = $('board');
  board.replaceChildren();
  const labels = ['澄清 / 立项', '执行中', '待确认', '归档 / 异常'];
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
      button.append(element('span', 'id', `${shortId(project)} · ${statusLabel(project.status)}`),
        element('strong', '', project.title), element('span', 'node', `当前步骤：${project.nodeId}`),
        element('span', 'money', `${money(project.spentUsd)} / ${money(project.budgetUsd)}`));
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
  state.detail = null;
  state.detailRequest++;
  revisionView.reset();
  state.previewKey = null;
  $('project-title').textContent = state.projectId ? '正在读取项目…' : '选择一个项目';
  $('project-meta').textContent = state.projectId ? '正在读取已授权的项目详情。' : '从看板选择项目，查看锁定的步骤、产物与账单。';
  $('project-state').textContent = '';
  for (const id of ['workflow', 'budget', 'traces', 'artifacts', 'artifact-diff', 'preview', 'roles']) $(id).replaceChildren();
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
    preview.append(element('div', 'empty-state', '该项目暂无有效预览租约。批准发布后可从独立预览服务启动。'));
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
  $('project-title').textContent = `${shortId(project)} ${project.title}`;
  $('project-meta').textContent = `${project.packId} · ${project.packVersion} · 当前步骤 ${project.nodeId} · 最近更新 ${new Date(project.updatedAt).toLocaleString('zh-CN')}`;
  const stateNode = $('project-state');
  stateNode.className = `status-pill ${statusClass(project.status)}`;
  stateNode.textContent = statusLabel(project.status);

  const steps = $('workflow');
  steps.className = 'workflow-list';
  steps.replaceChildren();
  if (!detail.workflow.nodes?.length) steps.append(element('span', 'empty-state', '锁定的工作流快照暂不可用。'));
  else detail.workflow.nodes.forEach((node, index) => {
    if (index) steps.append(element('span', 'workflow-arrow', '→'));
    const checkpoint = detail.steps.find((item) => item.node_id === node.id && item.status === 'done');
    const box = element('div', `workflow-step${node.id === project.nodeId ? ' current' : checkpoint ? ' done' : ''}`);
    box.append(element('strong', '', node.id), element('span', '', `${node.type} · ${node.role || '系统'}${checkpoint ? ' · 已完成' : ''}`));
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
  if (ratio >= 1) fill.classList.add('stop'); else if (ratio >= .8) fill.classList.add('warning');
  track.append(fill);
  budget.append(total, track, element('div', 'muted', `${Math.round(ratio * 100)}% 已使用 · 数据来自项目账本`));
  const traces = $('traces');
  traces.replaceChildren();
  if (!detail.steps.length) traces.append(element('div', 'empty-state', '尚无完成步骤的计费记录。'));
  for (const item of detail.steps.slice(-8).reverse()) {
    const row = element('div', 'trace-row');
    row.append(element('span', '', `${item.node_id} · ${item.model_used || item.runtime_kind}`),
      element('span', '', `${money(item.cost_usd)} · ${item.duration_ms}ms`));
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
      const compare = element('button', 'revision-compare', group.revisions.length > 1 ? '查看差异' : '查看内容');
      compare.type = 'button';
      compare.addEventListener('click', () => { void showRevision(group, Number(from.value), Number(to.value)); });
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
    renderDetail();
  } catch {
    if (state.projectId === projectId && state.detailRequest === request) {
      clearDetail();
      $('project-meta').textContent = '项目详情暂时不可用，请稍后重试。';
    }
  }
}

async function loadSnapshot() {
  const response = await fetch('/api/snapshot');
  if (!response.ok) throw new Error('SNAPSHOT_UNAVAILABLE');
  return response.json();
}

async function applySnapshot(snapshot) {
  if (state.latestLanes) snapshot.lanes = state.latestLanes;
  state.snapshot = snapshot;
  const selection = reconcileVisibleSelection(snapshot, state.chatId, state.projectId);
  const changed = selection.chatId !== state.chatId || selection.projectId !== state.projectId;
  state.chatId = selection.chatId;
  state.projectId = selection.projectId;
  if (changed) clearDetail();
  renderChannels();
  renderBoard();
  $('event-seq').textContent = `seq ${state.snapshot.seq}`;
  if (state.projectId) await loadDetail();
}

const refresh = createRefreshCoordinator(loadSnapshot, applySnapshot);

function connect(seq) {
  state.source?.close();
  const source = new EventSource(`/api/stream?sinceSeq=${seq}`);
  state.source = source;
  source.addEventListener('open', () => { $('connection-dot').classList.add('online'); $('connection-text').textContent = '实时连接'; });
  source.addEventListener('error', () => { $('connection-dot').classList.remove('online'); $('connection-text').textContent = '正在重连'; });
  source.addEventListener('project_event', (event) => { void refresh.request(Number(event.lastEventId)).catch(showError); });
  source.addEventListener('reset', (event) => { void refresh.request(Number(event.lastEventId)).catch(showError); });
  source.addEventListener('lane_snapshot', (event) => {
    if (!state.snapshot) return;
    state.latestLanes = JSON.parse(event.data);
    state.snapshot.lanes = state.latestLanes;
    renderLanes(state.snapshot.projects.filter((item) => item.chatId === state.chatId));
  });
}

function showError() { $('connection-dot').classList.remove('online'); $('connection-text').textContent = '数据暂不可用'; }
$('channel-select').addEventListener('change', (event) => {
  state.chatId = event.target.value;
  state.projectId = null;
  clearDetail();
  renderChannels();
  renderBoard();
});
void refresh.request().then(() => connect(state.snapshot.seq)).catch(showError);
