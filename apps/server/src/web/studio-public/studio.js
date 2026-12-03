const $ = id => document.getElementById(id);
const state = { auth: null, generation: 0, authRequest: 0, draftRequest: 0, fileRequest: 0, refreshRequest: 0, listRequest: 0, jobRequest: 0,
  versions: [], sessions: [], channels: [], draft: null, capabilities: {}, assets: [], file: null, dirty: false,
  doctor: null, plan: null, job: null, review: null, intent: null, conflict: null,
  confirmation: null, navigation: null, pending: null, busy: false, sessionTimer: null, jobTimer: null,
  pairingTimer: null, pairingToken: null, cancelRequestedFor: null };
const pendingKey = 'crewos_studio_pending_v1';
const idPattern = /^[A-Za-z0-9:_-]{8,120}$/;
const uuid = () => crypto.randomUUID();
const short = value => String(value || '').slice(0, 12);
const stageLabel = value => ({ deconstruct: '需求拆解', scaffold: '草稿编辑', trial: '待评测', review: '待发布', publishing: '发布中', published: '已发布' }[value] || value);
const jobLabel = value => ({ pending: '等待执行', queued: '等待执行', running: '评测中', canceling: '正在取消', succeeded: '评测完成', completed: '评测完成', failed: '评测失败', canceled: '已取消', cancelled: '已取消', interrupted: '服务中断，未自动重跑' }[value] || value);
const expiry = value => typeof value === 'number' ? value : Date.parse(value || '');
const activeJob = () => state.job && ['pending', 'queued', 'running', 'canceling'].includes(state.job.status);
const releaseEvidenceCurrent = () => !state.job || !state.job.historical && state.job.matchesCurrentPackHash !== false && state.job.packHash === state.draft?.pack_hash;
const draftPath = () => `/api/forge/sessions/${encodeURIComponent(state.draft.id)}`;
const stamp = () => ({ generation: state.generation, draftId: state.draft?.id });
const live = () => state.auth?.paired === true && state.auth.expiresAt > Date.now();
const current = (ticket, draft = false) => live() && ticket.generation === state.generation
  && (!draft || ticket.draftId === state.draft?.id);
function element(tag, text, className) {
  const node = document.createElement(tag); if (text !== undefined) node.textContent = String(text);
  if (className) node.className = className; return node;
}
function message(value) { $('result').textContent = value; }
function failure(error, kind) {
  if (kind === 'save' && ['FORGE_PACK_CHANGED', 'FORGE_ASSET_CONFLICT'].includes(error?.message)) return `草稿已在其他页面更新，本地内容已保留。请在冲突区比较服务器版本后再保存。（${error.message}）`;
  return error?.message || '请求暂不可用，请稍后核对。';
}
const mutationName = kind => ({ clone: '创建隔离草稿', save: '保存文件', doctor: 'doctor 检查', ready: '进入评测准备',
  evaluation: '启动评测', cancel: '停止评测', rework: '返回草稿修订', intent: '准备发布核对单', publish: '发布团队包', activate: '启用团队' }[kind] || '操作');
function mutationResult(kind, data) {
  if (kind === 'evaluation' && data.job) message(`评测任务已登记：${jobLabel(data.job.status)}。请查看任务状态与费用信息。`);
  else if (kind === 'doctor') message(data.ok ? 'doctor 检查通过；尚未运行模型评测，可以进入评测准备。' : 'doctor 发现问题，请按检查结果修订后重试。');
  else message(`${mutationName(kind)}已收到服务端回执。`);
}
function dropStored() { try { globalThis.sessionStorage?.removeItem(pendingKey); } catch { /* No credentials or text are stored. */ } }
function remember(meta) {
  try {
    globalThis.sessionStorage.setItem(pendingKey, JSON.stringify({ identityDigest: state.auth.identityDigest,
      expiresAt: state.auth.expiresAt, requestId: meta.requestId, kind: meta.kind, sessionId: meta.sessionId || null,
      ...(meta.kind === 'cancel' ? { jobId: meta.jobId } : {}) }));
    return true;
  } catch { message('无法保留原操作编号，尚未发送。请检查浏览器会话存储。'); return false; }
}
function restorePending() {
  try {
    const raw = globalThis.sessionStorage?.getItem(pendingKey); if (!raw) return;
    if (raw.length > 2048) throw new Error('INVALID');
    const row = JSON.parse(raw);
    if (Object.keys(row).some(key => !['identityDigest', 'expiresAt', 'requestId', 'kind', 'sessionId', 'jobId'].includes(key))
      || row.identityDigest !== state.auth.identityDigest || row.expiresAt !== state.auth.expiresAt
      || !idPattern.test(row.requestId) || !['clone', 'save', 'doctor', 'ready', 'evaluation', 'cancel', 'rework', 'intent', 'publish', 'activate'].includes(row.kind)
      || (row.kind === 'cancel' ? !/^[a-f0-9-]{36}$/.test(row.jobId || '') : row.jobId !== undefined)
      || row.sessionId !== null && !/^[a-f0-9-]{36}$/.test(row.sessionId)) throw new Error('INVALID');
    state.pending = row; if (row.kind === 'cancel') state.cancelRequestedFor = row.jobId;
  } catch { dropStored(); }
}
function clearConfirmation(restoreFocus = false) {
  const old = state.confirmation; state.confirmation = null; $('confirmation').hidden = true;
  $('confirmation-values').replaceChildren();
  if (restoreFocus && old?.trigger?.isConnected) old.trigger.focus();
}
function clearPrivate() {
  state.generation++; state.draftRequest++; state.fileRequest++; state.refreshRequest++; state.listRequest++; state.jobRequest++;
  clearTimeout(state.sessionTimer); clearTimeout(state.jobTimer); clearTimeout(state.pairingTimer);
  state.auth = null; state.versions = []; state.sessions = []; state.channels = []; state.draft = null; state.capabilities = {};
  state.assets = []; state.file = null; state.dirty = false; state.doctor = null; state.plan = null;
  state.job = null; state.review = null; state.intent = null; state.conflict = null; state.navigation = null;
  state.pending = null; state.busy = false; state.pairingToken = null; state.cancelRequestedFor = null; clearConfirmation();
  $('archive-download').href = '';
  $('file-editor').value = ''; $('new-pack-id').value = ''; $('clone-goal').value = '';
  $('rework-reason').value = '';
  $('file-title').textContent = '选择一个文件'; $('draft-meta').textContent = ''; $('save-state').textContent = '';
  $('eval-help').textContent = '先保存并通过 doctor，再确认预算。'; $('versions-note').textContent = '';
  $('pairing-code').textContent = ''; $('pairing-code').hidden = true;
  for (const id of ['source-version', 'draft-picker', 'file-tree', 'doctor-result', 'evaluation-result', 'release-review', 'release-receipt', 'conflict-content', 'activation-channel', 'activation-result']) $(id).replaceChildren();
  $('activation-budget').value = ''; $('activation-step').value = '';
  $('leave-choice').hidden = true; $('conflict').hidden = true; $('private-workspace').hidden = true;
  $('access-status').textContent = '尚未连接管理员身份'; $('access-help').textContent = '请通过管理员 Bot 发送配对指令。';
  $('pair-button').hidden = false; $('pair-button').disabled = false; $('logout-button').hidden = true; renderButtons();
}
function expire() { clearPrivate(); dropStored(); message('管理员身份已到期，私有内容已清除。请重新连接后读取已保存草稿。'); }
function applySession(auth) {
  const old = state.auth?.identityDigest;
  if (!auth?.paired || !Number.isSafeInteger(auth.expiresAt) || auth.expiresAt <= Date.now()
    || !/^[a-f0-9]{64}$/.test(auth.identityDigest || '')) { clearPrivate(); dropStored(); return; }
  if (old !== auth.identityDigest) clearPrivate();
  state.auth = auth; restorePending(); clearTimeout(state.sessionTimer);
  state.sessionTimer = setTimeout(expire, Math.max(0, auth.expiresAt - Date.now()));
  $('access-status').textContent = '管理员身份已连接'; $('access-help').textContent = '写入仅限此管理员有权管理的隔离草稿；费用和发布均需再次确认。';
  $('pair-button').hidden = true; $('logout-button').hidden = false; $('pairing-code').hidden = true;
  $('private-workspace').hidden = false; renderButtons();
}
async function readJson(path, init = {}) {
  const generation = state.generation;
  const response = await fetch(path, init);
  let data; try { data = await response.json(); } catch { throw new Error('服务未返回可确认的结果。'); }
  if (response.status === 401) { if (generation === state.generation) expire(); throw new Error('管理员身份已失效，请重新连接。'); }
  if (!response.ok) {
    const error = new Error(data.message || data.error || `请求失败（${response.status}）`);
    error.status = response.status; error.uncertain = data.uncertain === true || response.status >= 500; throw error;
  }
  return data;
}
async function loadSession() {
  const seq = ++state.authRequest;
  try {
    const auth = await readJson('/api/session'); if (seq !== state.authRequest) return;
    applySession(auth); if (live()) await loadLists();
  } catch (error) { if (seq === state.authRequest) { clearPrivate(); message(failure(error)); } }
}
async function startPairing() {
  $('pair-button').disabled = true; const seq = ++state.authRequest;
  try {
    const data = await readJson('/api/pairing', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    if (seq !== state.authRequest) return;
    state.pairingToken = data.pollToken; $('pairing-code').textContent = `/studio ${data.code}`; $('pairing-code').hidden = false;
    $('access-help').textContent = '在管理员 Bot 的管理群发送下方指令；本页只等待授权，不会代用业务 Bot 身份。';
    const poll = async () => {
      if (seq !== state.authRequest || !state.pairingToken) return;
      try {
        const auth = await readJson('/api/pairing/exchange', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pollToken: state.pairingToken }) });
        if (seq !== state.authRequest) return;
        if (auth.paired) { state.pairingToken = null; applySession(auth); await loadLists(); return; }
        state.pairingTimer = setTimeout(poll, 1500);
      } catch (error) { if (seq === state.authRequest) { state.pairingToken = null; $('pair-button').disabled = false; message(failure(error)); } }
    };
    state.pairingTimer = setTimeout(poll, 1500);
  } catch (error) { if (seq === state.authRequest) { $('pair-button').disabled = false; message(failure(error)); } }
}
async function logout() {
  const csrf = state.auth?.csrf; state.authRequest++; clearPrivate(); dropStored();
  try { await readJson('/api/logout', { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': csrf || '' }, body: '{}' }); message('已退出，私有内容已清除。'); }
  catch { message('退出结果尚未确认；本页私有内容已清除，请重新连接后核对。'); }
}
function renderButtons() {
  if (state.confirmation && (!current(state.confirmation.ticket, true) || state.confirmation.target !== targetKey())) clearConfirmation();
  const blocked = !live() || state.busy || Boolean(state.pending);
  const draft = Boolean(state.draft); const caps = state.capabilities;
  $('clone-button').disabled = blocked || !state.versions.length;
  $('save-button').disabled = blocked || !caps.edit || !state.file || !state.dirty || Boolean(state.conflict);
  $('file-editor').disabled = !live() || !caps.edit || !state.file || state.busy;
  $('doctor-button').disabled = blocked || !draft || !caps.doctor || state.dirty;
  $('ready-button').hidden = !caps.ready; $('ready-button').disabled = blocked || state.dirty;
  $('eval-button').disabled = blocked || !caps.evaluate || !state.plan?.available || state.dirty || Boolean(activeJob());
  const stopping = state.job?.status === 'canceling' || state.cancelRequestedFor === state.job?.id;
  $('job-cancel').hidden = !state.job || !['queued', 'running', 'canceling'].includes(state.job.status);
  $('job-cancel').disabled = blocked || stopping || !['queued', 'running'].includes(state.job?.status);
  $('job-cancel').textContent = stopping ? '等待停止结果' : '停止本次评测';
  $('job-refresh').disabled = !live() || state.busy;
  $('rework-form').hidden = !caps.rework; $('rework-button').disabled = blocked || !caps.rework || state.dirty;
  $('review-button').disabled = blocked || !caps.publish || state.dirty || !releaseEvidenceCurrent();
  $('publish-button').hidden = !state.intent; $('publish-button').disabled = blocked || state.dirty || !releaseEvidenceCurrent() || !state.intent || !(expiry(state.intent.expiresAt) > Date.now());
  $('activation').hidden = !caps.activate;
  $('activation-button').disabled = blocked || !caps.activate || !state.channels.length;
  $('archive-download').hidden = !live() || state.draft?.stage !== 'published';
  $('archive-download').href = live() && state.draft?.stage === 'published' ? `${draftPath()}/archive` : '';
  $('archive-download').download = state.draft?.stage === 'published' ? `${state.draft.pack_id}.crew.zip` : '';
  $('recover-button').disabled = !live() || state.busy;
  $('recovery').hidden = !state.pending;
  $('recovery-text').textContent = state.pending ? `操作 ${state.pending.requestId}。${state.pending.kind === 'cancel' ? '仅核对原停止回执和同一评测状态，不重发取消或评测。' : '仅查询原回执，不重新执行；当前变更暂不继续。'}` : '';
  $('save-state').textContent = state.file ? state.dirty ? '尚未保存' : '已读取服务器完整版本' : '';
}
async function loadLists() {
  const ticket = stamp(); const seq = ++state.listRequest;
  const [versions, sessions] = await Promise.all([readJson('/api/forge/versions'), readJson('/api/forge/sessions')]);
  if (!current(ticket) || seq !== state.listRequest) return;
  state.versions = versions.versions || []; state.sessions = sessions.sessions || [];
  const selected = $('source-version').value; $('source-version').replaceChildren();
  state.versions.forEach((item, index) => { const option = element('option', `${item.name || item.packId} · ${item.version} · ${short(item.packHash)}`); option.value = String(index); $('source-version').append(option); });
  $('source-version').value = state.versions[Number(selected)] ? selected : '0';
  $('versions-note').textContent = state.versions.length ? '克隆后修改的是新团队 ID 下的隔离草稿。' : '没有可克隆的已登记版本；尚不能创建草稿。';
  renderSessions(); renderButtons();
}
function renderSessions() {
  $('draft-picker').replaceChildren(element('option', '选择我的草稿'));
  $('draft-picker').children[0].value = '';
  state.sessions.forEach(session => { const option = element('option', `${session.pack_id} · ${stageLabel(session.stage)} · ${short(session.pack_hash)}`); option.value = session.id; $('draft-picker').append(option); });
  $('draft-picker').value = state.draft?.id || '';
}
function syncCurrentSession() {
  if (!state.draft) return;
  const index = state.sessions.findIndex(session => session.id === state.draft.id);
  if (index >= 0) state.sessions[index] = state.draft; else state.sessions.push(state.draft);
  const option = Array.from($('draft-picker').children).find(item => item.value === state.draft.id);
  if (option) option.textContent = `${state.draft.pack_id} · ${stageLabel(state.draft.stage)} · ${short(state.draft.pack_hash)}`;
  else renderSessions();
}
function navigate(action) {
  clearConfirmation();
  if (state.busy || state.pending) { message('请先核对当前操作结果，再切换草稿或文件。'); return; }
  if (state.dirty) { state.navigation = action; $('leave-choice').hidden = false; return; }
  action();
}
async function finishNavigation(save) {
  const action = state.navigation; if (!action) return;
  if (save && !await saveFile()) return;
  state.navigation = null; $('leave-choice').hidden = true; if (!save) state.dirty = false; action();
}
async function selectDraft(id) {
  const seq = ++state.draftRequest; state.fileRequest++; state.jobRequest++; state.cancelRequestedFor = null; clearTimeout(state.jobTimer); clearConfirmation();
  state.draft = null; state.capabilities = {}; state.assets = []; state.file = null; state.dirty = false;
  state.doctor = null; state.plan = null; state.job = null; state.review = null; state.intent = null; state.conflict = null;
  $('file-editor').value = ''; $('file-tree').replaceChildren(); $('conflict').hidden = true;
  $('file-title').textContent = '选择一个文件'; $('draft-meta').textContent = id ? '正在读取隔离草稿…' : '尚未选择草稿。';
  for (const key of ['doctor-result', 'evaluation-result', 'release-review', 'release-receipt', 'activation-result']) $(key).replaceChildren();
  renderButtons(); if (!id) { $('draft-meta').textContent = '尚未选择草稿。'; return; }
  const ticket = stamp();
  try {
    const data = await readJson(`/api/forge/sessions/${encodeURIComponent(id)}`);
    if (!current(ticket) || seq !== state.draftRequest) return;
    state.draft = { ...data.session, pack_hash: data.packHash || data.session.pack_hash }; state.capabilities = data.capabilities || {};
    state.job = data.activeEvaluation || data.latestEvaluation || null; scheduleJob(); renderSessions(); renderMeta();
    await refreshDraft(false);
  } catch (error) { if (current(ticket) && seq === state.draftRequest) message(failure(error)); }
}
function renderMeta() {
  $('draft-meta').textContent = state.draft ? `${state.draft.pack_id} · ${stageLabel(state.draft.stage)} · 内容 ${state.draft.pack_hash || '尚未冻结'} · 不影响原登记版本` : '';
}
async function refreshDraft(refreshSession = true) {
  if (!state.draft) return; const ticket = stamp(); const seq = ++state.refreshRequest; const base = draftPath();
  const data = refreshSession ? await readJson(base) : { session: state.draft, capabilities: state.capabilities };
  if (!current(ticket, true) || seq !== state.refreshRequest) return;
  state.draft = { ...data.session, pack_hash: data.packHash || data.session.pack_hash }; state.capabilities = data.capabilities || {}; renderMeta();
  if (data.activeEvaluation || data.latestEvaluation) { state.job = data.activeEvaluation || data.latestEvaluation; scheduleJob(); }
  renderJob();
  if (state.draft.release) $('release-receipt').replaceChildren(element('strong', '已登记发布记录'), element('pre', JSON.stringify(state.draft.release, null, 2), 'studio-text'));
  if (state.draft.stage === 'scaffold') {
    const files = await readJson(`${base}/assets`); if (!current(ticket, true) || seq !== state.refreshRequest) return;
    state.assets = files.assets || []; state.draft.pack_hash = files.packHash || state.draft.pack_hash;
  } else state.assets = [];
  renderMeta(); syncCurrentSession(); renderTree(); renderButtons();
  const plan = await readJson(`${base}/evaluations/plan`); if (!current(ticket, true) || seq !== state.refreshRequest) return;
  state.plan = plan;
  const stageGuidance = {
    scaffold: '先保存文件并通过 doctor，再点击“进入评测准备”；当前草稿阶段不会调用模型。',
    review: '评测已通过；请核对报告后确认发布。需要修订时可返回草稿并重新评测。',
    publishing: '已进入发布流程，请核对发布回执；此阶段不再启动新的评测。',
    published: '此团队已发布；可查看已通过的报告，后续修改请创建新的隔离草稿。',
  };
  const guidance = plan.reason === 'FORGE_STAGE_CONFLICT'
    ? stageGuidance[state.draft.stage] || (state.capabilities.publish ? stageGuidance.review : null) : null;
  $('eval-help').textContent = plan.available
    ? `模型 ${plan.providerId} · ${plan.caseCount} 个用例 · 最大输出 ${plan.maxOutputTokens} Token · 估算最高 USD ${plan.estimatedMaxCostUsd}。提交前再次确认预算。`
    : guidance || `评测尚不可运行：${plan.reason || '当前草稿或模型配置未满足条件'}。`;
  renderButtons();
  if (state.capabilities.activate) await loadChannels(ticket);
}
function renderTree() {
  $('file-tree').replaceChildren();
  if (state.draft && state.draft.stage !== 'scaffold') {
    $('file-tree').append(element('p', '此阶段文件已冻结。当前已读取的正文保持只读；发布核对单会展示文件与差异。', 'muted')); return;
  }
  state.assets.forEach(asset => {
    const button = element('button', asset.relativePath, `file-button${state.file?.relativePath === asset.relativePath ? ' selected' : ''}`);
    button.disabled = asset.editable === false;
    button.type = 'button'; button.addEventListener('click', () => navigate(() => void openFile(asset.relativePath))); $('file-tree').append(button);
  });
}
async function openFile(path) {
  const ticket = stamp(); const seq = ++state.fileRequest;
  state.file = null; state.dirty = false; state.conflict = null; $('file-editor').value = ''; $('conflict').hidden = true;
  $('file-title').textContent = `正在读取 ${path}…`; renderButtons();
  try {
    const data = await readJson(`${draftPath()}/assets?path=${encodeURIComponent(path)}`);
    if (!current(ticket, true) || seq !== state.fileRequest) return;
    if (typeof data.content !== 'string' || data.relativePath !== path || !/^[a-f0-9]{64}$/.test(data.sha256 || '')) throw new Error('文件响应缺少完整正文或校验值，未进入编辑。');
    state.file = data; state.draft.pack_hash = data.packHash; state.dirty = false; state.conflict = null;
    $('file-editor').value = data.content; $('file-title').textContent = path; $('conflict').hidden = true;
    renderMeta(); renderTree(); renderButtons();
  } catch (error) { if (current(ticket, true) && seq === state.fileRequest) message(failure(error)); }
}
function targetKey() { return JSON.stringify([state.draft?.id, state.draft?.pack_hash, state.draft?.stage, state.capabilities,
  state.dirty, state.job?.id, state.job?.matchesCurrentPackHash, state.job?.historical, state.review?.evaluation?.reportSha256,
  state.channels.find(channel => channel.chatId === $('activation-channel').value)?.configHash]); }
function prepareConfirmation({ title, impact, values, action, trigger, allowDirty = false }) {
  if (!live() || state.busy || state.pending || state.dirty && !allowDirty) return;
  clearConfirmation(); state.confirmation = { ticket: stamp(), target: targetKey(), action, trigger };
  $('confirmation-title').textContent = title; $('confirmation-impact').textContent = impact;
  values.forEach(([label, value]) => { const row = element('div', undefined, 'confirmation-row'); row.append(element('dt', label), element('dd', value)); $('confirmation-values').append(row); });
  $('confirmation').hidden = false; $('confirmation').focus();
}
async function acceptConfirmation() {
  const pending = state.confirmation;
  if (!pending || !current(pending.ticket, true) || pending.target !== targetKey() || state.busy || state.pending) { clearConfirmation(); message('身份或草稿状态已变化，请重新核对。'); return; }
  clearConfirmation(); await pending.action();
}
async function mutate(kind, path, payload, method = 'POST', context = {}) {
  if (!live() || state.busy || state.pending) return null;
  const ticket = stamp(); const meta = { requestId: payload.requestId || uuid(), kind, sessionId: state.draft?.id || null,
    ...(kind === 'cancel' ? { jobId: context.jobId } : {}) };
  const body = { ...payload, requestId: meta.requestId };
  if (!remember(meta)) return null;
  state.pending = meta; state.busy = true; message(`正在提交${mutationName(kind)}…`); renderButtons();
  try {
    const data = await readJson(path, { method, headers: { 'content-type': 'application/json', 'x-csrf-token': state.auth.csrf }, body: JSON.stringify(body) });
    if (!current(ticket)) return null;
    if (data.uncertain === true || data.state === 'pending') { const error = new Error('结果尚未确认'); error.uncertain = true; throw error; }
    state.pending = null; dropStored(); mutationResult(kind, data); return data;
  } catch (error) {
    if (current(ticket)) {
      if (error.status && !error.uncertain) { state.pending = null; dropStored(); }
      message(state.pending ? '结果尚未确认，原操作编号已保留。请核对原操作，不要重复执行。' : failure(error, kind));
      if (kind === 'save' && error.status === 409) await loadConflict(ticket);
    }
    return null;
  } finally { if (current(ticket)) { state.busy = false; renderButtons(); } }
}
async function cloneDraft(event) {
  event.preventDefault(); const source = state.versions[Number($('source-version').value)]; if (!source) return;
  if (state.dirty) { message('请先保存当前文件，再创建另一份草稿。'); return; }
  const data = await mutate('clone', '/api/forge/sessions', { packId: $('new-pack-id').value.trim(), goal: $('clone-goal').value.trim(),
    source: { packId: source.packId, version: source.version, packHash: source.packHash } });
  if (!data || !live()) return;
  await loadLists(); if (!data.session?.id) { message('回执没有草稿编号，请刷新草稿列表核对，尚不能确认创建结果。'); return; }
  await selectDraft(data.session.id); message('已从精确登记版本创建隔离草稿。');
}
async function saveFile() {
  if (!state.file || !state.dirty || state.conflict || !state.capabilities.edit) return false;
  const file = state.file; const content = $('file-editor').value; const ticket = stamp();
  const data = await mutate('save', `${draftPath()}/assets?path=${encodeURIComponent(file.relativePath)}`,
    { beforeSha256: file.sha256, expectedPackHash: state.draft.pack_hash, content }, 'PUT');
  if (!data || !current(ticket, true)) return false;
  // Refresh hashes from the full file endpoint; never replace a newer local edit with a receipt preview.
  const latest = await readJson(`${draftPath()}/assets?path=${encodeURIComponent(file.relativePath)}`);
  if (!current(ticket, true) || state.file?.relativePath !== file.relativePath) return false;
  state.file = latest; state.draft.pack_hash = latest.packHash;
  state.dirty = $('file-editor').value !== latest.content; state.doctor = null; state.review = null; state.intent = null;
  $('doctor-result').textContent = '内容已修改，请重新运行 doctor。'; $('release-review').replaceChildren(); renderJob();
  renderMeta(); renderButtons(); await refreshDraft(); message('文件已保存；修改后的内容需要重新检查和评测。'); return !state.dirty;
}
async function loadConflict(ticket) {
  if (!state.file) return; const path = state.file.relativePath;
  try {
    const latest = await readJson(`${draftPath()}/assets?path=${encodeURIComponent(path)}`);
    if (!current(ticket, true) || state.file?.relativePath !== path) return;
    state.conflict = latest; $('conflict-content').textContent = latest.content; $('conflict').hidden = false;
  } catch { if (current(ticket, true)) message('保存冲突，本地内容已保留；服务器正文暂不可读取，请稍后核对。'); }
}
async function doctor() {
  const ticket = stamp(); const data = await mutate('doctor', `${draftPath()}/doctor`, { expectedPackHash: state.draft.pack_hash });
  if (!data || !current(ticket, true)) return;
  state.doctor = data; const box = $('doctor-result'); box.replaceChildren(element('strong', data.ok ? 'doctor 通过' : 'doctor 发现问题', data.ok ? 'report-pass' : 'report-error'));
  const list = element('ul'); (data.issues || []).forEach(issue => list.append(element('li', typeof issue === 'string' ? issue : issue.message || JSON.stringify(issue)))); box.append(list);
  box.append(element('p', `检查内容 ${short(data.packHash)}。静态通过不等于模型评测通过。`)); await refreshDraft();
  if (current(ticket, true)) {
    if (data.ok && data.packHash !== state.draft.pack_hash) message('doctor 已检查原内容，当前草稿已变化，请重新检查。');
    else mutationResult('doctor', data);
  }
}
async function ready() {
  const ticket = stamp(); const data = await mutate('ready', `${draftPath()}/ready`, { expectedPackHash: state.draft.pack_hash });
  if (data && current(ticket, true)) { await refreshDraft(); message('已进入评测准备；请核对用例、模型与预算后执行。'); }
}
function prepareEvaluation(event) {
  event.preventDefault(); if (!state.plan?.available || !state.capabilities.evaluate || activeJob() || state.plan.packHash !== state.draft?.pack_hash) return;
  const maxCostUsd = Number($('eval-budget').value); if (!Number.isFinite(maxCostUsd) || maxCostUsd <= 0) { message('请输入有效的评测费用上限。'); return; }
  if (maxCostUsd < state.plan.estimatedMaxCostUsd) { message('本次费用上限低于服务端估算最高费用，请调整后再确认。'); return; }
  const expectedPackHash = state.draft.pack_hash; const path = `${draftPath()}/evaluations`; const requestId = uuid();
  prepareConfirmation({ title: '确认这一次真实评测', impact: '将调用配置的模型并产生费用；结果未知时只核对原任务，不自动重跑。',
    values: [['草稿', state.draft.pack_id], ['精确内容', expectedPackHash], ['用例与模型', `${state.plan.caseCount} 个 · ${state.plan.providerId}`],
      ['估算最高费用', `USD ${state.plan.estimatedMaxCostUsd}`], ['本次费用上限', `USD ${maxCostUsd.toFixed(2)}`]], trigger: $('eval-button'),
    action: async () => { const ticket = stamp(); const data = await mutate('evaluation', path, { requestId, expectedPackHash, maxCostUsd });
      if (data && current(ticket, true)) { state.job = data.job; renderJob(); renderButtons(); scheduleJob(); } } });
}
function renderJob() {
  const box = $('evaluation-result'); box.replaceChildren(); const job = state.job; $('job-refresh').hidden = !job;
  if (!job) {
    const report = state.draft?.evaluation;
    if (report) box.append(element('strong', '此版本已记录的评测报告'), element('p', `通过 ${report.passed}/${report.total} · 失败 ${report.failures} · 错误 ${report.errors}`),
      element('p', `报告 ${report.reportSha256}；发布时由服务端重新验证。`),
      element('p', typeof report.costUsd === 'number' ? `Token 估算费用 USD ${report.costUsd}；以供应商账单为准。` : '缺少完整用量，Token 估算费用未知。'));
    return;
  }
  box.append(element('strong', `评测 ${job.id} · ${jobLabel(job.status)}`), element('p', `内容 ${short(job.packHash)} · 费用上限 USD ${job.maxCostUsd}`));
  if (Number.isSafeInteger(job.maxOutputTokens) && job.maxOutputTokens > 0) box.append(element('p', `当次模型输出上限：${job.maxOutputTokens} Token。`));
  if (job.matchesCurrentPackHash === false) box.append(element('p', '此任务与当前冻结包或磁盘内容不一致，或当前尚未冻结；仅供参考，不能用于当前发布。', 'report-error'));
  else if (job.packHash !== state.draft?.pack_hash) box.append(element('p', '此报告针对旧内容，不能用于当前草稿发布。', 'report-error'));
  if (job.historical) box.append(element('p', '已返回草稿修订；此报告仅供参考，不能用于下一次发布。', 'report-error'));
  if (job.error) box.append(element('p', typeof job.error === 'string' ? job.error : job.error.code || '评测失败', 'report-error'));
  if (typeof job.knownCostUsd === 'number') box.append(element('p', `已观测部分：Token 估算 USD ${job.knownCostUsd}；${job.unknownAttempts ? `${job.unknownAttempts} 次请求费用未确认` : '已收到的用量已归集'}。`));
  if (job.costUsd === null) box.append(element('p', '缺少完整用量，总 Token 估算费用未知；失败、取消或中断不会抹去已发生的费用。'));
  if (typeof job.knownCostUsd === 'number' || job.report) box.append(element('p', '按观测 Token 与本地单价估算，以供应商账单为准；Luna 缓存写时长未知时按 12 小时档估算。'));
  if (job.status === 'failed') renderFailureDiagnostic(box, job);
  if (job.report) {
    const r = job.report; box.append(element('p', `通过 ${r.passed}/${r.total} · 失败 ${r.failures} · 错误 ${r.errors}`));
    if (r.modelRequests) box.append(element('p', `已发送模型请求 ${r.modelRequests.dispatched}/${r.modelRequests.limit}。`));
    box.append(element('p', r.costUsd === null || r.costUsd === undefined ? '缺少完整用量，Token 估算费用未知。' : `Token 估算费用 USD ${r.costUsd}`));
    box.append(element('p', `报告 ${r.reportSha256 || '尚无可验证报告'}；发布时由服务端重新验证。`));
  }
}
function renderFailureDiagnostic(box, job) {
  const diagnostic = job.diagnostic;
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : '未知';
  const failureCode = typeof diagnostic?.failure === 'string' && /^[A-Z][A-Z0-9_]+$/.test(diagnostic.failure) ? diagnostic.failure : job.error;
  box.append(element('strong', failureCode === 'EVAL_NOT_ALL_PASS' ? '用例未全部通过，未签发可发布报告' : '本次评测失败，未形成可发布报告'));
  if (typeof failureCode === 'string') box.append(element('p', `失败码：${failureCode}`));
  const cases = Array.isArray(diagnostic?.cases) ? diagnostic.cases : [];
  if (!cases.length) { box.append(element('p', '尚无可验证的逐题摘要，请保留任务编号核对。不会自动重试付费评测。')); return; }
  if (diagnostic.modelRequests) box.append(element('p', `已发送模型请求 ${count(diagnostic.modelRequests.dispatched)}/${count(diagnostic.modelRequests.limit)} · 顺序请求审计${diagnostic.modelRequests.sequentialAudit === true ? '已核对' : '尚未确认'}。`));
  const wrap = element('div', undefined, 'eval-case-list'); const table = element('table', undefined, 'eval-cases');
  table.append(element('caption', '逐题评测摘要'));
  const head = element('thead'), headings = element('tr');
  ['用例', '类别 / 节点', '结果', '断言匹配', '可见输出'].forEach(label => headings.append(element('th', label)));
  head.append(headings); table.append(head); const body = element('tbody');
  cases.forEach(item => {
    const row = element('tr'); row.append(element('td', `#${count(item.number)}`));
    const target = element('td'); target.append(element('div', item.category), element('small', item.nodeId)); row.append(target);
    row.append(element('td', item.success === true ? '通过' : item.success === false ? '未通过' : '未判定', item.success === true ? 'report-pass' : 'report-error'));
    const assertions = element('td');
    if (Array.isArray(item.assertions) && item.assertions.length) item.assertions.forEach(assertion => assertions.append(element('div', `${assertion.type}：${assertion.matched === true ? '匹配' : assertion.matched === false ? '未匹配' : '未知'}`)));
    else assertions.append(element('span', '暂无断言摘要'));
    const heading = item.output?.markdownH2 === true ? '有二级标题' : item.output?.markdownH2 === false ? '无二级标题' : '标题情况未知';
    row.append(assertions, element('td', `${count(item.output?.characters)} 字符 · ${count(item.output?.lines)} 行 · ${heading}`)); body.append(row);
  });
  table.append(body); wrap.append(table); box.append(wrap);
  if (cases.some(item => item.output?.characters === 0)) box.append(element('p', '存在可见输出为 0 字的用例；请核对输出上限与模型返回，原因仍需人工确认。'));
  box.append(element('p', '请先返回草稿修订并审阅，再显式确认新的评测预算；当前不会自动重试。'));
}
function scheduleJob() {
  clearTimeout(state.jobTimer);
  if (state.job && ['pending', 'queued', 'running', 'canceling'].includes(state.job.status)) state.jobTimer = setTimeout(() => void refreshJob(), 1500);
}
async function refreshJob() {
  if (!state.job || !state.draft) return; const ticket = stamp(); const id = state.job.id; const seq = ++state.jobRequest;
  try {
    const data = await readJson(`${draftPath()}/evaluations/${encodeURIComponent(id)}`);
    if (!current(ticket, true) || state.job?.id !== id || seq !== state.jobRequest || data.job?.id !== id) return;
    const previousStatus = state.job.status; state.job = data.job;
    if (state.cancelRequestedFor === id && !['pending', 'queued', 'running'].includes(data.job.status)) {
      if (state.pending?.kind === 'cancel' && state.pending.sessionId === state.draft.id && state.pending.jobId === id) { state.pending = null; dropStored(); }
      cancellationMessage(data.job);
    } else if (previousStatus !== data.job.status && ['failed', 'interrupted', 'canceled', 'succeeded'].includes(data.job.status)) message(`评测任务状态：${jobLabel(data.job.status)}。请核对摘要与保留费用；没有自动重试。`);
    renderJob(); renderButtons(); scheduleJob(); await refreshDraft();
  } catch (error) { if (current(ticket, true)) message(`评测状态暂不可确认：${failure(error)}。可以手动核对原任务。`); }
}
function cancellationMessage(job) {
  if (['canceled', 'cancelled'].includes(job.status)) message('本次评测已停止；已发生的费用仍保留。');
  else if (job.status === 'canceling') message('正在等待评测停止；已发生费用仍保留，请继续核对状态。');
  else if (['succeeded', 'completed'].includes(job.status)) message('评测已完成，服务端未将其标记为取消；已发生费用仍保留。');
  else message(`服务端当前状态为“${jobLabel(job.status)}”，尚未确认停止；已发生费用仍保留。`);
}
function prepareCancellation() {
  const job = state.job;
  if (!state.draft || !job || !['queued', 'running'].includes(job.status) || state.cancelRequestedFor === job.id) return;
  const id = job.id, sessionId = state.draft.id, path = `${draftPath()}/evaluations/${encodeURIComponent(id)}/cancel`;
  const requestId = uuid();
  prepareConfirmation({ title: '确认停止本次评测', impact: '请求停止这一个任务；已发生费用仍保留。若报告已进入最终提交，服务端可能返回已完成状态。不会启动新的评测。',
    values: [['草稿', state.draft.pack_id], ['评测任务', id], ['精确内容', job.packHash], ['已观测部分（Token 估算）', typeof job.knownCostUsd === 'number' ? `USD ${job.knownCostUsd}` : '暂未完全确认']],
    trigger: $('job-cancel'), allowDirty: true,
    action: async () => {
      if (state.draft?.id !== sessionId || state.job?.id !== id || !['queued', 'running'].includes(state.job.status) || state.cancelRequestedFor === id) { message('评测对象或状态已变化，尚未发送停止请求。'); return; }
      const ticket = stamp(); state.cancelRequestedFor = id; state.jobRequest++; state.refreshRequest++; clearTimeout(state.jobTimer);
      const data = await mutate('cancel', path, { requestId }, 'POST', { jobId: id });
      if (!current(ticket, true) || state.job?.id !== id) return;
      if (data?.job?.id === id) { state.job = data.job; cancellationMessage(data.job); renderJob(); }
      else if (!state.pending) { state.cancelRequestedFor = null; if (data) message('停止回执未包含原任务状态，请核对该任务。'); }
      renderButtons(); scheduleJob();
    } });
}
async function recoverCancellation(meta, ticket) {
  let receipt;
  try { receipt = await readJson(`/api/forge/requests/${encodeURIComponent(meta.requestId)}`); }
  catch { if (!current(ticket)) return; }
  if (!current(ticket)) return;
  if (receipt?.state === 'complete' && receipt.result?.ok === false) {
    state.pending = null; state.cancelRequestedFor = null; dropStored(); message(`停止操作未成功：${receipt.result.error || '请核对当前任务'}。没有重新发送。`); return;
  }
  const data = await readJson(`/api/forge/sessions/${encodeURIComponent(meta.sessionId)}/evaluations/${encodeURIComponent(meta.jobId)}`);
  if (!current(ticket) || data.job?.id !== meta.jobId) return;
  if (state.draft?.id !== meta.sessionId) await selectDraft(meta.sessionId);
  if (!current(ticket)) return;
  if (state.draft?.id !== meta.sessionId) throw new Error('原评测所在草稿暂不可读取，请稍后核对。');
  state.cancelRequestedFor = meta.jobId;
  if (receipt?.state === 'complete' || !['pending', 'queued', 'running'].includes(data.job.status)) { state.pending = null; dropStored(); }
  if (state.job && state.job.id !== meta.jobId) { message(`原评测状态为“${jobLabel(data.job.status)}”；当前另一任务未被替换，也未发送新评测。`); return; }
  state.job = data.job; renderJob(); cancellationMessage(data.job); scheduleJob();
}
function prepareRework(event) {
  event.preventDefault(); if (!state.capabilities.rework) return;
  const reason = $('rework-reason').value.trim(); if (!reason) { message('请说明需要修订的内容。'); return; }
  const path = `${draftPath()}/rework`; const payload = { requestId: uuid(), reason };
  prepareConfirmation({ title: '确认返回草稿修订', impact: '恢复隔离草稿编辑；下一次发布需要重新通过检查与评测，不会自动调用模型。',
    values: [['团队', state.draft.pack_id], ['当前内容', state.draft.pack_hash], ['修订原因', reason]], trigger: $('rework-button'),
    action: async () => { const ticket = stamp(); const data = await mutate('rework', path, payload);
      if (data && current(ticket, true)) { state.intent = null; state.review = null; state.doctor = null;
        if (state.job) state.job.historical = true; $('release-review').replaceChildren(); renderJob();
        await refreshDraft(); message('已返回隔离草稿；请编辑后重新检查和评测。'); } } });
}
async function loadReview() {
  if (!state.draft || !state.capabilities.publish || state.dirty || !releaseEvidenceCurrent()) return; clearConfirmation(); const ticket = stamp();
  try {
    const data = await readJson(`${draftPath()}/review`); if (!current(ticket, true) || state.dirty || !releaseEvidenceCurrent() || data.review.packHash !== state.draft.pack_hash) return;
    state.review = data.review;
    const review = data.review; const box = $('release-review'); box.replaceChildren(element('strong', `发布核对单 · ${review.label}`));
    box.append(element('p', `团队 ${review.packId} · 内容 ${review.packHash}`), element('p', `评测 ${review.evaluation.passed}/${review.evaluation.total} · 报告 ${review.evaluation.reportSha256}`));
    const initial = element('details'); initial.append(element('summary', `${review.initialFiles.length} 个初始文件`), element('pre', review.initialFiles.join('\n'), 'studio-text')); box.append(initial);
    review.changes.forEach(change => { const row = element('details'); row.append(element('summary', change.relativePath), element('pre', change.diff || '无文本差异', 'studio-text')); box.append(row); });
    box.append(element('strong', '环境契约'), element('pre', JSON.stringify(review.environmentContract, null, 2), 'studio-text'));
    const result = await mutate('intent', `${draftPath()}/publish-intent`, { expectedPackHash: data.review.packHash, reportSha256: data.review.evaluation.reportSha256 });
    if (!result || !current(ticket, true)) return; state.intent = result; renderButtons();
  } catch (error) { if (current(ticket, true)) message(failure(error)); }
}
function preparePublish() {
  const intent = state.intent; const review = intent?.review;
  if (!review || state.dirty || !releaseEvidenceCurrent() || !(expiry(intent.expiresAt) > Date.now()) || review.packHash !== state.draft?.pack_hash) { message('发布核对单已过期或内容变化，请重新读取。'); return; }
  const path = `${draftPath()}/publish`; const requestId = uuid();
  const payload = { requestId, token: intent.token, approvalId: intent.approvalId, expectedPackHash: review.packHash, reportSha256: review.evaluation.reportSha256 };
  prepareConfirmation({ title: '确认发布这份团队包', impact: '将生成不可变正式发布回执；不会修改旧项目，也不会自动更改业务群默认团队。',
    values: [['团队', review.packId], ['精确内容', review.packHash], ['评测报告', review.evaluation.reportSha256],
      ['变更', `${review.initialFiles.length} 个初始文件 · ${review.changes.length} 项后续变更`], ['环境契约', JSON.stringify(review.environmentContract)]], trigger: $('publish-button'),
    action: async () => { if (!(expiry(intent.expiresAt) > Date.now())) { message('发布确认已过期，请重新读取核对单。'); return; }
      const ticket = stamp(); const data = await mutate('publish', path, payload);
      if (data && current(ticket, true)) { showReceipt(data); state.intent = null; await refreshDraft(); } } });
}
function showReceipt(data) {
  const box = $('release-receipt'); box.replaceChildren(element('strong', '服务端发布回执'), element('pre', JSON.stringify(data, null, 2), 'studio-text'));
  message('已取得发布回执。新项目采用需另行配置与准入，已有项目保持原版本。');
}
function channelLabel(channel) {
  const known = state.channels.find(item => item.chatId === channel.chatId);
  for (const candidate of [channel.label, channel.name, known?.label, known?.name]) {
    const name = typeof candidate === 'string' ? candidate.trim() : '';
    if (name && name !== channel.chatId && !/^oc_[a-z0-9_-]+$/i.test(name)) return name;
  }
  return `业务群 ${Math.max(0, state.channels.findIndex(item => item.chatId === channel.chatId)) + 1}`;
}
async function loadChannels(ticket = stamp()) {
  const data = await readJson('/api/forge/channels'); if (!current(ticket, true)) return;
  const selected = $('activation-channel').value;
  if (JSON.stringify(state.channels) === JSON.stringify(data.channels || [])) { renderButtons(); return; }
  state.channels = data.channels || [];
  $('activation-channel').replaceChildren(); state.channels.forEach(channel => { const option = element('option', channelLabel(channel)); option.value = channel.chatId; $('activation-channel').append(option); });
  $('activation-channel').value = state.channels.some(channel => channel.chatId === selected) ? selected : state.channels[0]?.chatId || '';
  fillChannelBudgets(); renderButtons();
  if (!state.channels.length) $('activation-result').textContent = '没有明确准入的业务群，尚不能启用。';
}
function fillChannelBudgets() {
  const channel = state.channels.find(item => item.chatId === $('activation-channel').value);
  $('activation-budget').value = channel ? (channel.defaultBudgetCents / 100).toFixed(2) : '';
  $('activation-step').value = channel ? (channel.stepBudgetCents / 100).toFixed(2) : '';
}
function showActivation(data) {
  const snapshot = data.snapshot;
  if (!snapshot) { message('已收到启用回执，请重新读取群配置核对。'); return; }
  $('activation-result').textContent = `${channelLabel(snapshot)} 的新项目默认团队：${snapshot.defaultPackId}。已有项目保持原锁定版本。`;
  message('已取得群配置启用回执。');
}
function prepareActivation(event) {
  event.preventDefault(); if (!state.capabilities.activate) return;
  const channel = state.channels.find(item => item.chatId === $('activation-channel').value); if (!channel) return;
  const defaultBudgetCents = Math.round(Number($('activation-budget').value) * 100), stepBudgetCents = Math.round(Number($('activation-step').value) * 100);
  if (!Number.isSafeInteger(defaultBudgetCents) || !Number.isSafeInteger(stepBudgetCents) || stepBudgetCents < 1 || stepBudgetCents > 200 || defaultBudgetCents < stepBudgetCents || defaultBudgetCents > 1000) { message('预算需满足：单步 USD 0.01–2，总额不低于单步且不高于 USD 10。'); return; }
  const path = `${draftPath()}/activate`; const payload = { requestId: uuid(), chatId: channel.chatId, expectedConfigHash: channel.configHash, defaultBudgetCents, stepBudgetCents };
  prepareConfirmation({ title: '确认启用到这个业务群', impact: '只影响本群以后明确创建的新项目，已有项目的团队和预算保持原样。',
    values: [['业务群', channelLabel(channel)], ['原默认团队', channel.defaultPackId], ['新默认团队', state.draft.pack_id], ['正式内容', state.draft.pack_hash], ['新项目预算', `总额 USD ${(defaultBudgetCents / 100).toFixed(2)} · 单步 USD ${(stepBudgetCents / 100).toFixed(2)}`]], trigger: $('activation-button'),
    action: async () => { const ticket = stamp(); const data = await mutate('activate', path, payload); if (data && current(ticket, true)) { showActivation(data); await loadChannels(ticket); } } });
}
async function recover() {
  const meta = state.pending; if (!meta || !live() || state.busy) return; const ticket = stamp(); state.busy = true; renderButtons();
  try {
    if (meta.kind === 'cancel') { await recoverCancellation(meta, ticket); return; }
    const receipt = await readJson(`/api/forge/requests/${encodeURIComponent(meta.requestId)}`); if (!current(ticket)) return;
    if (receipt.state !== 'complete' || !receipt.result || typeof receipt.result !== 'object') { message('原操作仍未完成或回执不完整；已保留编号，没有重新执行。'); return; }
    state.pending = null; dropStored(); const data = receipt.result;
    if (data?.ok === false) { message(`原操作已结束但未成功：${data.error || data.message || '请核对草稿状态'}。没有重新发送。`); return; }
    await loadLists();
    if (meta.kind === 'clone' && data?.session?.id) await selectDraft(data.session.id);
    else if (meta.sessionId && state.draft?.id !== meta.sessionId) await selectDraft(meta.sessionId);
    else if (state.draft) await refreshDraft();
    if (!current(ticket)) return;
    if (meta.kind === 'publish') showReceipt(data);
    else if (meta.kind === 'activate') showActivation(data);
    else message('已查询到原操作的完成回执，没有重复执行。');
    if (meta.kind === 'evaluation' && data.job && state.draft?.id === meta.sessionId) { state.job = data.job; renderJob(); scheduleJob(); }
    if (meta.kind === 'intent' && data.token && state.draft?.id === meta.sessionId) state.intent = data;
  } catch (error) { if (current(ticket)) message(`原操作结果仍未确认：${failure(error)}。没有重新发送。`); }
  finally { if (current(ticket)) { state.busy = false; renderButtons(); } }
}
$('pair-button').addEventListener('click', () => void startPairing());
$('logout-button').addEventListener('click', () => void logout());
$('clone-form').addEventListener('submit', event => void cloneDraft(event).catch(error => message(failure(error))));
$('draft-refresh').addEventListener('click', () => void loadLists().catch(error => message(failure(error))));
$('draft-picker').addEventListener('change', event => { const id = event.target.value; $('draft-picker').value = state.draft?.id || ''; navigate(() => void selectDraft(id)); });
$('file-editor').addEventListener('input', () => { state.dirty = Boolean(state.file && $('file-editor').value !== state.file.content); clearConfirmation(); state.intent = null; renderButtons(); });
$('save-button').addEventListener('click', () => void saveFile().catch(error => message(failure(error))));
$('doctor-button').addEventListener('click', () => void doctor().catch(error => message(failure(error))));
$('ready-button').addEventListener('click', () => void ready().catch(error => message(failure(error))));
$('leave-save').addEventListener('click', () => void finishNavigation(true).catch(error => message(failure(error))));
$('leave-discard').addEventListener('click', () => void finishNavigation(false));
$('leave-stay').addEventListener('click', () => { state.navigation = null; $('leave-choice').hidden = true; });
$('conflict-rebase').addEventListener('click', () => { if (!state.conflict || state.busy) return; state.file = state.conflict; state.draft.pack_hash = state.conflict.packHash; state.conflict = null; $('conflict').hidden = true; state.dirty = $('file-editor').value !== state.file.content; state.intent = null; renderMeta(); renderButtons(); });
$('eval-form').addEventListener('submit', prepareEvaluation);
$('rework-form').addEventListener('submit', prepareRework);
$('job-refresh').addEventListener('click', () => void refreshJob());
$('job-cancel').addEventListener('click', prepareCancellation);
$('review-button').addEventListener('click', () => void loadReview());
$('publish-button').addEventListener('click', preparePublish);
$('activation-form').addEventListener('submit', prepareActivation);
$('activation-channel').addEventListener('change', () => { clearConfirmation(); fillChannelBudgets(); });
$('recover-button').addEventListener('click', () => void recover());
$('confirmation-cancel').addEventListener('click', () => clearConfirmation(true));
$('confirmation-accept').addEventListener('click', () => void acceptConfirmation().catch(error => message(failure(error))));
$('confirmation').addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); clearConfirmation(true); message('已取消，操作尚未发送。'); } });
void loadSession();
