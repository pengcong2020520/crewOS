import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { test } from 'node:test';
import { CrewDb } from '../apps/server/src/store/db.js';
import { startConsoleServer } from '../apps/server/src/web/console-server.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';

test('console isolates allowlisted chats and serves a read-only real database snapshot', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crewos-console-'));
  const db = new CrewDb(path.join(root, 'state.sqlite'));
  db.raw.prepare("INSERT INTO channels(chat_id,name,default_pack_id,created_at) VALUES ('chat-a','Alpha','mvp-fullstack-crew','now'),('chat-b','Beta','mvp-fullstack-crew','now')").run();
  const make = (chatId: string) => db.createProject({ title: `${chatId} project`, demand: 'test', chatId, rootId: `root-${chatId}`,
    ownerId: 'owner', packId: 'mvp-fullstack-crew', packVersion: '0.2.0', packHash: 'a'.repeat(64),
    entryNodeId: 'start', budgetLimitUsd: 2, stepLimitUsd: .4 });
  const a = make('chat-a');
  const b = make('chat-b');
  const consoleServer = await startConsoleServer({ db, repoRoot: root, allowedChatIds: new Set(['chat-a']), port: 0 });
  try {
    const response = await fetch(`${consoleServer.address}/api/snapshot`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    const snapshot = await response.json() as { channels: Array<{ chatId: string }>; projects: Array<{ id: string }>; seq: number };
    assert.deepEqual(snapshot.channels.map((item) => item.chatId), ['chat-a']);
    assert.deepEqual(snapshot.projects.map((item) => item.id), [a.id]);
    assert.equal(snapshot.seq, 2);
    assert.equal((await fetch(`${consoleServer.address}/api/projects/${a.id}`)).status, 200);
    assert.equal((await fetch(`${consoleServer.address}/api/projects/${b.id}`)).status, 404);
    assert.equal((await fetch(`${consoleServer.address}/api/snapshot`, { method: 'POST' })).status, 405);
    assert.equal((await fetch(`${consoleServer.address}/api/snapshot`, { headers: { Origin: 'https://other.example' } })).status, 403);
    assert.match(await (await fetch(consoleServer.address)).text(), /CrewOS · 全景指挥台/);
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
    const replay = await fetch(`${consoleServer.address}/api/stream`, { signal: replayController.signal, headers: { 'Last-Event-ID': '2' } });
    const replayReader = replay.body!.getReader();
    const replayChunk = await replayReader.read();
    const text = new TextDecoder().decode(replayChunk.value);
    assert.match(text, /"kind":"step_completed"/);
    assert.doesNotMatch(text, /"kind":"project_created"/);
    replayController.abort();
  } finally { controller.abort(); await consoleServer.close(); db.close(); await rm(root, { recursive: true, force: true }); }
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
