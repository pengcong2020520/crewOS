import { createRefreshCoordinator } from './refresh-coordinator.js';
import { diffLines } from './revision-diff.js';
import { createRevisionViewState, groupArtifactRevisions, reconcileVisibleSelection, revisionPair } from './revision-selection.js';
import { createConsolePrivateState } from './private-state.js';

const state = { snapshot: null, chatId: null, projectId: null, detail: null, source: null,
  latestLanes: null, detailRequest: 0, previewKey: null, auth: null, studio: null, studioKey: null,
  pairing: null, pairingTimer: null, pendingCommand: null, controlling: false, controlsKey: null, configKey: null,
  authRevision: 0, sessionTimer: null };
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
function statusLabel(status) {
  return ({ queued: '排队', running: '执行中', waiting_gate: '待确认', budget_paused: '预算暂停', done: '已完成', failed: '异常', stopped: '已停止' })[status] || status;
}
function columnFor(status) {
  if (status === 'queued' || status === 'running') return 0;
  if (status === 'waiting_gate') return 1;
  return status === 'done' ? 3 : 2;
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
  const labels = ['进行中', '等你确认', '需处理', '已完成'];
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
  renderControls();
  $('project-title').textContent = `${shortId(project)} ${project.title}`;
  const currentStep = detail.workflow.nodes?.find((node) => node.id === project.nodeId);
  $('project-meta').textContent = `${project.packId} · ${project.packVersion} · 当前步骤 ${currentStep?.label || project.nodeId} · 最近更新 ${new Date(project.updatedAt).toLocaleString('zh-CN')}`;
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
  renderChannelConfig();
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
  renderChannelConfig();
});
function button(label, callback, disabled = false) {
  const node = element('button', 'action-button', label);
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
  $('access-status').textContent = auth?.paired ? '飞书身份已连接' : '当前为只读浏览';
  $('access-help').textContent = auth?.paired
    ? `本次身份仅能操作确认的业务群；${new Date(auth.expiresAt).toLocaleTimeString('zh-CN')} 到期。`
    : auth?.enabled === false ? '本服务尚未启用身份配对；所有管理操作保持关闭。' : '点击连接后，在飞书业务群发送显示的配对指令。';
  $('pair-button').hidden = Boolean(auth?.paired);
  $('pair-button').disabled = auth?.enabled === false || Boolean(state.pairing);
  $('logout-button').hidden = !auth?.paired;
  renderControls(); renderChannelConfig();
}
function applySession(auth, { preserveIntent = false } = {}) {
  const same = auth?.paired && state.auth?.paired && auth.identityDigest === state.auth.identityDigest;
  state.auth = auth;
  if (preserveIntent) privateState.suspend(); else privateState.bind(auth);
  state.pendingCommand = preserveIntent ? null : privateState.pending();
  clearTimeout(state.sessionTimer);
  if (!same) {
    state.studio = null; state.studioKey = null;
    for (const channel of state.snapshot?.channels || []) channel.context = '';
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
  let auth;
  try {
    const response = await fetch('/api/session');
    if (!response.ok) throw new Error('SESSION_UNAVAILABLE');
    auth = await response.json();
  } catch (error) {
    if (revision === state.authRevision) { applySession({ enabled: false, paired: false }, { preserveIntent: true }); renderAccess(); }
    throw error;
  }
  if (revision !== state.authRevision) return;
  applySession(auth); renderAccess();
  const ticket = privateState.capture();
  // Pairing changes which channel context is visible; do not edit an anonymous snapshot.
  if (state.snapshot) await refresh.request().catch(showError);
  if (revision !== state.authRevision) return;
  if (state.projectId) await loadDetail();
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
  void refresh.request().catch(showError);
});
async function runControl(command) {
  if (state.controlling || !state.auth?.paired) return;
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
    detail?.controls, state.auth?.paired, state.auth?.chatId, state.auth?.identityDigest, state.auth?.controlsAvailable, state.controlling, state.pendingCommand?.requestId]);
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
  const busy = state.controlling;
  box.append(button('查看状态', () => void runControl({ action: 'status', projectId: project.id }), busy),
    button('核对预算', () => void runControl({ action: 'budget', projectId: project.id }), busy));
  if (!detail.controls?.owner) box.append(element('span', 'muted', '仅项目负责人可停止、重试或提高预算。'));
  else {
    if (!['done', 'stopped'].includes(project.status)) box.append(button('停止项目', () => {
      if (confirm(`停止 ${project.code}？已发生的费用会保留。`)) void runControl({ action: 'stop', projectId: project.id });
    }, busy));
    if (project.status === 'failed') box.append(button('从失败步骤重试', () => {
      if (confirm(`重新执行 ${project.code} 的失败步骤？可能产生新的模型费用。`)) void runControl({ action: 'retry', projectId: project.id });
    }, busy));
    if (project.status === 'budget_paused') {
      const form = element('form', 'inline-form');
      const step = input('单步额度（USD）', Math.min(2, (detail.stepBudgetUsd || .4) + .1).toFixed(2), 'number');
      step.control.max = '2';
      const total = input('项目总额（USD）', Math.min(10, project.budgetUsd + 1).toFixed(2), 'number');
      const submit = element('button', 'action-button', '提高预算并重新执行'); submit.type = 'submit'; submit.disabled = busy;
      form.append(step.box, total.box, submit, element('span', 'muted', '保留原费用；新尝试可能计费。'));
      form.addEventListener('submit', (event) => { event.preventDefault();
        if (confirm('确认按填写的新额度重新执行？')) void runControl({ action: 'budget_raise', projectId: project.id,
          stepCents: Math.round(Number(step.control.value) * 100), totalCents: Math.round(Number(total.control.value) * 100) });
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
function renderStudio() {
  if (!state.auth?.paired || !privateState.isCurrent(privateState.capture())) state.studio = null;
  const studio = state.studio;
  const select = $('studio-pack'); select.replaceChildren();
  for (const id of ['studio-roles', 'studio-workflow', 'studio-evals', 'studio-release']) $(id).replaceChildren();
  if (!studio) { $('studio-status').textContent = '连接飞书身份后，只读查看本群已登记版本；不会读取工作区草稿。'; return; }
  for (const pack of studio.packs) {
    const option = element('option', '', `${pack.id} · ${pack.version} · ${pack.objects.join(' / ')}`);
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
    ? `报告：${report.passed}/${report.total} · ${report.evaluatedAt || '时间未登记'} · ${report.scope || '范围未登记'}` : '暂无已登记评测报告；未自动调用模型。'));
  $('studio-release').append(element('p', '', `登记状态：${pack.release.status === 'active' ? '已发布' : pack.release.status === 'canary' ? '候选' : '归档'}`),
    element('p', '', `反空壳检查：${pack.release.antiHollowPassed ? '通过' : '未通过'}；评测门禁：${pack.release.evalPassed ? '通过' : '未通过'}`),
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
  form.append(pack.box, budget.box, step.box, context, submit);
  form.addEventListener('submit', (event) => { event.preventDefault();
    if (confirm('更新本群未来新项目的配置？已有项目保持原设置。')) void runControl({ action: 'channel_config',
      defaultPackId: pack.control.value.trim(), defaultBudgetCents: Math.round(Number(budget.control.value) * 100),
      stepBudgetCents: Math.round(Number(step.control.value) * 100), expectedConfigHash: channel.configHash, context: area.value });
  }); box.append(form);
}
$('studio-refresh').addEventListener('click', () => void loadStudio());
$('studio-pack').addEventListener('change', (event) => { state.studioKey = event.target.value; renderStudio(); });
void loadSession().catch(() => {});
void refresh.request().then(() => connect(state.snapshot.seq)).catch(showError);
