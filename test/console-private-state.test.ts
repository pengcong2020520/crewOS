import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { CrewDb } from '../apps/server/src/store/db.js';
import { startConsoleServer } from '../apps/server/src/web/console-server.js';
import type { BillingEntry, ProjectBilling } from '../apps/server/src/web/project-billing.js';

const publicRoot = new URL('../apps/server/src/web/public/', import.meta.url);
const { createConsolePrivateState } = await import(new URL('private-state.js', publicRoot).href);
const { createRefreshCoordinator } = await import(new URL('refresh-coordinator.js', publicRoot).href);
const { diffLines } = await import(new URL('revision-diff.js', publicRoot).href);
const revision = await import(new URL('revision-selection.js', publicRoot).href);
class MemoryStorage {
  readonly rows = new Map<string, string>();
  getItem(key: string): string | null { return this.rows.get(key) ?? null; }
  setItem(key: string, value: string): void { this.rows.set(key, value); }
  removeItem(key: string): void { this.rows.delete(key); }
}
class Element {
  children: Array<Element | string> = [];
  private ownText = '';
  readonly handlers = new Map<string, Array<(event: { preventDefault(): void; target: Element; currentTarget: Element; key?: string }) => unknown>>();
  readonly attributes = new Map<string, string>();
  readonly classList = { add: () => {}, remove: () => {} };
  readonly style: Record<string, string> = {};
  readonly tagName: string;
  constructor(tag = 'div') { this.tagName = tag.toUpperCase(); }
  value = ''; hidden = false; disabled = false; className = ''; id = '';
  isConnected = true; focused = false;
  get textContent(): string { return this.ownText + this.children.map(child => typeof child === 'string' ? child : child.textContent).join(''); }
  set textContent(value: string) { this.ownText = value; this.children = []; }
  replaceChildren(...children: Array<Element | string>): void {
    for (const child of this.children) if (child instanceof Element) child.connect(false);
    this.ownText = ''; this.children = []; this.append(...children);
  }
  connect(value: boolean): void {
    this.isConnected = value;
    for (const child of this.children) if (child instanceof Element) child.connect(value);
  }
  append(...children: Array<Element | string>): void {
    for (const child of children) if (child instanceof Element) child.connect(this.isConnected);
    this.children.push(...children);
  }
  setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
  focus(): void { this.focused = true; }
  addEventListener(name: string, handler: (event: { preventDefault(): void; target: Element; currentTarget: Element; key?: string }) => unknown): void {
    this.handlers.set(name, [...(this.handlers.get(name) ?? []), handler]);
  }
  async fire(name: string, key?: string): Promise<void> {
    if (this.disabled) return;
    for (const handler of this.handlers.get(name) ?? []) await handler({ preventDefault() {}, target: this, currentTarget: this, key });
  }
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const auth = (digest = 'a'.repeat(64)) => ({ enabled: true, paired: true, identityDigest: digest,
  controlsAvailable: true, chatId: 'chat', csrf: 'SYNTHETIC_CSRF_MUST_NOT_BE_STORED', expiresAt: Date.now() + 60_000 });
const emptySnapshot = () => ({ seq: 0, channels: [], projects: [], lanes: null });
const studio = () => ({ packs: [{ id: 'private-team', version: '1', hash: 'a'.repeat(64), objects: [],
  roles: [{ name: 'Private role', runtime: 'messages-tool', readDirs: [], writeDirs: [],
    identity: 'PRIVATE_STUDIO_BODY', soul: '', instructions: '', skills: [], wiki: [] }],
  workflow: [], cases: [], release: { status: 'active', antiHollowPassed: true, evalPassed: true, report: {} } }],
  editing: { enabled: false, reason: 'read only' } });
async function browser(fetchImpl: typeof fetch, storage = new MemoryStorage(), now = Date.now) {
  const elements = new Map<string, Element>();
  const get = (id: string) => {
    for (const root of elements.values()) {
      const found = descendants(root).find(node => node.id === id && node.isConnected);
      if (found) return found;
    }
    if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id)!;
  };
  get('control-confirmation').hidden = true;
  const document = { getElementById: get, createElement: (tag: string) => new Element(tag), createTextNode: (value: string) => {
    const node = new Element(); node.textContent = value; return node;
  } };
  // Execute the shipped console logic, with only its bootstrap and ESM imports supplied by the fixture.
  const source = (await readFile(new URL('console.js', publicRoot), 'utf8')).replace(/^import .*;\n/gm, '')
    .replace(/^void loadSession\(\)\.catch.*\n/gm, '').replace(/^void refresh\.request\(\)\.then.*\n?/gm, '');
  const context = createContext({ document, sessionStorage: storage, fetch: fetchImpl,
    createConsolePrivateState: (options: { storage?: MemoryStorage }) => createConsolePrivateState({ ...options, now }),
    createRefreshCoordinator, diffLines, ...revision, crypto: { randomUUID }, console,
    setTimeout: () => 0, clearTimeout: () => {} });
  const api = runInContext(`${source}\n({state,applySession,loadSession,loadStudio,runControl,renderAccess,renderControls,
    renderChannelConfig,renderChannels,renderBoard,renderDetail,applySnapshot,loadDetail,clearDetail,renderPreview,renderStudio})`, context);
  return { api, get, storage };
}

function descendants(root: Element): Element[] {
  return [root, ...root.children.flatMap(child => child instanceof Element ? descendants(child) : [])];
}

test('the shipped board isolates my approvals and keeps stopped projects out of actionable columns', async () => {
  const f = await browser(async () => json(emptySnapshot()));
  f.api.state.chatId = 'chat';
  const row = (title: string, status: string, owner: boolean) => ({
    title, status, owner, chatId: 'chat', code: 'P-0001', id: title, nodeId: 'gate', spentUsd: 0, budgetUsd: 2,
  });
  f.api.state.snapshot = { ...emptySnapshot(), projects: [
    row('其他人的审批', 'waiting_gate', false), row('我的审批', 'waiting_gate', true),
    row('已取消的工作', 'stopped', true), row('我的预算', 'budget_paused', true),
  ] };
  f.api.renderBoard();
  const columns = descendants(f.get('board')).filter(item => item.className === 'board-column');
  const personal = columns.find(item => /等你确认|待我处理|待你处理/.test(item.textContent));
  assert.ok(personal);
  assert.match(personal.textContent, /我的审批/);
  assert.doesNotMatch(personal.textContent, /其他人的审批|已取消的工作/);
  const peer = columns.find(item => item.textContent.includes('其他人的审批'))!;
  assert.match(peer.textContent, /负责人确认/);
  assert.doesNotMatch(peer.textContent, /等你确认|待我处理/);
  assert.doesNotMatch(columns.find(item => item.textContent.includes('已取消的工作'))!.textContent, /需处理|待我处理/);
});
function findButton(root: Element, label: string): Element {
  const found = descendants(root).find(node => node.tagName === 'BUTTON' && node.textContent === label);
  assert.ok(found, `Missing button ${label}`); return found;
}
function formControl(form: Element, label: string): Element {
  const field = descendants(form).find(node => node.tagName === 'LABEL' && node.textContent.includes(label));
  const control = field && descendants(field).find(node => ['INPUT', 'TEXTAREA'].includes(node.tagName));
  assert.ok(control, `Missing field ${label}`); return control;
}
async function confirmationFixture(status = 'failed', session = auth(), now = Date.now) {
  const project = { id: '11111111-1111-4111-8111-111111111111', code: 'P-0001', title: '售后协作', chatId: 'chat',
    status, nodeId: 'build', packId: 'brief-team', packVersion: '1', spentUsd: .08, budgetUsd: 2,
    updatedAt: '2026-12-03T00:00:00Z' };
  const other = { ...project, id: '22222222-2222-4222-8222-222222222222', code: 'P-0002', title: '另一个项目' };
  const model = {
    snapshot: { seq: 1, channels: [
      { chatId: 'chat', name: `oc_${'a'.repeat(32)}`, packId: 'brief-team', defaultBudgetUsd: 2,
        stepBudgetUsd: .4, configHash: 'a'.repeat(64), context: '原业务范围' },
      { chatId: 'other-chat', name: '另一个业务群', packId: 'brief-team', defaultBudgetUsd: 2,
        stepBudgetUsd: .4, configHash: 'b'.repeat(64), context: '' },
    ], projects: [project, other], lanes: null },
    detail: { project, stepBudgetUsd: .4, controls: { owner: true, available: true },
      workflow: { nodes: [] }, roles: [], steps: [], artifacts: [], documents: [],
      preview: null as null | { leaseId: string; url: string; expiresAt: string } },
    revisionReplies: new Map<number, Response | Promise<Response>>(), revisionRequests: [] as number[],
    uncertain: false,
  };
  const requests: Array<{ body: Record<string, unknown>; csrf: string | null }> = [];
  const fixture = await browser((async (url: string | URL | Request, init?: RequestInit) => {
    if (url === '/api/control') {
      requests.push({ body: JSON.parse(String(init?.body)) as Record<string, unknown>, csrf: new Headers(init?.headers).get('x-csrf-token') });
      return model.uncertain ? json({ uncertain: true, message: 'outcome unknown' }, 503) : json({ ok: true, message: 'done' });
    }
    if (url === '/api/snapshot') return json(model.snapshot);
    if (url === `/api/projects/${project.id}`) return json(model.detail);
    if (url === `/api/projects/${other.id}`) return json({ ...model.detail, project: other });
    if (url === '/api/logout') return json({ paired: false });
    const revisionPrefix = `/api/projects/${project.id}/artifacts/app_html/revisions/`;
    if (typeof url === 'string' && url.startsWith(revisionPrefix)) {
      const version = Number(url.slice(revisionPrefix.length)); model.revisionRequests.push(version);
      return (await model.revisionReplies.get(version))?.clone() ?? json({ error: 'REVISION_NOT_FOUND' }, 404);
    }
    throw new Error(`Unexpected fixture request ${String(url)}`);
  }) as typeof fetch, new MemoryStorage(), now);
  fixture.api.applySession(session);
  fixture.api.state.snapshot = structuredClone(model.snapshot);
  fixture.api.state.chatId = project.chatId; fixture.api.state.projectId = project.id;
  fixture.api.state.detail = structuredClone(model.detail);
  fixture.api.renderChannels(); fixture.api.renderControls(); fixture.api.renderChannelConfig();
  return { ...fixture, model, requests };
}

async function previewFixture(session = auth()) {
  const f = await confirmationFixture('done', session);
  const leaseId = '33333333-3333-4333-8333-333333333333';
  f.model.detail.preview = { leaseId, url: `http://${leaseId}.localhost:4871/`, expiresAt: new Date(Date.now() + 120_000).toISOString() };
  f.api.state.detail = structuredClone(f.model.detail);
  f.api.renderDetail();
  return f;
}

async function revisionFixture(contents: Array<[number, string]>) {
  const f = await confirmationFixture('done');
  f.api.state.detail.artifacts = contents.map(([version, content]) => {
    const contentSha256 = createHash('sha256').update(content, 'utf8').digest('hex');
    f.model.revisionReplies.set(version, json({ artifactId: 'app_html', version, contentSha256, content }));
    return { artifact_id: 'app_html', version, rel_path: 'app/public/index.html', content_sha256: contentSha256 };
  });
  f.api.renderDetail();
  const selects = descendants(f.get('artifacts')).filter(node => node.tagName === 'SELECT');
  assert.equal(selects.length, 2);
  return { ...f, from: selects[0]!, to: selects[1]! };
}

test('same-version artifact content preserves exact source bytes, blank lines and real leading plus signs', async () => {
  const source = '\uFEFF<!doctype html>\r\n\r\n+真实正文\r\n  <script>globalThis.notExecuted = true;</script>\r\n\r\n';
  const f = await revisionFixture([[5, 'older'], [6, source]]);
  const button = findButton(f.get('artifacts'), '查看差异');
  f.from.value = '6'; await f.from.fire('change');
  assert.equal(button.textContent, '查看内容');
  await button.fire('click');
  const pre = descendants(f.get('artifact-diff')).find(node => node.tagName === 'PRE')!;
  assert.ok(pre); assert.equal(pre.children.length, 0, 'source text must not be rendered as HTML or diff spans');
  assert.deepEqual(Buffer.from(pre.textContent, 'utf8'), Buffer.from(source, 'utf8'));
  assert.equal(createHash('sha256').update(pre.textContent, 'utf8').digest('hex'),
    createHash('sha256').update(source, 'utf8').digest('hex'));
  assert.deepEqual(f.model.revisionRequests, [6], 'same-version content needs one authorized snapshot read');
  f.to.value = '5'; await f.to.fire('change'); assert.equal(button.textContent, '查看差异');
});

test('a single verified revision displays its complete body beyond the line-diff limit', async () => {
  const source = `<!doctype html>\n${'\n'.repeat(900)}+literal\n`;
  const f = await revisionFixture([[1, source]]);
  assert.equal(f.from.disabled, true); assert.equal(f.to.disabled, true);
  await findButton(f.get('artifacts'), '查看内容').fire('click');
  const pre = descendants(f.get('artifact-diff')).find(node => node.tagName === 'PRE')!;
  assert.equal(pre.textContent, source);
  assert.deepEqual(f.model.revisionRequests, [1]);
});

test('different artifact revisions retain their bounded line diff and original text prefixes', async () => {
  const f = await revisionFixture([[1, '标题\n旧内容'], [2, '标题\n+真实新行']]);
  await findButton(f.get('artifacts'), '查看差异').fire('click');
  const pre = descendants(f.get('artifact-diff')).find(node => node.tagName === 'PRE')!;
  assert.equal(pre.textContent, '  标题\n− 旧内容\n+ +真实新行\n');
  assert.equal(pre.children.length, 3);
  assert.deepEqual(f.model.revisionRequests, [2, 1]);
});

test('same-version source refuses failed or mismatched snapshots and clears late private content', async () => {
  for (const reply of [json({ error: 'REVISION_SNAPSHOT_INVALID' }, 409),
    json({ artifactId: 'app_html', version: 9, content: 'PRIVATE_WRONG_VERSION' }),
    json({ artifactId: 'app_html', version: 1, content: null })]) {
    const f = await revisionFixture([[1, 'verified source']]);
    f.model.revisionReplies.set(1, reply);
    await findButton(f.get('artifacts'), '查看内容').fire('click');
    assert.equal(descendants(f.get('artifact-diff')).some(node => node.tagName === 'PRE'), false);
    assert.match(f.get('artifact-diff').textContent, /不可读取或校验未通过/);
  }
  const f = await revisionFixture([[1, 'private source']]);
  const pending = deferred<Response>(); f.model.revisionReplies.set(1, pending.promise);
  const showing = findButton(f.get('artifacts'), '查看内容').fire('click');
  f.api.clearDetail();
  pending.resolve(json({ artifactId: 'app_html', version: 1, content: 'PRIVATE_LATE_SOURCE' }));
  await showing;
  assert.doesNotMatch(f.get('artifact-diff').textContent, /PRIVATE_LATE_SOURCE/);
  assert.equal(descendants(f.get('artifact-diff')).some(node => node.tagName === 'PRE'), false);
});

test('stopping a preview is an owner control with its own frozen lease confirmation and preserves the completed project', async () => {
  const f = await previewFixture();
  assert.ok(!descendants(f.get('project-controls')).some(node => node.tagName === 'BUTTON' && node.textContent === '停止项目'));
  const iframe = descendants(f.get('preview')).find(node => node.tagName === 'IFRAME')!;
  assert.equal(iframe.attributes.get('sandbox'), 'allow-scripts allow-forms allow-same-origin');
  assert.equal(iframe.attributes.get('referrerpolicy'), 'no-referrer');
  for (const cancel of ['button', 'escape']) {
    await findButton(f.get('project-controls'), '停止预览').fire('click');
    assert.equal(f.requests.length, 0);
    assert.match(f.get('confirmation-title').textContent, /停止预览/);
    assert.equal(f.get('confirmation-impact').textContent, '停止预览访问并回收容器，项目完成状态、文档、费用保留。');
    assert.match(f.get('confirmation-values').textContent, /P-0001.*售后协作/);
    assert.equal(f.api.state.confirmation.command.leaseId, f.model.detail.preview!.leaseId);
    if (cancel === 'button') await f.get('confirmation-cancel').fire('click'); else await f.get('control-confirmation').fire('keydown', 'Escape');
    await f.get('confirmation-accept').fire('click');
    assert.equal(f.requests.length, 0, 'Cancel and Escape cannot stop preview access');
  }
  await findButton(f.get('project-controls'), '停止预览').fire('click');
  const command = f.api.state.confirmation.command;
  assert.equal(Object.isFrozen(command), true);
  await f.get('confirmation-accept').fire('click'); await f.get('confirmation-accept').fire('click');
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0]!.body.action, 'preview_stop');
  assert.equal(f.requests[0]!.body.leaseId, f.model.detail.preview!.leaseId);
  assert.equal(f.requests[0]!.body.requestId, command.requestId);
  assert.equal(f.api.state.detail.project.status, 'done'); assert.equal(f.api.state.detail.project.spentUsd, .08);
  for (const restriction of ['owner', 'paired', 'control', 'foreign-chat', 'no-preview', 'expired']) {
    const blocked = await previewFixture();
    if (restriction === 'owner') blocked.api.state.detail.controls.owner = false;
    if (restriction === 'paired') blocked.api.applySession({ enabled: true, paired: false });
    if (restriction === 'control') blocked.api.state.auth.controlsAvailable = false;
    if (restriction === 'foreign-chat') blocked.api.state.auth.chatId = 'other-chat';
    if (restriction === 'no-preview') blocked.api.state.detail.preview = null;
    if (restriction === 'expired') blocked.api.state.detail.preview.expiresAt = new Date(Date.now() - 1000).toISOString();
    blocked.api.renderControls();
    assert.ok(!descendants(blocked.get('project-controls')).some(node => node.tagName === 'BUTTON' && node.textContent === '停止预览'), restriction);
    assert.equal(blocked.requests.length, 0);
  }
});

test('preview confirmation is invalidated by lease, project, chat or identity changes and survives unrelated SSE', async () => {
  for (const change of ['lease-id', 'lease-url', 'lease-expiry', 'lease-removed', 'expired', 'owner', 'project-status', 'project', 'chat', 'identity']) {
    const f = await previewFixture();
    await findButton(f.get('project-controls'), '停止预览').fire('click');
    assert.ok(f.api.state.confirmation);
    if (change === 'project') { f.api.state.projectId = f.model.snapshot.projects[1]!.id; f.api.clearDetail(); }
    else if (change === 'chat') { f.get('channel-select').value = 'other-chat'; await f.get('channel-select').fire('change'); }
    else if (change === 'identity') f.api.applySession(auth('b'.repeat(64)));
    else if (change === 'expired') f.api.state.detail.preview.expiresAt = new Date(Date.now() - 1000).toISOString();
    else {
      if (change === 'lease-id') f.model.detail.preview!.leaseId = '44444444-4444-4444-8444-444444444444';
      if (change === 'lease-url') f.model.detail.preview!.url = 'http://changed.localhost:4871/';
      if (change === 'lease-expiry') f.model.detail.preview!.expiresAt = new Date(Date.now() + 300_000).toISOString();
      if (change === 'lease-removed') f.model.detail.preview = null;
      if (change === 'owner') f.model.detail.controls.owner = false;
      if (change === 'project-status') f.model.detail.project.status = 'stopped';
      await f.api.loadDetail();
    }
    await f.get('confirmation-accept').fire('click');
    assert.equal(f.requests.length, 0, `${change} cannot send a stale preview lease`);
    assert.equal(f.api.state.confirmation, null);
  }
  const f = await previewFixture();
  await findButton(f.get('project-controls'), '停止预览').fire('click');
  const pending = f.api.state.confirmation;
  f.model.snapshot.seq++; f.model.snapshot.projects[1]!.status = 'failed';
  await f.api.applySnapshot(structuredClone(f.model.snapshot));
  assert.equal(f.api.state.confirmation, pending);
  await f.get('confirmation-accept').fire('click');
  assert.equal(f.requests[0]!.body.leaseId, pending.command.leaseId);
});

test('an uncertain preview stop restores the original lease and nonce after reload without stopping a replacement lease', async () => {
  const session = auth(), f = await previewFixture(session);
  f.model.uncertain = true;
  await findButton(f.get('project-controls'), '停止预览').fire('click');
  await f.get('confirmation-accept').fire('click');
  assert.equal(f.requests.length, 1);
  const original = structuredClone(f.requests[0]!.body);
  f.model.detail.preview!.leaseId = '44444444-4444-4444-8444-444444444444';
  f.model.detail.preview!.url = `http://${f.model.detail.preview!.leaseId}.localhost:4871/`;
  const replays: Array<Record<string, unknown>> = [];
  const reload = await browser((async (url: string | URL | Request, init?: RequestInit) => {
    if (url === '/api/control') { replays.push(JSON.parse(String(init?.body))); return json({ ok: true, message: 'original lease result reconciled' }); }
    if (url === '/api/snapshot') return json(f.model.snapshot);
    if (url === `/api/projects/${f.model.detail.project.id}`) return json(f.model.detail);
    throw new Error(`Unexpected fixture request ${String(url)}`);
  }) as typeof fetch, f.storage);
  reload.api.applySession(session);
  reload.api.state.snapshot = structuredClone(f.model.snapshot); reload.api.state.chatId = 'chat';
  reload.api.state.projectId = f.model.detail.project.id; reload.api.state.detail = structuredClone(f.model.detail);
  reload.api.renderControls();
  assert.equal(replays.length, 0, 'Reload must not automatically resend a preview stop');
  await findButton(reload.get('project-controls'), '停止预览').fire('click');
  assert.equal(reload.api.state.confirmation, null, 'An unknown original operation blocks a fresh stop for the replacement lease');
  assert.equal(replays.length, 0);
  const replay = descendants(reload.get('project-controls')).find(node => node.tagName === 'BUTTON' && node.textContent.startsWith('核对原操作'))!;
  await replay.fire('click');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(replays, [original]);
  assert.equal(replays[0]!.leaseId, '33333333-3333-4333-8333-333333333333');
  assert.equal(reload.api.state.detail.project.status, 'done'); assert.equal(f.storage.rows.size, 0);
});

test('all four mutation controls require accessible in-page confirmation and send their frozen nonce once', async () => {
  for (const action of ['stop', 'retry', 'budget_raise', 'channel_config']) {
    const f = await confirmationFixture(action === 'budget_raise' ? 'budget_paused' : 'failed');
    if (action === 'channel_config') {
      const form = descendants(f.get('channel-config')).find(node => node.tagName === 'FORM')!;
      formControl(form, '默认团队').value = 'full-team';
      formControl(form, '新项目总额').value = '3.00';
      formControl(form, '新项目单步').value = '.60';
      formControl(form, '群背景').value = '仅用于本轮文档评审';
      await form.fire('submit');
      assert.match(f.get('confirmation-values').textContent, /brief-team → full-team/);
      assert.match(f.get('confirmation-values').textContent, /原业务范围/);
      assert.match(f.get('confirmation-values').textContent, /仅用于本轮文档评审/);
      assert.match(f.get('confirmation-impact').textContent, /已有项目保留/);
    } else if (action === 'budget_raise') {
      const form = descendants(f.get('project-controls')).find(node => node.tagName === 'FORM')!;
      formControl(form, '单步额度').value = '.60'; formControl(form, '项目总额').value = '3.00';
      await form.fire('submit');
      assert.match(f.get('confirmation-values').textContent, /\$2\.0000 → \$3\.0000/);
      assert.match(f.get('confirmation-values').textContent, /\$0\.4000 → \$0\.6000/);
    } else await findButton(f.get('project-controls'), action === 'stop' ? '停止项目' : '从失败步骤重试').fire('click');
    assert.equal(f.requests.length, 0, `${action} must not send before confirmation`);
    assert.equal(f.get('control-confirmation').hidden, false);
    assert.equal(f.get('control-confirmation').focused, true);
    assert.match(f.get('confirmation-values').textContent, /业务群 1/);
    const pending = f.api.state.confirmation;
    assert.equal(Object.isFrozen(pending.command), true);
    assert.equal(pending.command.action, action);
    await f.get('confirmation-accept').fire('click');
    await f.get('confirmation-accept').fire('click');
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0]!.body.requestId, pending.command.requestId);
    assert.equal(f.requests[0]!.body.action, action);
    assert.equal(f.requests[0]!.csrf, auth().csrf);
    assert.equal(f.get('control-confirmation').hidden, true);
    assert.equal(f.api.state.confirmation, null);
  }
  const html = await readFile(new URL('index.html', publicRoot), 'utf8');
  assert.match(html, /id="control-confirmation"[^>]*aria-labelledby="confirmation-title"[^>]*role="region"[^>]*tabindex="-1"[^>]*hidden/);
  assert.doesNotMatch(await readFile(new URL('console.js', publicRoot), 'utf8'), /\bconfirm\s*\(|innerHTML/);
});

test('unsettled runtime fees hide Web retry and invalidate an already opened retry confirmation', async () => {
  const f = await confirmationFixture('failed');
  await findButton(f.get('project-controls'), '从失败步骤重试').fire('click');
  assert.equal(f.get('control-confirmation').hidden, false);
  f.api.state.detail = { ...f.api.state.detail, billing: {
    unsettledRuntime: { attempts: 1, knownPartialUsd: .03, chargedPartialUsd: .02 },
  } };
  f.api.renderControls();
  assert.ok(!descendants(f.get('project-controls')).some(node => node.tagName === 'BUTTON' && node.textContent === '从失败步骤重试'));
  assert.match(f.get('project-controls').textContent, /费用待核对，暂不能重试/);
  await f.get('confirmation-accept').fire('click');
  assert.equal(f.requests.length, 0);
  assert.equal(f.api.state.confirmation, null);
  f.api.state.detail.billing.unsettledRuntime.attempts = 0;
  f.api.renderControls();
  assert.ok(findButton(f.get('project-controls'), '从失败步骤重试'));
});

test('confirmation retains captured form values through unrelated SSE and later form edits, while cancel and Escape send nothing', async () => {
  const f = await confirmationFixture();
  const form = descendants(f.get('channel-config')).find(node => node.tagName === 'FORM')!;
  const pack = formControl(form, '默认团队'), context = formControl(form, '群背景');
  pack.value = 'chosen-team'; context.value = '已核对的业务背景';
  await form.fire('submit');
  const pending = f.api.state.confirmation;
  pack.value = 'later-team'; context.value = '后改内容不能替换待确认内容';
  f.model.snapshot.seq++;
  f.model.snapshot.projects[1]!.status = 'done';
  await f.api.applySnapshot(structuredClone(f.model.snapshot));
  assert.equal(f.api.state.confirmation, pending);
  assert.match(f.get('confirmation-values').textContent, /chosen-team/);
  assert.ok(!f.get('confirmation-values').textContent.includes('later-team'));
  await form.fire('submit');
  assert.equal(f.api.state.confirmation, pending, 'A second submit cannot replace the pending payload');
  await f.get('confirmation-accept').fire('click');
  assert.equal(f.requests[0]!.body.defaultPackId, 'chosen-team');
  assert.equal(f.requests[0]!.body.context, '已核对的业务背景');
  assert.equal(f.requests[0]!.body.expectedConfigHash, 'a'.repeat(64));
  for (const cancel of ['button', 'escape']) {
    const isolated = await confirmationFixture();
    await findButton(isolated.get('project-controls'), '停止项目').fire('click');
    if (cancel === 'button') await isolated.get('confirmation-cancel').fire('click');
    else await isolated.get('control-confirmation').fire('keydown', 'Escape');
    await isolated.get('confirmation-accept').fire('click');
    assert.equal(isolated.requests.length, 0);
    assert.equal(isolated.get('control-confirmation').hidden, true);
    assert.equal(isolated.get('confirmation-values').textContent, '');
    assert.equal(findButton(isolated.get('project-controls'), '停止项目').focused, true);
  }
});

test('selection, identity, expiry and relevant SSE changes invalidate confirmation instead of sending to a new target', async () => {
  for (const change of ['channel', 'project', 'logout', 'identity', 'auth-revision', 'project-status', 'project-budget', 'detail-owner', 'channel-config']) {
    const f = await confirmationFixture();
    if (change === 'channel-config') await descendants(f.get('channel-config')).find(node => node.tagName === 'FORM')!.fire('submit');
    else await findButton(f.get('project-controls'), '停止项目').fire('click');
    if (change === 'channel') { f.get('channel-select').value = 'other-chat'; await f.get('channel-select').fire('change'); }
    else if (change === 'project') {
      f.api.renderBoard();
      const other = descendants(f.get('board')).find(node => node.tagName === 'BUTTON' && node.textContent.includes('P-0002'))!;
      await other.fire('click');
    } else if (change === 'logout') await f.get('logout-button').fire('click');
    else if (change === 'identity') f.api.applySession(auth('b'.repeat(64)));
    else if (change === 'auth-revision') f.api.state.authRevision++;
    else if (change === 'detail-owner') { f.model.detail.controls.owner = false; await f.api.loadDetail(); }
    else {
      if (change === 'project-status') f.model.snapshot.projects[0]!.status = 'done';
      if (change === 'project-budget') f.model.snapshot.projects[0]!.budgetUsd = 3;
      if (change === 'channel-config') f.model.snapshot.channels[0]!.configHash = 'c'.repeat(64);
      f.model.snapshot.seq++; await f.api.applySnapshot(structuredClone(f.model.snapshot));
    }
    await f.get('confirmation-accept').fire('click');
    assert.equal(f.requests.length, 0, `${change} must invalidate the old confirmation`);
    assert.equal(f.api.state.confirmation, null);
    assert.equal(f.get('control-confirmation').hidden, true);
  }
  let now = Date.now();
  const expiring = auth(); expiring.expiresAt = now + 1000;
  const expired = await confirmationFixture('failed', expiring, () => now);
  await findButton(expired.get('project-controls'), '停止项目').fire('click');
  assert.ok(expired.api.state.confirmation);
  now += 1000;
  await expired.get('confirmation-accept').fire('click');
  assert.equal(expired.requests.length, 0);
  assert.equal(expired.api.state.confirmation, null);
});

test('human channel labels preserve option identity and a confirmed uncertain control keeps its original replay nonce', async () => {
  const f = await confirmationFixture();
  const firstOption = f.get('channel-select').children[0] as Element;
  assert.equal(firstOption.textContent, '业务群 1');
  assert.equal(firstOption.value, 'chat');
  assert.equal((f.get('channel-select').children[1] as Element).textContent, '另一个业务群');
  f.model.uncertain = true;
  await findButton(f.get('project-controls'), '停止项目').fire('click');
  await f.get('confirmation-accept').fire('click');
  assert.equal(f.requests.length, 1);
  assert.equal(f.api.state.pendingCommand.requestId, f.requests[0]!.body.requestId);
  assert.ok(f.storage.rows.size);
  await findButton(f.get('project-controls'), '停止项目').fire('click');
  assert.equal(f.api.state.confirmation, null, 'An unresolved operation prevents a new intent');
  assert.equal(f.requests.length, 1);
  f.model.uncertain = false;
  const replay = descendants(f.get('project-controls')).find(node => node.tagName === 'BUTTON' && node.textContent.startsWith('核对原操作'))!;
  await replay.fire('click');
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.requests[1]!.body, f.requests[0]!.body);
});

test('the budget panel renders charged paused and failed attempts, full retained totals and honest recent-entry limits', async () => {
  const f = await confirmationFixture();
  const entry = (seq: number, kind: BillingEntry['kind'], model: string, costUsd: number): BillingEntry => ({
    seq, kind, nodeId: 'build', roleId: 'builder', model, costUsd, inputTokens: null, outputTokens: null,
    cacheReadTokens: null, durationMs: null, createdAt: '2026-12-03T01:00:00Z',
  });
  const billing: ProjectBilling = { source: 'retained_project_events', totalUsd: .51394582, explainedUsd: .51394582,
    differenceUsd: 0, totalEntries: 4, shownEntries: 2, unpricedEntries: 0, hasMore: true,
    unsettledRuntime: { attempts: 0, knownPartialUsd: 0, chargedPartialUsd: 0 },
    entries: [entry(592, 'agent_execution_failed', 'gpt-6-luna', .02208162),
      entry(563, 'agent_execution_budget_paused', 'kimi-k3.1-pro', .483698)] };
  f.api.state.detail.project.spentUsd = billing.totalUsd;
  f.api.state.detail.steps = [{ node_id: 'clarify_scope', cost_usd: .0017968 }, { node_id: 'design_contract', cost_usd: .0063694 }];
  f.api.state.detail.billing = billing;
  f.api.renderDetail();
  assert.match(f.get('budget').textContent, /保留的计费明细合计 \$0\.5139 · 项目累计 \$0\.5139/);
  assert.match(f.get('traces').textContent, /最近 2 笔／共 4 笔；合计包含未展开的记录/);
  assert.match(f.get('traces').textContent, /失败尝试.*gpt-6-luna.*\$0\.0221/);
  assert.match(f.get('traces').textContent, /预算暂停尝试.*kimi-k3.1-pro.*\$0\.4837/);
  assert.doesNotMatch(f.get('traces').textContent, /undefinedms|clarify_scope|design_contract/);
  assert.equal(f.requests.length, 0);
});

test('the budget panel exposes positive or negative unresolved differences and does not invent a pause charge', async () => {
  const f = await confirmationFixture();
  for (const difference of [.1, -.1]) {
    f.api.state.detail.billing = { source: 'retained_project_events', totalUsd: .3, explainedUsd: .3 - difference,
      differenceUsd: difference, totalEntries: 0, shownEntries: 0, unpricedEntries: 1, hasMore: false, entries: [] };
    f.api.renderDetail();
    assert.match(f.get('budget').textContent, difference > 0 ? /未归因金额 \$0\.1000/ : /未归因差异 −\$0\.1000/);
    assert.match(f.get('budget').textContent, /需进一步核账/);
    assert.match(f.get('budget').textContent, /1 条记录缺少有效费用，未按零计入/);
    assert.doesNotMatch(f.get('traces').textContent, /预算暂停尝试|失败尝试/);
    assert.match(f.get('traces').textContent, /尚无可展示的已登记计费事件/);
  }
});

test('the budget panel warns for zero and nonzero unsettled runtime usage even when retained charges agree', async () => {
  const f = await confirmationFixture();
  const detail = f.api.state.detail;
  detail.project.spentUsd = .03;
  for (const knownPartialUsd of [0, .03, .000001]) {
    detail.billing = { source: 'retained_project_events', totalUsd: .03, explainedUsd: .03,
      differenceUsd: 0, totalEntries: 0, shownEntries: 0, unpricedEntries: 0, hasMore: false, entries: [],
      unsettledRuntime: { attempts: 1, knownPartialUsd,
        chargedPartialUsd: knownPartialUsd === .000001 ? 0 : knownPartialUsd } };
    f.api.renderDetail();
    assert.match(f.get('budget').textContent, /已确认部分，仍待核账：1 次运行时尝试未结算/);
    assert.doesNotMatch(f.get('budget').textContent, /保留的计费事件与项目累计一致/);
    assert.match(f.get('budget').textContent, knownPartialUsd === .000001 ? /已知部分 \$0\.00000100/
      : knownPartialUsd ? /已知部分 \$0\.0300/ : /已知部分 \$0\.0000/);
  }
  detail.billing.unsettledRuntime = { attempts: 0, knownPartialUsd: 0, chargedPartialUsd: 0 };
  f.api.renderDetail();
  assert.match(f.get('budget').textContent, /保留的计费事件与项目累计一致/);
  assert.doesNotMatch(f.get('budget').textContent, /已确认部分，仍待核账/);
});

test('an uncertain command survives reload only in the same live session and never stores credentials', () => {
  let now = 1000;
  const storage = new MemoryStorage();
  const session = { paired: true, identityDigest: 'a'.repeat(64), expiresAt: 2000 };
  const command = { action: 'retry', projectId: '11111111-1111-4111-8111-111111111111', requestId: 'original-request-0001' };
  const first = createConsolePrivateState({ storage, now: () => now });
  first.bind(session); assert.equal(first.remember(command), true);
  const serialized = [...storage.rows.values()][0]!;
  assert.deepEqual(Object.keys(JSON.parse(serialized)).sort(), ['command', 'expiresAt', 'identityDigest']);
  assert.doesNotMatch(serialized, /csrf|cookie|pollToken|actorUnionId/);
  const reload = createConsolePrivateState({ storage, now: () => now });
  reload.bind(session); assert.deepEqual(reload.pending(), command);
  reload.suspend(); reload.bind(session); assert.deepEqual(reload.pending(), command, 'An unconfirmed identity/network failure must not erase the persisted nonce');
  assert.equal(reload.remember({ ...command, action: 'stop' }), false, 'A nonce cannot silently acquire another payload');
  reload.settle('another-request'); assert.deepEqual(reload.pending(), command);
  now = 2000; assert.equal(reload.isCurrent(reload.capture()), false); assert.equal(reload.pending(), null);
  assert.equal(storage.rows.size, 0);
  now = 1000; first.bind(session); assert.equal(first.remember(command), true);
  reload.bind({ ...session, identityDigest: 'b'.repeat(64) });
  assert.equal(reload.pending(), null); assert.equal(storage.rows.size, 0);
  assert.equal(reload.remember({ ...command, pollToken: 'must-not-store' }), false);
});

test('the real console restores an uncertain nonce after reload and sends it only after manual confirmation', async () => {
  const storage = new MemoryStorage(), session = auth();
  const requests: Array<Record<string, unknown>> = [];
  let uncertain = true;
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    if (url === '/api/control') { requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return uncertain ? json({ uncertain: true, message: 'outcome unknown' }, 503) : json({ ok: true, message: 'settled original operation' }); }
    if (url === '/api/snapshot') return json(emptySnapshot());
    throw new Error(`Unexpected fixture request ${String(url)}`);
  }) as typeof fetch;
  const first = await browser(fetchImpl, storage); first.api.applySession(session);
  await first.api.runControl({ action: 'retry', projectId: '11111111-1111-4111-8111-111111111111' });
  assert.equal(requests.length, 1);
  assert.ok(storage.rows.size);
  assert.ok(![...storage.rows.values()].join('').includes(session.csrf));
  const reload = await browser(fetchImpl, storage); reload.api.applySession(session); reload.api.renderAccess();
  assert.equal(requests.length, 1, 'Restoring state must never automatically replay a write');
  assert.match(reload.get('project-controls').textContent, /核对原操作/);
  await reload.api.runControl({ action: 'retry', projectId: '11111111-1111-4111-8111-111111111111' });
  assert.equal(requests.length, 1, 'A fresh nonce stays blocked while the original outcome is unknown');
  uncertain = false;
  await reload.api.runControl(reload.api.state.pendingCommand);
  assert.equal(requests.length, 2); assert.deepEqual(requests[1], requests[0]);
  assert.equal(storage.rows.size, 0);
});

test('the console sends no mutation when tab storage cannot preserve the original operation', async () => {
  let requests = 0;
  const storage = new MemoryStorage(); storage.setItem = () => { throw new Error('storage disabled'); };
  const f = await browser((async () => { requests++; throw new Error('MUST_NOT_SEND'); }) as typeof fetch, storage);
  f.api.applySession(auth());
  await f.api.runControl({ action: 'stop', projectId: '11111111-1111-4111-8111-111111111111' });
  assert.equal(requests, 0); assert.match(f.get('control-result').textContent, /尚未发送/);
});

test('a session lookup network failure hides private views without losing the unknown operation across reload', async () => {
  const storage = new MemoryStorage(), session = auth();
  const first = await browser((async (url: string | URL | Request) => url === '/api/control'
    ? json({ uncertain: true }, 503) : json(emptySnapshot())) as typeof fetch, storage);
  first.api.applySession(session);
  await first.api.runControl({ action: 'retry', projectId: '11111111-1111-4111-8111-111111111111' });
  const original = first.api.state.pendingCommand.requestId;
  const offline = await browser((async () => { throw new Error('offline'); }) as typeof fetch, storage);
  await assert.rejects(offline.api.loadSession(), /offline/);
  assert.equal(offline.api.state.auth.paired, false); assert.equal(offline.api.state.studio, null);
  assert.ok(storage.rows.size, 'Network uncertainty cannot discard the operation already sent to the server');
  const restored = await browser((async () => { throw new Error('MUST_NOT_AUTO_SEND'); }) as typeof fetch, storage);
  restored.api.applySession(session); restored.api.renderAccess();
  assert.equal(restored.api.state.pendingCommand.requestId, original);
  assert.match(restored.get('project-controls').textContent, /核对原操作/);
});

test('a late studio response cannot repopulate private content after logout or a new session', async () => {
  for (const change of ['logout', 'new-session']) {
    const held = deferred<Response>();
    const f = await browser((async (url: string | URL | Request) => {
      if (url === '/api/studio') return held.promise;
      if (url === '/api/logout') return json({ paired: false });
      if (url === '/api/snapshot') return json(emptySnapshot());
      throw new Error('Unexpected fixture request');
    }) as typeof fetch);
    f.api.applySession(auth());
    const reading = f.api.loadStudio();
    if (change === 'logout') await f.get('logout-button').fire('click'); else f.api.applySession(auth('b'.repeat(64)));
    held.resolve(json(studio())); await reading;
    assert.equal(f.api.state.studio, null);
    assert.doesNotMatch(f.get('studio-roles').textContent, /PRIVATE_STUDIO_BODY/);
  }
});

test('late session responses cannot undo logout, and an unauthenticated session response clears existing studio', async () => {
  const held = deferred<Response>();
  let holdSession = true;
  const f = await browser((async (url: string | URL | Request) => {
    if (url === '/api/session') return holdSession ? held.promise : json({ enabled: true, paired: false });
    if (url === '/api/studio') return json(studio());
    if (url === '/api/logout') return json({ paired: false });
    if (url === '/api/snapshot') return json(emptySnapshot());
    throw new Error('Unexpected fixture request');
  }) as typeof fetch);
  const session = auth(); f.api.applySession(session);
  const loading = f.api.loadSession();
  await f.get('logout-button').fire('click');
  held.resolve(json(session)); await loading;
  assert.equal(f.api.state.auth.paired, false); assert.equal(f.api.state.studio, null);
  f.api.applySession(session); await f.api.loadStudio();
  assert.match(f.get('studio-roles').textContent, /PRIVATE_STUDIO_BODY/);
  holdSession = false; await f.api.loadSession();
  assert.equal(f.api.state.studio, null); assert.doesNotMatch(f.get('studio-roles').textContent, /PRIVATE_STUDIO_BODY/);
});

test('an old session request failure cannot invalidate a newer authenticated session', async () => {
  const held = deferred<Response>();
  let sessions = 0;
  const f = await browser((async (url: string | URL | Request) => {
    if (url === '/api/session') return ++sessions === 1 ? held.promise : json(auth());
    if (url === '/api/studio') return json(studio());
    throw new Error('Unexpected fixture request');
  }) as typeof fetch);
  const old = f.api.loadSession().catch(() => {});
  await f.api.loadSession();
  held.reject(new Error('old request failed')); await old;
  assert.equal(f.api.state.auth.paired, true);
  assert.match(f.get('studio-roles').textContent, /PRIVATE_STUDIO_BODY/);
});

test('the console serves the same-origin private state module without inline scripts or relaxed CSP', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-web-static-module-')), db = new CrewDb(path.join(root, 'state.sqlite'));
  const server = await startConsoleServer({ db, repoRoot: root, allowedChatIds: new Set(), port: 0 });
  try {
    const response = await fetch(`${server.address}/private-state.js`);
    assert.equal(response.status, 200); assert.match(response.headers.get('content-type') ?? '', /text\/javascript/);
    assert.match(response.headers.get('content-security-policy') ?? '', /script-src 'self'/);
    assert.match(await response.text(), /createConsolePrivateState/);
  } finally { await server.close(); db.close(); await rm(root, { recursive: true, force: true }); }
});

test('the console explains automatic preview attempts and shows only verified formal report counts', async () => {
  const f = await browser((async () => { throw new Error('No network calls expected'); }) as typeof fetch);
  f.api.renderPreview({ id: 'project', title: '合成项目' }, null);
  assert.match(f.get('preview').textContent, /终审批准后自动尝试启动.*项目话题回帖/);
  assert.doesNotMatch(f.get('preview').textContent, /独立预览服务启动/);
  f.api.applySession(auth());
  const value = studio();
  value.packs[0]!.release.report = { total: 8, passed: 8, evaluatedAt: '2020-01-01', evaluationScope: 'signed scope', signed: true };
  f.api.state.studio = value; f.api.renderStudio();
  assert.match(f.get('studio-evals').textContent, /报告：8\/8.*签名已核验/);
  value.packs[0]!.release.report = { status: 'unavailable' }; f.api.renderStudio();
  assert.match(f.get('studio-evals').textContent, /暂无可核验的已登记评测摘要/);
  assert.doesNotMatch(f.get('studio-evals').textContent, /报告：8\/8/);
});

test('unauthenticated bootstrap makes no project reads and late snapshots cannot repopulate the workspace', async () => {
  const requests: string[] = [];
  let active = false;
  const started = deferred<void>();
  const response = deferred<Response>();
  const f = await browser((async url => {
    requests.push(String(url));
    if (url === '/api/session') return json(active ? auth() : { enabled: true, paired: false });
    if (url === '/api/snapshot') { started.resolve(); return response.promise; }
    if (url === '/api/logout') return json({ paired: false });
    throw new Error('UNEXPECTED_PROJECT_READ');
  }) as typeof fetch);
  await f.api.loadSession();
  assert.deepEqual(requests, ['/api/session']);
  active = true;
  const pending = f.api.loadSession();
  await started.promise;
  await f.get('logout-button').fire('click');
  response.resolve(json({ ...emptySnapshot(), channels: [{ chatId: 'chat', name: 'PRIVATE_NAME' }] }));
  await pending;
  assert.equal(f.api.state.snapshot, null);
  assert.equal(f.api.state.chatId, null);
  assert.doesNotMatch(f.get('channel-select').textContent, /PRIVATE_NAME/);
});

test('an unsettled charge withdraws the raise form and invalidates open budget confirmation', async () => {
  const f = await confirmationFixture('budget_paused');
  const form = descendants(f.get('project-controls')).find(node => node.tagName === 'FORM')!;
  await form.fire('submit');
  assert.equal(f.get('control-confirmation').hidden, false);
  f.api.state.detail = { ...f.api.state.detail, billing: {
    unsettledRuntime: { attempts: 1, knownPartialUsd: 0, chargedPartialUsd: 0 },
  } };
  f.api.renderControls();
  assert.ok(!descendants(f.get('project-controls')).some(node => node.tagName === 'FORM'));
  assert.match(f.get('project-controls').textContent, /费用待核对.*管理员/);
  await f.get('confirmation-accept').fire('click');
  assert.equal(f.requests.length, 0);
  assert.equal(f.api.state.confirmation, null);
  assert.ok(findButton(f.get('project-controls'), '停止项目'));
});
