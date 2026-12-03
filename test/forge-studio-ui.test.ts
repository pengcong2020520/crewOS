import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createContext, runInContext } from 'node:vm';
import { test } from 'node:test';

const publicRoot = new URL('../apps/server/src/web/studio-public/', import.meta.url);
class Storage {
  rows = new Map<string, string>();
  getItem(key: string) { return this.rows.get(key) ?? null; }
  setItem(key: string, value: string) { this.rows.set(key, value); }
  removeItem(key: string) { this.rows.delete(key); }
}
class Element {
  children: Element[] = []; ownText = ''; value = ''; hidden = false; disabled = false; id = '';
  isConnected = true; focused = false; className = ''; type = '';
  handlers = new Map<string, Array<(event: any) => unknown>>();
  constructor(readonly tagName = 'DIV') {}
  get textContent(): string { return this.ownText + this.children.map(child => child.textContent).join(''); }
  set textContent(value: string) { this.ownText = value; this.children = []; }
  append(...children: Element[]) { this.children.push(...children); }
  replaceChildren(...children: Element[]) { this.ownText = ''; this.children = children; }
  addEventListener(name: string, handler: (event: any) => unknown) { this.handlers.set(name, [...this.handlers.get(name) || [], handler]); }
  focus() { this.focused = true; }
  async fire(name: string, key?: string) {
    if (this.disabled) return;
    for (const handler of this.handlers.get(name) || []) await handler({ preventDefault() {}, target: this, currentTarget: this, key });
  }
}
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve };
}
const hash = 'a'.repeat(64), nextHash = 'b'.repeat(64), fileHash = 'c'.repeat(64), nextFileHash = 'd'.repeat(64);
const sessionId = '11111111-1111-4111-8111-111111111111';
const jobId = '22222222-2222-4222-8222-222222222222';
const auth = (identity = 'e'.repeat(64)) => ({ paired: true, identityDigest: identity, csrf: 'PRIVATE_CSRF', chatId: 'admin-chat', expiresAt: Date.now() + 60_000 });
const draft = () => ({ id: sessionId, pack_id: 'isolated-team', pack_hash: hash, stage: 'trial' });
const caps = { edit: true, doctor: true, ready: false, evaluate: true, publish: true };
const plan = () => ({ available: true, packHash: hash, providerId: 'synthetic-free-model', caseCount: 5, maxOutputTokens: 600, estimatedMaxCostUsd: .1 });
const report = () => ({ reportSha256: 'f'.repeat(64), providerId: 'synthetic-free-model', total: 5, passed: 5, failures: 0, errors: 0, costUsd: .02 });
const review = () => ({ label: 'F-0001', packId: 'isolated-team', packHash: hash, environmentContract: {}, initialFiles: ['crew.yaml'], changes: [], evaluation: report() });
async function browser(fetchImpl: typeof fetch, storage = new Storage(), session = auth()) {
  const elements = new Map<string, Element>();
  const get = (id: string) => { if (!elements.has(id)) { const node = new Element(); node.id = id; elements.set(id, node); } return elements.get(id)!; };
  const source = (await readFile(new URL('studio.js', publicRoot), 'utf8')).replace(/^void loadSession\(\);\n?/m, '');
  const context = createContext({ document: { getElementById: get, createElement: (tag: string) => new Element(tag.toUpperCase()) },
    fetch: fetchImpl, crypto: { randomUUID }, sessionStorage: storage, setTimeout: () => 0, clearTimeout() {}, console });
  const api = runInContext(`${source}\n({state,applySession,clearPrivate,expire,loadLists,selectDraft,openFile,saveFile,doctor,ready,prepareEvaluation,prepareCancellation,refreshJob,acceptConfirmation,preparePublish,prepareActivation,loadChannels,loadReview,recover,refreshDraft,navigate,finishNavigation,loadSession,renderButtons,renderSessions})`, context);
  api.applySession(session);
  api.state.draft = draft(); api.state.capabilities = { ...caps }; api.state.plan = plan();
  api.renderButtons(); get('eval-budget').value = '0.20';
  return { api, get, storage };
}
function defaultRead(url: string, content = 'complete content') {
  if (url === `/api/forge/sessions/${sessionId}`) return json({ session: draft(), capabilities: caps });
  if (url.endsWith('/assets') && !url.includes('?')) return json({ assets: [{ relativePath: 'roles/writer/wiki/guide.md', sha256: fileHash, size: content.length }], packHash: hash });
  if (url.includes('/assets?')) return json({ relativePath: 'roles/writer/wiki/guide.md', content, sha256: fileHash, packHash: hash });
  if (url.endsWith('/evaluations/plan')) return json(plan());
  if (url === '/api/forge/versions') return json({ versions: [] });
  if (url === '/api/forge/sessions') return json({ sessions: [draft()] });
  throw new Error(`Unexpected request ${url}`);
}

test('studio reads full text and saves exact content with file and pack CAS, without storing private text', async () => {
  let content = '完整正文\n'.repeat(2500), sha = fileHash, packHash = hash;
  const writes: any[] = [];
  const f = await browser((async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') { const body = JSON.parse(String(init.body)); writes.push(body); content = body.content; sha = nextFileHash; packHash = nextHash; return json({ receipt: {} }); }
    if (url.includes('/assets?')) return json({ relativePath: 'roles/writer/wiki/guide.md', content, sha256: sha, packHash });
    if (url.endsWith('/assets')) return json({ assets: [], packHash });
    if (url.endsWith('/evaluations/plan')) return json({ ...plan(), packHash });
    if (url === `/api/forge/sessions/${sessionId}`) return json({ session: { ...draft(), pack_hash: packHash }, capabilities: caps });
    return defaultRead(url);
  }) as typeof fetch);
  await f.api.openFile('roles/writer/wiki/guide.md');
  assert.equal(f.get('file-editor').value.length, content.length); assert.ok(content.length > 4000);
  f.get('file-editor').value += '\nPRIVATE_LOCAL_TEXT'; await f.get('file-editor').fire('input');
  assert.equal(await f.api.saveFile(), true);
  assert.equal(writes.length, 1); assert.equal(writes[0].beforeSha256, fileHash); assert.equal(writes[0].expectedPackHash, hash);
  assert.equal(writes[0].content, content); assert.match(content, /PRIVATE_LOCAL_TEXT$/);
  assert.equal(f.api.state.file.sha256, nextFileHash); assert.equal(f.api.state.dirty, false);
  assert.doesNotMatch(JSON.stringify([...f.storage.rows.values()]), /PRIVATE_LOCAL_TEXT|PRIVATE_CSRF|完整正文/);
});

test('a populated unfrozen scaffold keeps its actual hash and replaces save guidance after doctor passes', async () => {
  let content = '完整草稿内容', packHash = hash, sha = fileHash;
  const writes: string[] = [];
  const f = await browser((async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      writes.push(url); content = JSON.parse(String(init.body)).content; packHash = nextHash; sha = nextFileHash;
      return json({ receipt: {}, packHash });
    }
    if (init?.method === 'POST') { writes.push(url); return json({ ok: true, issues: [], packHash }); }
    if (url === `/api/forge/sessions/${sessionId}`) return json({ session: { ...draft(), stage: 'scaffold', pack_hash: null }, packHash,
      capabilities: { edit: true, doctor: true, ready: true, evaluate: false, publish: false } });
    if (url.endsWith('/assets')) return json({ assets: [{ relativePath: 'roles/writer/wiki/guide.md', sha256: sha, size: content.length }], packHash });
    if (url.includes('/assets?')) return json({ relativePath: 'roles/writer/wiki/guide.md', content, sha256: sha, packHash });
    if (url.endsWith('/evaluations/plan')) return json({ available: false, reason: 'FORGE_STAGE_CONFLICT', packHash });
    return defaultRead(url);
  }) as typeof fetch);
  await f.api.selectDraft(sessionId); await f.api.openFile('roles/writer/wiki/guide.md');
  assert.match(f.get('draft-meta').textContent, new RegExp(hash)); assert.doesNotMatch(f.get('draft-meta').textContent, /尚未生成/);
  assert.match(f.get('eval-help').textContent, /先保存.*doctor.*进入评测准备/); assert.doesNotMatch(f.get('eval-help').textContent, /FORGE_STAGE_CONFLICT/);
  const editor = f.get('file-editor'); editor.value += '\n修订'; await editor.fire('input');
  assert.equal(await f.api.saveFile(), true); assert.equal(f.get('file-editor'), editor); assert.equal(editor.value, content);
  assert.match(f.get('draft-meta').textContent, new RegExp(nextHash)); assert.doesNotMatch(f.get('draft-meta').textContent, /尚未生成/);
  assert.match(f.get('result').textContent, /需要重新检查/);
  await f.api.doctor(); assert.match(f.get('result').textContent, /doctor 检查通过/);
  assert.doesNotMatch(f.get('result').textContent, /需要重新检查/); assert.equal(writes.length, 2);
  assert.ok(writes.every(url => /\/assets\?|\/doctor$/.test(url)));
});

test('studio CAS conflict preserves local input and adopts a new baseline only after explicit choice', async () => {
  let reads = 0, writes = 0;
  const f = await browser((async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') { writes++; return json({ error: 'FORGE_PACK_CHANGED' }, 409); }
    if (url.includes('/assets?')) { reads++; return json({ relativePath: 'roles/writer/wiki/guide.md', content: reads === 1 ? 'baseline' : 'concurrent server text', sha256: reads === 1 ? fileHash : nextFileHash, packHash: reads === 1 ? hash : nextHash }); }
    return defaultRead(url);
  }) as typeof fetch);
  await f.api.openFile('roles/writer/wiki/guide.md'); f.get('file-editor').value = 'my private revision'; await f.get('file-editor').fire('input');
  assert.equal(await f.api.saveFile(), false); assert.equal(writes, 1);
  assert.equal(f.get('file-editor').value, 'my private revision'); assert.equal(f.api.state.file.sha256, fileHash);
  assert.equal(f.get('conflict').hidden, false); assert.equal(f.get('conflict-content').textContent, 'concurrent server text');
  assert.match(f.get('result').textContent, /其他页面更新.*本地内容已保留.*FORGE_PACK_CHANGED/);
  assert.equal(f.get('save-button').disabled, true);
  await f.get('conflict-rebase').fire('click');
  assert.equal(writes, 1); assert.equal(f.get('file-editor').value, 'my private revision');
  assert.equal(f.api.state.file.sha256, nextFileHash); assert.equal(f.api.state.draft.pack_hash, nextHash); assert.equal(f.api.state.dirty, true);
});

test('studio dirty navigation offers stay, save or discard without silently replacing an editor', async () => {
  const f = await browser((async (url: string) => defaultRead(url)) as typeof fetch);
  await f.api.openFile('roles/writer/wiki/guide.md'); f.get('file-editor').value = 'unsaved'; await f.get('file-editor').fire('input');
  let selected = 0; f.api.navigate(() => { selected++; });
  assert.equal(selected, 0); assert.equal(f.get('leave-choice').hidden, false);
  await f.get('leave-stay').fire('click'); assert.equal(selected, 0); assert.equal(f.get('file-editor').value, 'unsaved');
  f.api.navigate(() => { selected++; }); await f.get('leave-discard').fire('click'); assert.equal(selected, 1);
});

test('late full-file responses cannot overwrite a newer file request or repopulate an expired session', async () => {
  const first = deferred<Response>(), second = deferred<Response>(); let reads = 0;
  const f = await browser((async () => ++reads === 1 ? first.promise : second.promise) as typeof fetch);
  const old = f.api.openFile('old.md'); const newer = f.api.openFile('new.md');
  second.resolve(json({ relativePath: 'new.md', content: 'new content', sha256: fileHash, packHash: hash })); await newer;
  first.resolve(json({ relativePath: 'old.md', content: 'OLD_PRIVATE_CONTENT', sha256: fileHash, packHash: hash })); await old;
  assert.equal(f.get('file-editor').value, 'new content');
  const late = deferred<Response>(); const g = await browser((async () => late.promise) as typeof fetch);
  const request = g.api.openFile('old.md'); g.api.expire();
  late.resolve(json({ relativePath: 'old.md', content: 'PRIVATE_AFTER_EXPIRY', sha256: fileHash, packHash: hash })); await request;
  assert.equal(g.get('private-workspace').hidden, true); assert.equal(g.get('file-editor').value, '');
  assert.doesNotMatch(g.get('file-title').textContent + g.get('draft-meta').textContent, /old.md|isolated-team/);
  assert.equal(g.api.state.file, null);
});

test('eval confirmation freezes budget, Escape and double accept send nothing extra, unknown nonce recovers by GET only', async () => {
  const posts: any[] = []; let recoveryReads = 0;
  const storage = new Storage();
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') { posts.push(JSON.parse(String(init.body))); return json({ uncertain: true, error: 'UNKNOWN' }, 503); }
    if (url.startsWith('/api/forge/requests/')) { recoveryReads++; return json({ state: 'complete', result: { ok: true, job: { id: 'job-1', status: 'succeeded', packHash: hash, maxCostUsd: .2, report: report() } } }); }
    return defaultRead(url);
  }) as typeof fetch;
  const f = await browser(fetchImpl, storage);
  f.api.prepareEvaluation({ preventDefault() {} }); assert.equal(f.get('confirmation').hidden, false);
  await f.get('confirmation').fire('keydown', 'Escape'); await f.api.acceptConfirmation(); assert.equal(posts.length, 0);
  f.api.prepareEvaluation({ preventDefault() {} }); f.get('eval-budget').value = '9.00';
  await Promise.all([f.api.acceptConfirmation(), f.api.acceptConfirmation()]);
  assert.equal(posts.length, 1); assert.equal(posts[0].maxCostUsd, .2); assert.equal(posts[0].expectedPackHash, hash);
  assert.match(f.get('recovery-text').textContent, new RegExp(posts[0].requestId));
  assert.doesNotMatch(JSON.stringify([...storage.rows.values()]), /PRIVATE_CSRF|content|token|9\.00/);
  const g = await browser(fetchImpl, storage, f.api.state.auth); assert.equal(g.api.state.pending.requestId, posts[0].requestId);
  g.api.state.draft = null; g.api.state.capabilities = {};
  await g.api.recover(); assert.equal(posts.length, 1); assert.equal(recoveryReads, 1); assert.equal(g.api.state.pending, null);
  assert.equal(g.api.state.job.id, 'job-1'); assert.match(g.get('evaluation-result').textContent, /通过 5\/5/);
});

test('a real evaluation submission replaces an earlier Escape cancellation before and after dispatch', async () => {
  const dispatched = deferred<Response>(); let posts = 0;
  const f = await browser((async () => { posts++; return dispatched.promise; }) as typeof fetch);
  f.api.prepareEvaluation({ preventDefault() {} }); await f.get('confirmation').fire('keydown', 'Escape');
  assert.match(f.get('result').textContent, /已取消，操作尚未发送/);
  f.api.prepareEvaluation({ preventDefault() {} }); const accepted = f.api.acceptConfirmation();
  assert.equal(posts, 1); assert.match(f.get('result').textContent, /正在提交启动评测/);
  assert.doesNotMatch(f.get('result').textContent, /已取消|尚未发送/);
  dispatched.resolve(json({ job: { id: jobId, status: 'running', packHash: hash, maxCostUsd: .2 } })); await accepted;
  assert.equal(f.api.state.job.status, 'running'); assert.match(f.get('result').textContent, /评测任务已登记：评测中/);
  assert.doesNotMatch(f.get('result').textContent, /已取消|尚未发送/);
});

test('an old unauthorized file response cannot expire a newer paired identity', async () => {
  const pending = deferred<Response>(); const f = await browser((async () => pending.promise) as typeof fetch);
  const read = f.api.openFile('private.md'); const fresh = auth('8'.repeat(64)); f.api.applySession(fresh);
  pending.resolve(json({ error: 'PAIRING_REQUIRED' }, 401)); await read;
  assert.equal(f.api.state.auth.identityDigest, fresh.identityDigest); assert.equal(f.get('private-workspace').hidden, false);
  assert.equal(f.get('file-editor').value, '');
});

test('studio shows unavailable capabilities honestly and doctor does not implicitly start evaluation', async () => {
  const writes: string[] = [];
  const f = await browser((async (url: string, init?: RequestInit) => {
    if (init?.method) { writes.push(url); return json({ ok: true, issues: [], packHash: hash }); }
    if (url === `/api/forge/sessions/${sessionId}`) return json({ session: { ...draft(), stage: 'scaffold' }, capabilities: { edit: true, doctor: true, ready: true, evaluate: false, publish: false } });
    if (url.endsWith('/evaluations/plan')) return json({ available: false, reason: 'PRICE_UNAVAILABLE', packHash: hash });
    return defaultRead(url);
  }) as typeof fetch);
  await f.api.doctor(); assert.equal(writes.length, 1); assert.match(writes[0]!, /\/doctor$/);
  assert.equal(f.get('ready-button').hidden, false); assert.equal(f.get('eval-button').disabled, true);
  assert.match(f.get('eval-help').textContent, /PRICE_UNAVAILABLE/); assert.equal(f.get('review-button').disabled, true);
  assert.equal(f.get('publish-button').hidden, true);
});

test('ready freezes editing and loads the actual plan without trying scaffold-only asset APIs', async () => {
  let assetReads = 0;
  const f = await browser((async (url: string, init?: RequestInit) => {
    if (init?.method) return json({ session: draft() });
    if (url === `/api/forge/sessions/${sessionId}`) return json({ session: draft(), capabilities: { edit: false, doctor: false, ready: false, evaluate: true, publish: false } });
    if (url.endsWith('/assets')) { assetReads++; return json({ error: 'FORGE_STAGE_CONFLICT' }, 409); }
    return defaultRead(url);
  }) as typeof fetch);
  f.api.state.draft.stage = 'scaffold'; f.api.state.capabilities.ready = true;
  f.api.state.sessions = [{ ...draft(), stage: 'scaffold' }]; f.api.renderSessions();
  const option = f.get('draft-picker').children.find(child => child.value === sessionId)!;
  assert.match(option.textContent, /草稿编辑/);
  const editor = f.get('file-editor'); editor.value = '保留已读取正文'; f.get('eval-budget').focus();
  await f.api.ready(); assert.equal(assetReads, 0); assert.equal(f.get('eval-button').disabled, false);
  assert.equal(f.get('draft-picker').children.find(child => child.value === sessionId), option);
  assert.match(option.textContent, /待评测/); assert.doesNotMatch(option.textContent, /草稿编辑/);
  assert.equal(f.get('file-editor'), editor); assert.equal(editor.value, '保留已读取正文'); assert.equal(f.get('eval-budget').focused, true);
  assert.equal(f.get('file-editor').disabled, true); assert.match(f.get('file-tree').textContent, /冻结/);
});

test('a reload restores the active evaluation and shows retained incomplete fees without offering a second run', async () => {
  let writes = 0;
  const f = await browser((async (url: string, init?: RequestInit) => {
    if (init?.method) { writes++; throw new Error('No paid dispatch expected'); }
    if (url === `/api/forge/sessions/${sessionId}`) return json({ session: draft(), capabilities: { ...caps, edit: false, evaluate: false, rework: false },
      activeEvaluation: { id: 'running-job', status: 'running', packHash: hash, maxCostUsd: .2, knownCostUsd: .012, costUsd: null, unknownAttempts: 1 } });
    return defaultRead(url);
  }) as typeof fetch);
  await f.api.selectDraft(sessionId); assert.equal(f.api.state.job.id, 'running-job');
  assert.equal(f.get('eval-button').disabled, true); assert.match(f.get('evaluation-result').textContent, /已观测部分：Token 估算 USD 0.012.*1 次请求费用未确认/);
  f.api.prepareEvaluation({ preventDefault() {} }); await f.api.acceptConfirmation(); assert.equal(writes, 0);
});

function failedDiagnostic() {
  return { failure: 'EVAL_NOT_ALL_PASS', modelRequests: { dispatched: 8, limit: 8, sequentialAudit: true },
    cases: Array.from({ length: 5 }, (_, index) => ({ number: index + 1, category: 'normal', nodeId: `node-${index + 1}`,
      success: false, score: 0, assertions: [{ type: 'contains', matched: false }, { type: 'regex', matched: false }],
      output: { characters: 0, lines: 0, markdownH2: false, raw: 'PRIVATE_RAW_MODEL_RESPONSE' },
      prompt: 'PRIVATE_ORIGINAL_QUESTION' })), apiConfig: 'PRIVATE_PROVIDER_API_CONFIGURATION' };
}
function latestFailed() {
  return { id: jobId, status: 'failed', packHash: hash, maxCostUsd: .2, maxOutputTokens: 512,
    matchesCurrentPackHash: true, knownCostUsd: .024, costUsd: .024, unknownAttempts: 0,
    error: 'FORGE_EVAL_FAILED', diagnostic: failedDiagnostic() };
}

test('reloading a failed job restores safe case diagnostics and costs without exposing raw content or retrying', async () => {
  let writes = 0;
  const f = await browser((async (url: string, init?: RequestInit) => {
    if (init?.method) { writes++; throw new Error('No automatic retry'); }
    if (url === `/api/forge/sessions/${sessionId}`) return json({ session: draft(), latestEvaluation: latestFailed(),
      capabilities: { edit: false, doctor: false, ready: false, evaluate: true, publish: false, rework: true } });
    return defaultRead(url);
  }) as typeof fetch);
  await f.api.selectDraft(sessionId);
  const text = f.get('evaluation-result').textContent;
  assert.equal(f.api.state.job.id, jobId); assert.match(text, /评测失败/); assert.match(text, /EVAL_NOT_ALL_PASS/);
  assert.match(text, /当次模型输出上限：512 Token/); assert.match(text, /Token 估算 USD 0.024/);
  assert.match(text, /模型请求 8\/8/); assert.match(text, /#1.*normal.*node-1.*未通过.*contains：未匹配.*0 字符.*无二级标题/);
  assert.match(text, /#5/); assert.match(text, /可见输出为 0 字.*核对输出上限与模型返回.*人工确认/);
  assert.doesNotMatch(text, /PRIVATE_|推理截断|一定|已耗尽/); assert.equal(writes, 0);
  assert.equal(f.storage.rows.size, 0); assert.equal(f.get('review-button').disabled, true);
});

test('failed, canceled and interrupted latest jobs all survive refresh with retained and unknown cost portions', async () => {
  for (const status of ['failed', 'canceled', 'interrupted']) {
    let writes = 0;
    const f = await browser((async (url: string, init?: RequestInit) => {
      if (init?.method) { writes++; throw new Error('No automatic retry'); }
      if (url === `/api/forge/sessions/${sessionId}`) return json({ session: draft(), latestEvaluation: { ...latestFailed(), status, diagnostic: undefined,
        knownCostUsd: .01, costUsd: null, unknownAttempts: 1 }, capabilities: { ...caps, publish: false } });
      return defaultRead(url);
    }) as typeof fetch);
    await f.api.selectDraft(sessionId); await f.api.refreshDraft();
    assert.equal(f.api.state.job.status, status); assert.match(f.get('evaluation-result').textContent, /Token 估算 USD 0.01.*1 次请求费用未确认/);
    assert.match(f.get('evaluation-result').textContent, /总 Token 估算费用未知/); assert.equal(writes, 0);
    if (status === 'failed') assert.match(f.get('evaluation-result').textContent, /尚无可验证的逐题摘要/);
  }
});

test('the active job takes priority over an older failed latest-job snapshot', async () => {
  const f = await browser((async (url: string) => {
    if (url === `/api/forge/sessions/${sessionId}`) return json({ session: draft(), capabilities: { ...caps, evaluate: false, publish: false },
      latestEvaluation: latestFailed(), activeEvaluation: { id: 'current-active-job', status: 'running', packHash: hash, maxCostUsd: .2, maxOutputTokens: 2048 } });
    return defaultRead(url);
  }) as typeof fetch);
  await f.api.selectDraft(sessionId); assert.equal(f.api.state.job.id, 'current-active-job');
  assert.match(f.get('evaluation-result').textContent, /2048 Token/); assert.doesNotMatch(f.get('evaluation-result').textContent, /逐题评测摘要/);
});

test('server-declared mismatched evidence remains visible but cannot arm or confirm publishing even when hashes look equal', async () => {
  let writes = 0;
  const f = await browser((async (url: string, init?: RequestInit) => {
    if (init?.method) { writes++; throw new Error('Mismatched evidence cannot publish'); }
    if (url === `/api/forge/sessions/${sessionId}`) return json({ session: { ...draft(), stage: 'review' }, capabilities: { ...caps, publish: true },
      latestEvaluation: { ...latestFailed(), status: 'succeeded', diagnostic: undefined, matchesCurrentPackHash: false, report: report() } });
    return defaultRead(url);
  }) as typeof fetch);
  await f.api.selectDraft(sessionId); assert.match(f.get('evaluation-result').textContent, /仅供参考，不能用于当前发布/);
  assert.equal(f.get('review-button').disabled, true); await f.api.loadReview(); assert.equal(writes, 0);
  f.api.state.job.matchesCurrentPackHash = true; f.api.state.intent = { review: review(), token: 'PRIVATE_TOKEN', approvalId: 'approval', expiresAt: Date.now() + 10_000 };
  f.api.preparePublish(); assert.equal(f.get('confirmation').hidden, false);
  f.api.state.job.matchesCurrentPackHash = false; f.api.renderButtons(); await f.api.acceptConfirmation();
  assert.equal(writes, 0); assert.equal(f.get('confirmation').hidden, true); assert.equal(f.get('publish-button').disabled, true);
});

test('a late latest-evaluation response cannot restore private diagnostics after identity expiry', async () => {
  const response = deferred<Response>(); const f = await browser((async () => response.promise) as typeof fetch);
  const selected = f.api.selectDraft(sessionId); f.api.expire();
  response.resolve(json({ session: draft(), latestEvaluation: latestFailed(), capabilities: caps })); await selected;
  assert.equal(f.api.state.job, null); assert.equal(f.get('evaluation-result').textContent, ''); assert.equal(f.get('private-workspace').hidden, true);
});

test('a live evaluation failure replaces the running status with its safe summary without a paid retry', async () => {
  let writes = 0;
  const f = await browser((async (url: string, init?: RequestInit) => {
    if (init?.method) { writes++; throw new Error('No automatic retry'); }
    if (url.endsWith(`/evaluations/${jobId}`)) return json({ job: latestFailed() });
    if (url === `/api/forge/sessions/${sessionId}`) return json({ session: draft(), latestEvaluation: latestFailed(), capabilities: { ...caps, publish: false } });
    return defaultRead(url);
  }) as typeof fetch);
  f.api.state.job = { id: jobId, status: 'running', packHash: hash }; f.get('result').textContent = '评测任务已登记：评测中';
  await f.api.refreshJob(); assert.match(f.get('result').textContent, /评测任务状态：评测失败/);
  assert.match(f.get('evaluation-result').textContent, /EVAL_NOT_ALL_PASS/); assert.equal(writes, 0);
});

test('a pending 202 mutation retains its request id instead of declaring completion', async () => {
  const f = await browser((async () => json({ state: 'pending', requestId: 'original-request' }, 202)) as typeof fetch);
  f.api.prepareEvaluation({ preventDefault() {} }); await f.api.acceptConfirmation();
  assert.ok(f.api.state.pending); assert.equal(f.get('recovery').hidden, false); assert.equal(f.api.state.job, null);
  assert.match(f.get('result').textContent, /结果尚未确认/);
});

test('rework explicitly unfreezes the draft without calling a model and marks the prior report historical', async () => {
  const writes: string[] = [];
  const f = await browser((async (url: string, init?: RequestInit) => {
    if (init?.method) { writes.push(url); return json({ session: { ...draft(), stage: 'scaffold' } }); }
    if (url === `/api/forge/sessions/${sessionId}`) return json({ session: { ...draft(), stage: 'scaffold' }, capabilities: { edit: true, doctor: true, ready: false, evaluate: false, publish: false, rework: false } });
    return defaultRead(url);
  }) as typeof fetch);
  f.api.state.capabilities.rework = true; f.api.state.job = { id: 'old-job', status: 'failed', packHash: hash, maxCostUsd: .2, report: report() }; f.api.renderButtons();
  f.get('rework-reason').value = '补齐异常用例'; await f.get('rework-form').fire('submit'); await f.api.acceptConfirmation();
  assert.equal(writes.length, 1); assert.match(writes[0]!, /\/rework$/); assert.equal(f.api.state.capabilities.edit, true);
  assert.match(f.get('evaluation-result').textContent, /仅供参考/); assert.equal(f.get('eval-button').disabled, true);
});

test('publishing requires full review, a live exact-hash confirmation and server-provided approval identity', async () => {
  const writes: Array<{ url: string; body: any }> = [];
  const f = await browser((async (url: string, init?: RequestInit) => {
    if (url.endsWith('/review')) return json({ review: review() });
    if (init?.method) {
      writes.push({ url, body: JSON.parse(String(init.body)) });
      if (url.endsWith('/publish-intent')) return json({ review: review(), token: 'PRIVATE_PUBLISH_TOKEN', approvalId: 'SERVER_APPROVAL', expiresAt: new Date(Date.now() + 30_000).toISOString() });
      return json({ session: { ...draft(), stage: 'published' }, release: { archiveSha256: nextHash, evalPassed: true } });
    }
    return defaultRead(url);
  }) as typeof fetch);
  await f.api.loadReview(); assert.equal(writes.length, 1); assert.match(f.get('release-review').textContent, /初始文件/);
  f.api.preparePublish(); assert.match(f.get('confirmation-impact').textContent, /不会自动更改业务群/);
  f.api.state.draft.pack_hash = nextHash; await f.api.acceptConfirmation(); assert.equal(writes.length, 1);
  f.api.state.draft.pack_hash = hash; f.api.preparePublish(); await f.api.acceptConfirmation();
  assert.equal(writes.length, 2); const body = writes[1]!.body;
  assert.equal(body.approvalId, 'SERVER_APPROVAL'); assert.equal(body.token, 'PRIVATE_PUBLISH_TOKEN');
  assert.equal(body.expectedPackHash, hash); assert.equal(body.reportSha256, report().reportSha256);
  assert.match(f.get('release-receipt').textContent, /archiveSha256/);
  assert.doesNotMatch(JSON.stringify([...f.storage.rows.values()]), /PRIVATE_PUBLISH_TOKEN|SERVER_APPROVAL/);
});

test('completed failed receipts are not presented as publication success', async () => {
  const f = await browser((async () => json({ state: 'complete', result: { ok: false, error: 'FORGE_REPORT_EXPIRED' } })) as typeof fetch);
  f.api.state.pending = { requestId: randomUUID(), kind: 'publish', sessionId };
  await f.api.recover(); assert.match(f.get('result').textContent, /未成功.*FORGE_REPORT_EXPIRED/);
  assert.equal(f.get('release-receipt').textContent, ''); assert.equal(f.api.state.pending, null);
});

test('activation is a separate exact-target CAS confirmation and does not claim old projects migrated', async () => {
  const writes: any[] = [];
  const channel = { chatId: 'allowed-chat', name: '已准入业务群', defaultPackId: 'old-team', configHash: '9'.repeat(64), defaultBudgetCents: 200, stepBudgetCents: 40 };
  const f = await browser((async (url: string, init?: RequestInit) => {
    if (init?.method) { writes.push(JSON.parse(String(init.body))); return json({ snapshot: { ...channel, defaultPackId: 'isolated-team' } }); }
    if (url === '/api/forge/channels') return json({ channels: [channel] });
    return defaultRead(url);
  }) as typeof fetch);
  assert.equal(f.get('activation').hidden, true);
  f.api.state.capabilities.activate = true; f.api.state.draft.stage = 'published'; await f.api.loadChannels();
  f.get('activation-budget').value = '3.00'; f.get('activation-step').value = '0.50';
  f.api.prepareActivation({ preventDefault() {} });
  assert.match(f.get('confirmation-values').textContent, /已准入业务群.*old-team.*isolated-team/);
  f.get('activation-budget').value = '7.00'; await f.api.acceptConfirmation();
  assert.equal(writes.length, 1); assert.equal(writes[0].chatId, channel.chatId); assert.equal(writes[0].expectedConfigHash, channel.configHash);
  assert.equal(writes[0].defaultBudgetCents, 300); assert.equal(writes[0].stepBudgetCents, 50);
  assert.match(f.get('activation-result').textContent, /已有项目保持原锁定版本/);
});

test('activation uses friendly labels consistently while preserving raw chat ids, CSRF and CAS fields', async () => {
  const channels = [
    { chatId: `oc_${'a'.repeat(32)}`, label: '投影显示名', name: '原群名' },
    { chatId: `oc_${'b'.repeat(32)}`, name: 'AI 团队测试' },
    { chatId: `oc_${'c'.repeat(32)}`, name: `oc_${'c'.repeat(32)}` },
    { chatId: `oc_${'d'.repeat(32)}`, name: '' },
  ].map((channel, index) => ({ ...channel, defaultPackId: 'old-team', configHash: String(index + 1).repeat(64), defaultBudgetCents: 200, stepBudgetCents: 40 }));
  const labels = ['投影显示名', 'AI 团队测试', '业务群 3', '业务群 4'];
  const writes: Array<{ body: any; csrf: string | null }> = [];
  const f = await browser((async (url: string, init?: RequestInit) => {
    if (init?.method) {
      const body = JSON.parse(String(init.body)); writes.push({ body, csrf: new Headers(init.headers).get('x-csrf-token') });
      return json({ snapshot: { chatId: body.chatId, name: '', defaultPackId: 'isolated-team' } });
    }
    if (url === '/api/forge/channels') return json({ channels });
    return defaultRead(url);
  }) as typeof fetch);
  f.api.state.capabilities.activate = true; f.api.state.draft.stage = 'published'; await f.api.loadChannels();
  assert.deepEqual(f.get('activation-channel').children.map(option => option.textContent), labels);
  assert.deepEqual(f.get('activation-channel').children.map(option => option.value), channels.map(channel => channel.chatId));
  for (let index = 0; index < channels.length; index++) {
    f.get('activation-channel').value = channels[index]!.chatId; await f.get('activation-channel').fire('change');
    f.api.prepareActivation({ preventDefault() {} }); assert.ok(f.get('confirmation-values').textContent.includes(labels[index]!));
    assert.doesNotMatch(f.get('confirmation-values').textContent, /oc_[a-f0-9]{32}/);
    await f.api.acceptConfirmation(); assert.ok(f.get('activation-result').textContent.startsWith(labels[index]!));
    assert.equal(writes[index]!.body.chatId, channels[index]!.chatId); assert.equal(writes[index]!.body.expectedConfigHash, channels[index]!.configHash);
    assert.equal(writes[index]!.csrf, 'PRIVATE_CSRF');
  }
});

test('studio same-session refreshes preserve editor focus and discard older metadata responses', async () => {
  const old = deferred<Response>(); let sessionReads = 0;
  const f = await browser((async (url: string) => {
    if (url === `/api/forge/sessions/${sessionId}`) return ++sessionReads === 1 ? old.promise : json({ session: { ...draft(), pack_hash: nextHash }, capabilities: caps });
    if (url.endsWith('/assets')) return json({ assets: [], packHash: nextHash });
    if (url.endsWith('/evaluations/plan')) return json({ ...plan(), packHash: nextHash });
    return defaultRead(url);
  }) as typeof fetch);
  await f.api.openFile('roles/writer/wiki/guide.md'); f.get('file-editor').value = 'local in-progress text'; await f.get('file-editor').fire('input'); f.get('file-editor').focus();
  const first = f.api.refreshDraft(); await f.api.refreshDraft();
  old.resolve(json({ session: draft(), capabilities: caps })); await first;
  assert.equal(f.api.state.draft.pack_hash, nextHash); assert.equal(f.get('file-editor').value, 'local in-progress text');
  assert.equal(f.get('file-editor').focused, true); assert.equal(f.api.state.dirty, true);
});

test('stopping a queued or running evaluation requires confirmation and never repeats while canceling', async () => {
  for (const status of ['queued', 'running']) {
    const posts: Array<{ url: string; body: any }> = [];
    const resultStatus = status === 'queued' ? 'canceled' : 'canceling';
    const f = await browser((async (url: string, init?: RequestInit) => {
      posts.push({ url, body: JSON.parse(String(init?.body)) });
      return json({ job: { id: jobId, status: resultStatus, packHash: hash, maxCostUsd: .2, knownCostUsd: .01, costUsd: null, unknownAttempts: 1 } });
    }) as typeof fetch);
    f.api.state.job = { id: jobId, status, packHash: hash, maxCostUsd: .2, knownCostUsd: .01 }; f.api.renderButtons();
    assert.equal(f.get('job-cancel').hidden, false); assert.equal(f.get('job-cancel').disabled, false);
    f.api.prepareCancellation(); assert.match(f.get('confirmation-impact').textContent, /已发生费用仍保留/);
    await f.get('confirmation').fire('keydown', 'Escape'); await f.api.acceptConfirmation(); assert.equal(posts.length, 0);
    f.api.prepareCancellation(); await Promise.all([f.api.acceptConfirmation(), f.api.acceptConfirmation()]);
    assert.equal(posts.length, 1); assert.equal(posts[0]!.url, `/api/forge/sessions/${sessionId}/evaluations/${jobId}/cancel`);
    assert.deepEqual(Object.keys(posts[0]!.body), ['requestId']); assert.equal(f.api.state.job.status, resultStatus);
    assert.ok(f.get('job-cancel').disabled); f.api.prepareCancellation(); await f.api.acceptConfirmation(); assert.equal(posts.length, 1);
    assert.match(f.get('evaluation-result').textContent, /Token 估算 USD 0.01.*1 次请求费用未确认/);
    assert.doesNotMatch(JSON.stringify([...f.storage.rows.values()]), /PRIVATE_CSRF|content/);
  }
});

test('a finalizing job may complete after stop and is never presented as canceled', async () => {
  let posts = 0;
  const f = await browser((async (url: string, init?: RequestInit) => {
    if (init?.method) { posts++; return json({ job: { id: jobId, status: 'running', packHash: hash, maxCostUsd: .2 } }); }
    if (url.endsWith(`/evaluations/${jobId}`)) return json({ job: { id: jobId, status: 'succeeded', packHash: hash, maxCostUsd: .2, knownCostUsd: .02, costUsd: .02, report: report() } });
    return defaultRead(url);
  }) as typeof fetch);
  f.api.state.job = { id: jobId, status: 'running', packHash: hash, maxCostUsd: .2 }; f.api.renderButtons();
  f.api.prepareCancellation(); await f.api.acceptConfirmation(); assert.equal(posts, 1);
  assert.equal(f.api.state.job.status, 'running'); assert.match(f.get('result').textContent, /尚未确认停止/); assert.equal(f.get('job-cancel').disabled, true);
  await f.api.refreshJob(); assert.equal(f.api.state.job.status, 'succeeded'); assert.equal(f.get('job-cancel').hidden, true);
  assert.match(f.get('result').textContent, /未将其标记为取消/);
  assert.match(f.get('evaluation-result').textContent, /评测完成/); assert.doesNotMatch(f.get('evaluation-result').textContent, /已取消/);
});

test('stale stop confirmations and late cancellation responses cannot target or replace another job', async () => {
  const reply = deferred<Response>(); let posts = 0;
  const f = await browser((async () => { posts++; return reply.promise; }) as typeof fetch);
  f.api.state.job = { id: jobId, status: 'running', packHash: hash }; f.api.renderButtons(); f.api.prepareCancellation();
  f.api.state.job = { id: 'another-job', status: 'running', packHash: hash };
  await f.api.acceptConfirmation(); assert.equal(posts, 0);
  f.api.state.job = { id: jobId, status: 'running', packHash: hash }; f.api.prepareCancellation();
  const cancel = f.api.acceptConfirmation();
  f.api.state.job = { id: 'another-job', status: 'running', packHash: nextHash };
  reply.resolve(json({ job: { id: jobId, status: 'canceled', packHash: hash } })); await cancel;
  assert.equal(posts, 1); assert.equal(f.api.state.job.id, 'another-job'); assert.equal(f.api.state.job.status, 'running');
});

test('an old status poll cannot revert a later confirmed stop', async () => {
  const stale = deferred<Response>();
  const f = await browser((async (_url: string, init?: RequestInit) => init?.method
    ? json({ job: { id: jobId, status: 'canceled', packHash: hash } }) : stale.promise) as typeof fetch);
  f.api.state.job = { id: jobId, status: 'running', packHash: hash }; f.api.renderButtons();
  const oldPoll = f.api.refreshJob(); f.api.prepareCancellation(); await f.api.acceptConfirmation();
  stale.resolve(json({ job: { id: jobId, status: 'running', packHash: hash } })); await oldPoll;
  assert.equal(f.api.state.job.status, 'canceled');
});

test('an unknown stop survives reload and queries only its receipt and exact job without any new evaluation', async () => {
  let posts = 0; const reads: string[] = []; const storage = new Storage();
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    if (init?.method) { posts++; return json({ uncertain: true }, 503); }
    reads.push(url);
    if (url.startsWith('/api/forge/requests/')) return json({ error: 'FORGE_WEB_REQUEST_NOT_FOUND' }, 404);
    if (url.endsWith(`/evaluations/${jobId}`)) return json({ job: { id: jobId, status: 'canceled', packHash: hash, knownCostUsd: .012, costUsd: null, unknownAttempts: 1 } });
    return defaultRead(url);
  }) as typeof fetch;
  const f = await browser(fetchImpl, storage); f.api.state.job = { id: jobId, status: 'running', packHash: hash }; f.api.renderButtons();
  f.api.prepareCancellation(); await f.api.acceptConfirmation(); const requestId = f.api.state.pending.requestId;
  const g = await browser(fetchImpl, storage, f.api.state.auth); g.api.state.draft = null; g.api.state.job = null;
  assert.equal(g.api.state.pending.jobId, jobId); await g.api.recover();
  assert.equal(posts, 1); assert.ok(reads.includes(`/api/forge/requests/${requestId}`));
  assert.ok(reads.includes(`/api/forge/sessions/${sessionId}/evaluations/${jobId}`));
  assert.equal(g.api.state.pending, null); assert.equal(g.api.state.job.status, 'canceled');
  assert.match(g.get('evaluation-result').textContent, /Token 估算 USD 0.012/); assert.match(g.get('result').textContent, /已停止/);
  assert.doesNotMatch(JSON.stringify([...storage.rows.values()]), /PRIVATE_CSRF|content/);
});

test('only a live published draft exposes its same-origin authenticated archive link', async () => {
  const f = await browser((async (url: string) => defaultRead(url)) as typeof fetch);
  assert.equal(f.get('archive-download').hidden, true);
  f.api.state.draft.stage = 'published'; f.api.renderButtons();
  assert.equal(f.get('archive-download').hidden, false);
  assert.equal((f.get('archive-download') as any).href, `/api/forge/sessions/${sessionId}/archive`);
  assert.equal((f.get('archive-download') as any).download, 'isolated-team.crew.zip');
  f.api.expire(); assert.equal(f.get('archive-download').hidden, true); assert.equal((f.get('archive-download') as any).href, '');
});

test('successful release stages keep their report and disable evaluation without presenting expected stage gates as errors', async () => {
  let stage = 'review', reason = 'FORGE_STAGE_CONFLICT', writes = 0;
  const f = await browser((async (url: string, init?: RequestInit) => {
    if (init?.method) { writes++; throw new Error('No automatic mutations'); }
    if (url === `/api/forge/sessions/${sessionId}`) return json({ session: { ...draft(), stage },
      capabilities: { edit: false, doctor: false, ready: false, evaluate: false, publish: stage === 'review', activate: false },
      latestEvaluation: { id: jobId, status: 'succeeded', packHash: hash, matchesCurrentPackHash: true,
        maxCostUsd: .2, report: { ...report(), total: 8, passed: 8 } } });
    if (url.endsWith('/evaluations/plan')) return json({ available: false, reason, packHash: hash });
    return defaultRead(url);
  }) as typeof fetch);
  for (stage of ['review', 'publishing', 'published']) {
    await f.api.selectDraft(sessionId);
    assert.match(f.get('evaluation-result').textContent, /通过 8\/8/); assert.equal(f.get('eval-button').disabled, true);
    assert.doesNotMatch(f.get('eval-help').textContent, /FORGE_STAGE_CONFLICT|评测尚不可运行/);
    assert.equal(f.get('review-button').disabled, stage !== 'review');
    assert.equal(f.get('archive-download').hidden, stage !== 'published');
  }
  reason = 'FORGE_HOST_ENVIRONMENT_MISMATCH'; await f.api.refreshDraft();
  assert.match(f.get('eval-help').textContent, /FORGE_HOST_ENVIRONMENT_MISMATCH/);
  assert.equal(f.get('eval-button').disabled, true); assert.equal(writes, 0);
});

test('studio ships only local scripts and separate assets without using browser text storage', async () => {
  const html = await readFile(new URL('index.html', publicRoot), 'utf8');
  assert.match(html, /src="\/studio.js"/); assert.doesNotMatch(html, /<script(?![^>]*src=)/);
  const built = await readFile(new URL('studio.js', publicRoot), 'utf8'); assert.match(built, /expectedPackHash/);
  const css = await readFile(new URL('console.css', publicRoot), 'utf8'); assert.match(css, /control-confirmation/);
});
