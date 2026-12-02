import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { CrewDb } from '../apps/server/src/store/db.js';
import { startConsoleServer } from '../apps/server/src/web/console-server.js';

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
  readonly handlers = new Map<string, Array<() => unknown>>();
  readonly classList = { add: () => {}, remove: () => {} };
  value = ''; hidden = false; disabled = false; className = '';
  get textContent(): string { return this.ownText + this.children.map(child => typeof child === 'string' ? child : child.textContent).join(''); }
  set textContent(value: string) { this.ownText = value; this.children = []; }
  replaceChildren(...children: Array<Element | string>): void { this.ownText = ''; this.children = children; }
  append(...children: Array<Element | string>): void { this.children.push(...children); }
  setAttribute(): void {}
  addEventListener(name: string, handler: () => unknown): void { this.handlers.set(name, [...(this.handlers.get(name) ?? []), handler]); }
  async fire(name: string): Promise<void> { for (const handler of this.handlers.get(name) ?? []) await handler(); }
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
async function browser(fetchImpl: typeof fetch, storage = new MemoryStorage()) {
  const elements = new Map<string, Element>();
  const get = (id: string) => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id)!; };
  const document = { getElementById: get, createElement: () => new Element(), createTextNode: (value: string) => {
    const node = new Element(); node.textContent = value; return node;
  } };
  // Execute the shipped console logic, with only its bootstrap and ESM imports supplied by the fixture.
  const source = (await readFile(new URL('console.js', publicRoot), 'utf8')).replace(/^import .*;\n/gm, '')
    .replace(/^void loadSession\(\)\.catch.*\n/gm, '').replace(/^void refresh\.request\(\)\.then.*\n?/gm, '');
  const context = createContext({ document, sessionStorage: storage, fetch: fetchImpl, createConsolePrivateState,
    createRefreshCoordinator, diffLines, ...revision, crypto: { randomUUID }, console,
    setTimeout: () => 0, clearTimeout: () => {}, confirm: () => true });
  const api = runInContext(`${source}\n({state,applySession,loadSession,loadStudio,runControl,renderAccess})`, context);
  return { api, get, storage };
}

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
