import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CrewDb } from '../apps/server/src/store/db.js';
import { consoleEnabled, resolveConsolePort, startConsoleServer } from '../apps/server/src/web/console-server.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';
import { PreviewLeaseStore } from '../apps/server/src/preview/lease-store.js';

test('unauthenticated local console requires explicit opt-in', () => {
  assert.equal(consoleEnabled(undefined), false);
  assert.equal(consoleEnabled('0'), false);
  assert.equal(consoleEnabled('true'), false);
  assert.equal(consoleEnabled('1'), true);
});

test('resident console port is opt-in and rejects non-decimal or out-of-range configuration', () => {
  for (const enabled of [undefined, '0', 'true']) {
    assert.equal(resolveConsolePort(enabled, 'not-a-port'), undefined);
  }
  assert.equal(resolveConsolePort('1', undefined), 4870);
  for (const port of ['1024', '4880', '65535']) assert.equal(resolveConsolePort('1', port), Number(port));
  for (const port of ['', '0', '1023', '65536', '4880.0', '4.88e3', '0x1310', '+4880', '04880', ' 4880', '4880 ', '4880\n', '4880\r', 'NaN']) {
    assert.throws(() => resolveConsolePort('1', port), /CREWOS_CONSOLE_PORT_INVALID/);
  }
});

test('invalid enabled console port fails the resident entry before opening storage or validating Feishu credentials', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crewos-console-invalid-port-'));
  const dbPath = path.join(root, 'data/state.sqlite');
  try {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../apps/server/src/feishu-dev.js', import.meta.url))], {
      cwd: root, encoding: 'utf8', timeout: 10_000, maxBuffer: 100_000,
      env: { ...process.env, CREWOS_CONSOLE_ENABLED: '1', CREWOS_CONSOLE_PORT: '65536', CREWOS_DB_PATH: dbPath,
        FEISHU_APP_ID: '', FEISHU_APP_SECRET: '', FEISHU_TEST_CHAT_ID: '', FEISHU_TEST_CHAT_IDS: '' },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /CREWOS_CONSOLE_PORT_INVALID/);
    assert.doesNotMatch(result.stderr, /are required/);
    assert.equal(existsSync(dbPath), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('console isolates allowlisted chats and serves a read-only real database snapshot', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crewos-console-'));
  const db = new CrewDb(path.join(root, 'state.sqlite'));
  db.raw.prepare("INSERT INTO channels(chat_id,name,default_pack_id,created_at) VALUES ('chat-a','Alpha','mvp-fullstack-crew','now'),('chat-b','Beta','mvp-fullstack-crew','now')").run();
  const make = (chatId: string) => db.createProject({ title: `${chatId} project`, demand: 'test', chatId, rootId: `root-${chatId}`,
    ownerId: 'owner', packId: 'mvp-fullstack-crew', packVersion: '0.2.0', packHash: 'a'.repeat(64),
    entryNodeId: 'start', budgetLimitUsd: 2, stepLimitUsd: .4 });
  const a = make('chat-a');
  const b = make('chat-b');
  const a2 = db.createProject({ title: 'chat-a second project', demand: 'test', chatId: 'chat-a', rootId: 'root-chat-a-2',
    ownerId: 'owner', packId: 'mvp-fullstack-crew', packVersion: '0.2.0', packHash: 'a'.repeat(64),
    entryNodeId: 'start', budgetLimitUsd: 2, stepLimitUsd: .4 });
  const consoleServer = await startConsoleServer({ db, repoRoot: root, allowedChatIds: new Set(['chat-a']), port: 0 });
  try {
    const response = await fetch(`${consoleServer.address}/api/snapshot`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    assert.match(response.headers.get('content-security-policy') ?? '', /frame-src http:\/\/\*\.localhost:4871/);
    const snapshot = await response.json() as { channels: Array<{ chatId: string }>;
      projects: Array<{ id: string; code: string }>; seq: number };
    assert.deepEqual(snapshot.channels.map((item) => item.chatId), ['chat-a']);
    assert.deepEqual(new Set(snapshot.projects.map((item) => item.id)), new Set([a.id, a2.id]));
    assert.equal(snapshot.seq, 3);
    assert.deepEqual(new Set(snapshot.projects.map((item) => item.code)), new Set(['P-0001', 'P-0003']));
    for (const item of snapshot.projects) {
      const detailResponse = await fetch(`${consoleServer.address}/api/projects/${item.id}`);
      assert.equal(detailResponse.status, 200);
      const detail = await detailResponse.json() as { project: { id: string; code: string } };
      assert.equal(detail.project.code, item.code);
    }
    db.setProjectState(a.id, 'done', 'done');
    const leases = new PreviewLeaseStore(db);
    const lease = leases.begin(a.id, 'b'.repeat(64));
    leases.healthy(lease.lease_id);
    const active = await (await fetch(`${consoleServer.address}/api/projects/${a.id}`)).json() as
      { preview: { url: string; expiresAt: string } | null };
    assert.equal(active.preview?.url, `http://${lease.lease_id}.localhost:4871/`);
    db.setProjectState(a.id, 'done', 'stopped');
    const stopped = await (await fetch(`${consoleServer.address}/api/projects/${a.id}`)).json() as { preview: unknown };
    assert.equal(stopped.preview, null);
    assert.equal((await fetch(`${consoleServer.address}/api/projects/${b.id}`)).status, 404);
    assert.equal((await fetch(`${consoleServer.address}/api/snapshot`, { method: 'POST' })).status, 405);
    assert.equal((await fetch(`${consoleServer.address}/api/snapshot`, { headers: { Origin: 'https://other.example' } })).status, 403);
    const page = await (await fetch(consoleServer.address)).text();
    assert.match(page, /CrewOS · 全景指挥台/);
    assert.match(page, /id="preview"/);
    assert.match(page, /type="module" src="\/console\.js"/);
    const coordinatorAsset = await fetch(`${consoleServer.address}/refresh-coordinator.js`);
    assert.equal(coordinatorAsset.status, 200);
    assert.match(await coordinatorAsset.text(), /createRefreshCoordinator/);
    const selectionAsset = await fetch(`${consoleServer.address}/revision-selection.js`);
    assert.equal(selectionAsset.status, 200);
    assert.match(await selectionAsset.text(), /groupArtifactRevisions/);
  } finally { await consoleServer.close(); db.close(); await rm(root, { recursive: true, force: true }); }
});

test('SSE replays from seq and pushes new project events without an idle database poll', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crewos-console-stream-'));
  const db = new CrewDb(path.join(root, 'state.sqlite'));
  db.raw.prepare("INSERT INTO channels(chat_id,name,default_pack_id,created_at) VALUES ('chat-a','Alpha','mvp-fullstack-crew','now'),('chat-b','Beta','mvp-fullstack-crew','now')").run();
  const make = (chatId: string) => db.createProject({ title: chatId, demand: 'test', chatId, rootId: `root-${chatId}`,
    ownerId: 'owner', packId: 'mvp-fullstack-crew', packVersion: '0.2.0', packHash: 'a'.repeat(64),
    entryNodeId: 'start', budgetLimitUsd: 2, stepLimitUsd: .4 });
  const a = make('chat-a');
  const b = make('chat-b');
  const consoleServer = await startConsoleServer({ db, repoRoot: root, allowedChatIds: new Set(['chat-a']), port: 0 });
  const controller = new AbortController();
  try {
    const response = await fetch(`${consoleServer.address}/api/stream?sinceSeq=0`, { signal: controller.signal });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    let buffer = '';
    const next = async (needle: string) => {
      const deadline = Date.now() + 2000;
      while (!buffer.includes(needle)) {
        const remaining = deadline - Date.now();
        assert.ok(remaining > 0, `SSE did not deliver ${needle}`);
        const chunk = await Promise.race([
          reader.read(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE_TIMEOUT')), remaining)),
        ]);
        assert.equal(chunk.done, false);
        buffer += new TextDecoder().decode(chunk.value);
      }
    };
    await next(`"projectId":"${a.id}"`);
    assert.doesNotMatch(buffer, new RegExp(b.id));
    assert.equal((buffer.match(/event: project_event/g) ?? []).length, 1);
    buffer = '';
    db.emitEvent(b.id, 'private_event', {});
    db.emitEvent(a.id, 'step_completed', { nodeId: 'start' });
    await next('"kind":"step_completed"');
    assert.doesNotMatch(buffer, /private_event/);
    assert.match(buffer, /id: 4\n/);
    controller.abort();

    const replayController = new AbortController();
    const replay = await fetch(`${consoleServer.address}/api/stream?sinceSeq=0`, { signal: replayController.signal,
      headers: { 'Last-Event-ID': '2' } });
    const replayReader = replay.body!.getReader();
    const replayChunk = await replayReader.read();
    const text = new TextDecoder().decode(replayChunk.value);
    assert.match(text, /"kind":"step_completed"/);
    assert.doesNotMatch(text, /"kind":"project_created"/);
    replayController.abort();

    const badHeader = await fetch(`${consoleServer.address}/api/stream?sinceSeq=2`, { headers: { 'Last-Event-ID': 'bad' } });
    assert.equal(badHeader.status, 400);
  } finally { controller.abort(); await consoleServer.close(); db.close(); await rm(root, { recursive: true, force: true }); }
});

test('SSE pushes events committed by another process, such as the preview gateway', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crewos-console-external-'));
  const file = path.join(root, 'data', 'crewos.sqlite');
  const db = new CrewDb(file);
  db.raw.prepare("INSERT INTO channels(chat_id,name,default_pack_id,created_at) VALUES ('chat-a','Alpha','mvp-fullstack-crew','now')").run();
  const project = db.createProject({ title: 'external', demand: 'test', chatId: 'chat-a', rootId: 'root-a',
    ownerId: 'owner', packId: 'mvp-fullstack-crew', packVersion: '0.2.0', packHash: 'a'.repeat(64),
    entryNodeId: 'start', budgetLimitUsd: 2, stepLimitUsd: .4 });
  // A second connection stands in for the gateway process: its commits never call this connection's listeners.
  const gateway = new CrewDb(file);
  const consoleServer = await startConsoleServer({ db, repoRoot: root, allowedChatIds: new Set(['chat-a']), port: 0 });
  const controller = new AbortController();
  try {
    const response = await fetch(`${consoleServer.address}/api/stream`, { signal: controller.signal });
    const reader = response.body!.getReader();
    let buffer = '';
    const deadline = Date.now() + 3000;
    let emitted = false;
    while (!buffer.includes('"kind":"preview_lease_released"')) {
      const remaining = deadline - Date.now();
      assert.ok(remaining > 0, 'SSE did not deliver the external event');
      if (!emitted && buffer.includes('retry:')) { gateway.emitEvent(project.id, 'preview_lease_released', { reason: 'expired_or_stopped' }); emitted = true; }
      const chunk = await Promise.race([reader.read(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE_TIMEOUT')), remaining))]);
      assert.equal(chunk.done, false);
      buffer += new TextDecoder().decode(chunk.value);
    }
    assert.match(buffer, new RegExp(`"projectId":"${project.id}"`));
  } finally {
    controller.abort(); await consoleServer.close(); gateway.close(); db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('browser snapshot refreshes are coalesced and never render an older seq', async () => {
  const url = pathToFileURL(path.resolve('apps/server/src/web/public/refresh-coordinator.js')).href;
  const module = await import(url) as { createRefreshCoordinator: (
    load: () => Promise<{ seq: number }>, apply: (snapshot: { seq: number }) => Promise<void>,
  ) => { request: (seq?: number) => Promise<void>; shownSeq: () => number } };
  let releaseFirst!: (value: { seq: number }) => void;
  let calls = 0;
  const seen: number[] = [];
  const snapshots = [{ seq: 5 }, { seq: 3 }];
  const coordinator = module.createRefreshCoordinator(() => {
    calls++;
    if (calls === 1) return new Promise<{ seq: number }>((resolve) => { releaseFirst = resolve; });
    return Promise.resolve(snapshots.shift()!);
  }, async (snapshot) => { seen.push(snapshot.seq); });
  const first = coordinator.request();
  const second = coordinator.request(5);
  assert.equal(calls, 1, 'a burst must share the in-flight fetch');
  releaseFirst({ seq: 4 });
  await Promise.all([first, second]);
  assert.equal(calls, 2, 'one follow-up fetch catches the new event');
  assert.deepEqual(seen, [4, 5]);
  await coordinator.request(6);
  assert.equal(calls, 3);
  assert.deepEqual(seen, [4, 5], 'a stale response cannot overwrite the newer board');
  assert.equal(coordinator.shownSeq(), 5);
  await coordinator.request(4);
  assert.equal(calls, 3, 'replayed older event needs no full refresh');
});

test('lane occupancy is live and independent of persisted project event seq', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crewos-console-lanes-'));
  const db = new CrewDb(path.join(root, 'state.sqlite'));
  const lanes = new Lanes();
  const consoleServer = await startConsoleServer({ db, lanes, repoRoot: root, allowedChatIds: new Set(), port: 0 });
  const controller = new AbortController();
  try {
    const stream = await fetch(`${consoleServer.address}/api/stream?sinceSeq=0`, { signal: controller.signal });
    const reader = stream.body!.getReader();
    const initial = new TextDecoder().decode((await reader.read()).value);
    assert.match(initial, /event: lane_snapshot/);
    assert.match(initial, /"active":0/);
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const running = lanes.runInLane('standard', () => hold);
    const update = new TextDecoder().decode((await reader.read()).value);
    assert.match(update, /event: lane_snapshot/);
    assert.match(update, /"standard":\{"active":1/);
    const snapshot = await (await fetch(`${consoleServer.address}/api/snapshot`)).json() as
      { seq: number; lanes: { standard: { active: number; capacity: number } } };
    assert.equal(snapshot.seq, 0);
    assert.deepEqual(snapshot.lanes.standard, { active: 1, waiting: 0, capacity: 10 });
    release();
    await running;
    const final = new TextDecoder().decode((await reader.read()).value);
    assert.match(final, /"standard":\{"active":0/);
  } finally { controller.abort(); await consoleServer.close(); db.close(); await rm(root, { recursive: true, force: true }); }
});

test('verified revision comparison marks changed lines and bounds large files', async () => {
  const url = pathToFileURL(path.resolve('apps/server/src/web/public/revision-diff.js')).href;
  const module = await import(url) as { diffLines: (before: string, after: string) =>
    { kind: string; lines: Array<{ type: string; text: string }> } };
  const result = module.diffLines('标题\n旧内容\n结尾', '标题\n新内容\n结尾');
  assert.equal(result.kind, 'ok');
  assert.deepEqual(result.lines, [
    { type: 'equal', text: '标题' }, { type: 'removed', text: '旧内容' },
    { type: 'added', text: '新内容' }, { type: 'equal', text: '结尾' },
  ]);
  assert.equal(module.diffLines('x\n'.repeat(801), 'y').kind, 'too_large');
  assert.equal(module.diffLines('', 'x\n'.repeat(801)).kind, 'too_large', 'first-version view is bounded too');
  assert.deepEqual(module.diffLines('', '第一行').lines, [{ type: 'added', text: '第一行' }]);
  assert.deepEqual(module.diffLines('待删除', '').lines, [{ type: 'removed', text: '待删除' }],
    'deleting all content must not invent an added empty line');
  assert.deepEqual(module.diffLines('', '').lines, [], 'an empty revision has zero lines');
});

test('artifact revision selection supports nonadjacent and same-version comparison without crossing artifacts', async () => {
  const url = pathToFileURL(path.resolve('apps/server/src/web/public/revision-selection.js')).href;
  const module = await import(url) as {
    groupArtifactRevisions: (items: Array<{ artifact_id: string; version: number }>) =>
      Array<{ artifactId: string; revisions: Array<{ artifact_id: string; version: number }> }>;
    revisionPair: (group: { artifactId: string; revisions: Array<{ version: number }> }, base: number, target: number) =>
      { artifactId: string; baseVersion: number; targetVersion: number } | null;
  };
  const groups = module.groupArtifactRevisions([
    { artifact_id: 'scope_brief', version: 3 }, { artifact_id: 'qa_report', version: 1 },
    { artifact_id: 'scope_brief', version: 1 }, { artifact_id: 'scope_brief', version: 2 },
  ]);
  assert.deepEqual(groups.map((group) => [group.artifactId, group.revisions.map((item) => item.version)]),
    [['scope_brief', [1, 2, 3]], ['qa_report', [1]]]);
  assert.deepEqual(module.revisionPair(groups[0]!, 1, 3),
    { artifactId: 'scope_brief', baseVersion: 1, targetVersion: 3 });
  assert.deepEqual(module.revisionPair(groups[0]!, 3, 3),
    { artifactId: 'scope_brief', baseVersion: 3, targetVersion: 3 });
  assert.equal(module.revisionPair(groups[1]!, 1, 3), null, 'a version from another artifact is unavailable');
  assert.equal(module.revisionPair(groups[0]!, 0, 1), null);
});

test('snapshot selection clears a project whose channel disappeared even if its row remains', async () => {
  const url = pathToFileURL(path.resolve('apps/server/src/web/public/revision-selection.js')).href;
  const module = await import(url) as { reconcileVisibleSelection: (snapshot: {
    channels: Array<{ chatId: string }>; projects: Array<{ id: string; chatId: string }>;
  }, chatId: string | null, projectId: string | null) => { chatId: string | null; projectId: string | null } };
  const both = { channels: [{ chatId: 'chat-a' }, { chatId: 'chat-b' }],
    projects: [{ id: 'project-a', chatId: 'chat-a' }, { id: 'project-b', chatId: 'chat-b' }] };
  assert.deepEqual(module.reconcileVisibleSelection(both, 'chat-b', 'project-b'),
    { chatId: 'chat-b', projectId: 'project-b' });
  const removedChannel = { ...both, channels: [{ chatId: 'chat-a' }] };
  assert.deepEqual(module.reconcileVisibleSelection(removedChannel, 'chat-b', 'project-b'),
    { chatId: 'chat-a', projectId: null }, 'the old project must not appear beneath the newly selected channel');
  assert.deepEqual(module.reconcileVisibleSelection(removedChannel, 'chat-a', 'project-b'),
    { chatId: 'chat-a', projectId: null }, 'a project from another channel is not the selected detail');
  assert.deepEqual(module.reconcileVisibleSelection({ ...both, channels: [] }, 'chat-b', 'project-b'),
    { chatId: null, projectId: null });
});

test('revision view keeps an open comparison and draft selectors across unrelated SSE refreshes', async () => {
  const url = pathToFileURL(path.resolve('apps/server/src/web/public/revision-selection.js')).href;
  const module = await import(url) as { createRevisionViewState: () => {
    reset: () => void;
    shouldRender: (detail: unknown) => boolean;
    select: (projectId: string, pair: { artifactId: string; baseVersion: number; targetVersion: number }) => number;
    isCurrent: (ticket: number) => boolean;
    selection: { projectId: string; artifactId: string; baseVersion: number; targetVersion: number } | null;
  } };
  const view = module.createRevisionViewState();
  const detail = { project: { id: 'project-a', status: 'running', spentUsd: 0 },
    artifacts: [
      { artifact_id: 'scope_brief', version: 1, rel_path: 'scope.md', content_sha256: 'a'.repeat(64) },
      { artifact_id: 'scope_brief', version: 2, rel_path: 'scope.md', content_sha256: 'b'.repeat(64) },
    ], documents: [{ artifact_id: 'scope_brief', feishu_doc_id: 'doc-a', last_synced_ver: 2 }] };
  assert.equal(view.shouldRender(detail), true, 'first detail needs controls');
  const staleReading = view.select('project-a', { artifactId: 'scope_brief', baseVersion: 1, targetVersion: 1 });
  const reading = view.select('project-a', { artifactId: 'scope_brief', baseVersion: 1, targetVersion: 2 });
  assert.equal(view.isCurrent(staleReading), false, 'changing the compared version invalidates the old response');
  assert.equal(view.isCurrent(reading), true);
  const sseDetail = structuredClone(detail);
  sseDetail.project.status = 'waiting_gate';
  sseDetail.project.spentUsd = 0.12;
  sseDetail.documents[0]!.last_synced_ver = 3;
  sseDetail.artifacts.reverse();
  assert.equal(view.shouldRender(sseDetail), false,
    'unchanged revision metadata must leave the DOM and in-progress select values intact');
  assert.equal(view.isCurrent(reading), true, 'unrelated SSE must not discard the snapshot response');
  assert.deepEqual(view.selection, { projectId: 'project-a', artifactId: 'scope_brief', baseVersion: 1, targetVersion: 2 });

  const published = structuredClone(sseDetail);
  published.artifacts.push({ artifact_id: 'scope_brief', version: 3, rel_path: 'scope.md', content_sha256: 'c'.repeat(64) });
  assert.equal(view.shouldRender(published), true, 'new version rebuilds the controls');
  assert.equal(view.isCurrent(reading), false, 'new version invalidates an older response');
  assert.deepEqual(view.selection, { projectId: 'project-a', artifactId: 'scope_brief', baseVersion: 1, targetVersion: 2 },
    'a still available comparison remains selected after publication');
  const reread = view.select('project-a', { artifactId: 'scope_brief', baseVersion: 1, targetVersion: 2 });
  assert.equal(view.isCurrent(reread), true);
  view.reset();
  assert.equal(view.isCurrent(reread), false, 'switching projects invalidates the old response');
  assert.equal(view.selection, null, 'switching projects clears the old comparison');
  assert.equal(view.shouldRender({ ...detail, project: { ...detail.project, id: 'project-b' } }), true);
});
