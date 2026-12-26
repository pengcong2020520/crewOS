import assert from 'node:assert/strict';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CrewDb } from '../apps/server/src/store/db.js';
import { startConsoleServer } from '../apps/server/src/web/console-server.js';
import { ConsoleSessions, type ConsoleActor, type ConsoleCommand } from '../apps/server/src/web/console-sessions.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';

async function setup(options: { failControl?: boolean; withControls?: boolean } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crewos-web-controls-'));
  const db = new CrewDb(path.join(root, 'data/state.sqlite'));
  db.raw.prepare(`INSERT INTO channels(chat_id,name,default_pack_id,created_at)
    VALUES ('chat-a','Alpha','mvp-brief-spec-crew','now'),('chat-b','Beta','private-pack','now')`).run();
  const make = (chatId: string, ownerId: string, rootId: string) => db.createProject({ title: '合成项目', demand: 'test',
    chatId, rootId, ownerId, packId: 'mvp-brief-spec-crew', packVersion: '0.1.0', packHash: 'a'.repeat(64),
    entryNodeId: 'start', budgetLimitUsd: 2, stepLimitUsd: .4 });
  const own = make('chat-a', 'owner', 'one'), other = make('chat-a', 'other', 'two'), foreign = make('chat-b', 'owner', 'three');
  const sessions = new ConsoleSessions(new Set(['chat-a', 'chat-b']));
  const calls: Array<{ actor: ConsoleActor; command: ConsoleCommand }> = [];
  const server = await startConsoleServer({ db, repoRoot: root, allowedChatIds: new Set(['chat-a', 'chat-b']),
    port: 0, sessions, ...(options.withControls === false ? {} : { executeControl: async (actor: ConsoleActor, command: ConsoleCommand) => {
      calls.push({ actor, command });
      if (options.failControl) throw new Error('possibly applied before transport failed');
      return { ok: true, message: '已核对' };
    } }) });
  const post = (url: string, body: unknown, extra: Record<string, string> = {}) => fetch(`${server.address}${url}`, {
    method: 'POST', headers: { Origin: server.address, 'content-type': 'application/json', ...extra }, body: JSON.stringify(body) });
  const pair = async () => {
    const response = await post('/api/pairing', {});
    const pending = await response.json() as { code: string; pollToken: string };
    assert.equal((await post('/api/pairing/exchange', { pollToken: pending.pollToken })).status, 202);
    assert.equal(sessions.authorize(pending.code, { actorUnionId: 'owner', chatId: 'chat-a' }), true);
    const exchanged = await post('/api/pairing/exchange', { pollToken: pending.pollToken });
    const cookie = exchanged.headers.get('set-cookie')!;
    assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Strict/); assert.match(cookie, /Max-Age=/);
    const value = await exchanged.json() as { csrf: string; sessionToken?: string; actorUnionId?: string };
    assert.equal(value.sessionToken, undefined); assert.equal(value.actorUnionId, undefined);
    return { Cookie: cookie.split(';')[0]!, 'x-csrf-token': value.csrf };
  };
  return { root, db, own, other, foreign, sessions, calls, server, post, pair,
    close: async () => { await server.close(); db.close(); await rm(root, { recursive: true, force: true }); } };
}

test('console control requires private pairing, same Origin, CSRF and project ownership', async () => {
  const state = await setup();
  const command = { action: 'stop', projectId: state.own.id, requestId: 'request-0001' };
  try {
    assert.equal((await state.post('/api/control', command)).status, 401);
    const browser = await (await state.post('/api/pairing', {})).json() as { code: string; pollToken: string };
    assert.equal((await state.post('/api/pairing/authorize', { code: browser.code, actorUnionId: 'owner', chatId: 'chat-a' })).status, 401);
    assert.equal((await state.post('/api/pairing/exchange', { pollToken: browser.code })).status, 400);
    assert.equal((await state.post('/api/pairing/exchange', { pollToken: browser.pollToken })).status, 202);
    const auth = await state.pair();
    const anonymous = await (await fetch(`${state.server.address}/api/session`)).json() as Record<string, unknown>;
    assert.equal(anonymous.identityDigest, undefined); assert.equal(anonymous.csrf, undefined);
    assert.equal((await state.post('/api/control', command, { Cookie: auth.Cookie })).status, 403);
    assert.equal((await state.post('/api/control', command, { ...auth, Origin: 'https://hostile.example' })).status, 403);
    assert.equal((await fetch(`${state.server.address}/api/control`, { method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(command) })).status, 403);
    assert.equal((await state.post('/api/control', { ...command, actorUnionId: 'other' }, auth)).status, 400);
    assert.equal((await state.post('/api/control', { ...command, projectId: state.other.id }, auth)).status, 403);
    assert.equal((await state.post('/api/control', { ...command, projectId: state.foreign.id }, auth)).status, 404);
    assert.equal(state.calls.length, 0);
    assert.equal((await state.post('/api/control', command, auth)).status, 200);
    assert.deepEqual(state.calls[0], { actor: { actorUnionId: 'owner', chatId: 'chat-a' }, command });
    assert.equal((await state.post('/api/control', { action: 'budget', projectId: state.other.id, requestId: 'request-0002' }, auth)).status, 200);
    assert.equal((await state.post('/api/control', { action: 'budget_raise', projectId: state.own.id, requestId: 'request-0003',
      stepCents: -1, totalCents: 250 }, auth)).status, 400);
    assert.equal((await state.post('/api/logout', {}, auth)).status, 200);
    assert.equal((await state.post('/api/control', command, auth)).status, 401);
  } finally { await state.close(); }
});

test('non-default console port preserves exact Host, Origin and CSRF requirements', async () => {
  const state = await setup();
  try {
    const port = Number(new URL(state.server.address).port);
    assert.notEqual(port, 4870);
    assert.equal((state.server.server.address() as { address: string }).address, '127.0.0.1');
    const auth = await state.pair();
    const command = { action: 'budget', projectId: state.own.id, requestId: 'custom-port-0001' };
    assert.equal((await state.post('/api/control', command, { ...auth, Origin: 'http://127.0.0.1:4870' })).status, 403);
    // Native HTTP preserves an explicit Host header; fetch rewrites it from the URL.
    const wrongHostStatus = await new Promise<number>((resolve, reject) => {
      const req = request(new URL('/api/control', state.server.address), { method: 'POST', headers: {
        ...auth, Origin: state.server.address, Host: '127.0.0.1:4870', 'content-type': 'application/json',
      } }, response => { response.resume(); response.once('end', () => resolve(response.statusCode ?? 0)); });
      req.once('error', reject);
      req.end(JSON.stringify(command));
    });
    assert.equal(wrongHostStatus, 403);
    assert.equal((await state.post('/api/control', command, { ...auth, 'x-csrf-token': 'wrong-token' })).status, 403);
    assert.equal(state.calls.length, 0);
    assert.equal((await state.post('/api/control', command, auth)).status, 200);
    assert.equal(state.calls.length, 1);
    assert.deepEqual(state.calls[0]?.actor, { actorUnionId: 'owner', chatId: 'chat-a' });
  } finally { await state.close(); }
});

test('preview release uses the existing paired owner, CSRF and strict lease-bound control envelope', async () => {
  const state = await setup();
  const command = { action: 'preview_stop', projectId: state.own.id, leaseId: state.own.id, requestId: 'preview-stop-web-0001' };
  try {
    assert.equal((await state.post('/api/control', command)).status, 401);
    const auth = await state.pair();
    assert.equal((await state.post('/api/control', command, { Cookie: auth.Cookie })).status, 403);
    assert.equal((await state.post('/api/control', { ...command, projectId: state.other.id }, auth)).status, 403);
    assert.equal((await state.post('/api/control', { ...command, projectId: state.foreign.id }, auth)).status, 404);
    assert.equal((await state.post('/api/control', { ...command, leaseId: 'bad-lease' }, auth)).status, 400);
    assert.equal((await state.post('/api/control', { ...command, actorUnionId: 'owner' }, auth)).status, 400);
    assert.equal((await state.post('/api/control', command, auth)).status, 200);
    assert.deepEqual(state.calls, [{ actor: { actorUnionId: 'owner', chatId: 'chat-a' }, command }]);
  } finally { await state.close(); }
});

test('console rejects unknown commands, actor spoofing and malformed bodies without executing', async () => {
  const state = await setup();
  try {
    const auth = await state.pair();
    for (const body of [{ action: 'exec', requestId: 'request-0001' },
      { action: 'channel_config', requestId: 'request-0001', defaultPackId: '../outside', defaultBudgetCents: 200, stepBudgetCents: 40,
        expectedConfigHash: 'a'.repeat(64) }, { action: 'stop', projectId: state.own.id, requestId: 'request-0001', chatId: 'chat-b' },
      { action: 'budget_raise', projectId: state.own.id, requestId: 'request-0001', stepCents: 201, totalCents: 1000 },
      { action: 'channel_config', requestId: 'request-0001', defaultPackId: 'mvp-brief-spec-crew', defaultBudgetCents: 200,
        stepBudgetCents: 40, expectedConfigHash: 'a'.repeat(64), context: 'x'.repeat(1001) }]) {
      assert.equal((await state.post('/api/control', body, auth)).status, 400);
    }
    assert.equal((await fetch(`${state.server.address}/api/control`, { method: 'POST',
      headers: { Origin: state.server.address, ...auth, 'content-type': 'application/json' }, body: '{broken' })).status, 400);
    assert.equal((await state.post('/api/control', { action: 'status', projectId: state.own.id, requestId: 'request-0001' },
      { ...auth, Cookie: `${auth.Cookie}; ${auth.Cookie}` })).status, 401);
    assert.equal(state.calls.length, 0);
    const info = await (await fetch(`${state.server.address}/api/session`, { headers: { Cookie: auth.Cookie } })).json() as { paired: boolean; csrf: string; identityDigest: string };
    assert.equal(info.paired, true); assert.equal(info.csrf, auth['x-csrf-token']);
    assert.match(info.identityDigest, /^[a-f0-9]{64}$/); assert.notEqual(info.identityDigest, info.csrf);
  } finally { await state.close(); }
});

test('channel context is disclosed only to its paired chat and mutations use the session actor', async () => {
  const state = await setup();
  try {
    state.db.raw.prepare('UPDATE channels SET channel_context=? WHERE chat_id=?').run('Alpha private context', 'chat-a');
    state.db.raw.prepare('UPDATE channels SET channel_context=? WHERE chat_id=?').run('Beta private context', 'chat-b');
    assert.equal((await fetch(state.server.address + '/api/snapshot')).status, 401);
    const auth = await state.pair();
    const paired = await (await fetch(`${state.server.address}/api/snapshot`, { headers: { Cookie: auth.Cookie } })).json() as {
      channels: Array<{ chatId: string; context: string; configHash: string }> };
    assert.equal(paired.channels.find((item) => item.chatId === 'chat-a')!.context, 'Alpha private context');
    assert.deepEqual(paired.channels.map(item => item.chatId), ['chat-a']);
    const command = { action: 'channel_config', requestId: 'config-request-0001', defaultPackId: 'mvp-brief-spec-crew',
      defaultBudgetCents: 200, stepBudgetCents: 40, context: 'safe new context',
      expectedConfigHash: paired.channels.find((item) => item.chatId === 'chat-a')!.configHash };
    assert.equal((await state.post('/api/control', { ...command, chatId: 'chat-b' }, auth)).status, 400);
    assert.equal((await state.post('/api/control', command, auth)).status, 200);
    assert.deepEqual(state.calls, [{ actor: { actorUnionId: 'owner', chatId: 'chat-a' }, command }]);
  } finally { await state.close(); }
});

test('uncertain control errors preserve the request id and unavailable controls never execute', async () => {
  const state = await setup({ failControl: true });
  try {
    const auth = await state.pair();
    const command = { action: 'stop', projectId: state.own.id, requestId: 'uncertain-request-0001' };
    const response = await state.post('/api/control', command, auth);
    assert.equal(response.status, 503);
    const result = await response.json() as { uncertain: boolean; requestId: string; message: string };
    assert.equal(result.uncertain, true); assert.equal(result.requestId, command.requestId);
    assert.doesNotMatch(result.message, /possibly applied|transport failed/);
    assert.equal(state.calls.length, 1);
  } finally { await state.close(); }
  const readOnly = await setup({ withControls: false });
  try {
    const auth = await readOnly.pair();
    assert.equal((await readOnly.post('/api/control', { action: 'stop', projectId: readOnly.own.id,
      requestId: 'unavailable-0001' }, auth)).status, 503);
    assert.equal(readOnly.calls.length, 0);
  } finally { await readOnly.close(); }
});

test('studio returns only registered bound snapshots and safe role/eval data, never arbitrary paths or drafts', async () => {
  const state = await setup();
  try {
    const source = path.join(state.root, 'source');
    await cp(path.join(process.cwd(), 'crews/mvp-brief-spec-crew'), source, { recursive: true });
    const keys = ['api_key', 'app_secret', 'access_token', 'private_key'];
    const jsonSecrets = Object.fromEntries(keys.map((key, index) => [key, `SYNTHETIC_JSON_SECRET_${index}_123456789`]));
    const yamlSecrets = keys.map((key, index) => `${key}: SYNTHETIC_YAML_SECRET_${index}_123456789`);
    await writeFile(path.join(source, 'roles/coordinator/wiki/test-note.md'), ['public method',
      'api_key: syntheticsecret123456789', JSON.stringify(jsonSecrets), ...yamlSecrets, // privacy-check: allow credential synthetic fixture
      '-----BEGIN PRIVATE KEY-----\nSYNTHETIC_PEM_SECRET_123456789\n-----END PRIVATE KEY-----'].join('\n')); // privacy-check: allow private-key synthetic fixture
    await writeFile(path.join(source, 'roles/coordinator/wiki/huge-note.md'), 'large wiki ' + 'x'.repeat(20_000) + 'OUTSIDE_PREVIEW_LIMIT');
    const pack = await loadCrewPack(source), hash = await hashPack(source);
    const target = path.join(state.root, 'data/pack-snapshots', hash);
    await cp(source, target, { recursive: true });
    const insert = state.db.raw.prepare(`INSERT INTO crew_packs
      (pack_id,version,pack_hash,storage_dir,manifest_json,anti_hollow_passed,eval_passed,eval_report_json,status)
      VALUES(?,?,?,?,?,1,0,?,'canary')`);
    insert.run(pack.manifest.id, pack.manifest.version, hash, target, JSON.stringify(pack.manifest),
      JSON.stringify({ total: 6, passed: 5, providerApiKey: 'must-never-return-secret' }));
    insert.run('private-pack', '1', 'b'.repeat(64), '/outside/draft', '{}', '{}');
    assert.equal((await fetch(`${state.server.address}/api/studio`)).status, 401);
    const auth = await state.pair();
    const response = await fetch(`${state.server.address}/api/studio?path=/etc/passwd&chatId=chat-b`, { headers: { Cookie: auth.Cookie } });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /public method/); assert.match(text, /已隐藏/);
    assert.doesNotMatch(text, /syntheticsecret123456789|must-never-return-secret|\/outside\/draft|private-pack/);
    assert.doesNotMatch(text, /SYNTHETIC_(?:JSON|YAML|PEM)_SECRET|BEGIN PRIVATE KEY|END PRIVATE KEY|OUTSIDE_PREVIEW_LIMIT/);
    const result = JSON.parse(text) as { packs: Array<{ id: string; roles: Array<{ wiki: Array<{ path: string; content: string }> }>;
      workflow: unknown[]; release: { evalPassed: boolean } }>; editing: { enabled: boolean } };
    assert.equal(result.packs.length, 1); assert.ok(result.packs[0]!.roles.length > 0);
    assert.ok(result.packs[0]!.workflow.length > 0); assert.equal(result.packs[0]!.release.evalPassed, false);
    assert.equal(result.editing.enabled, false);
    const huge = result.packs[0]!.roles.flatMap(role => role.wiki).find(page => page.path.endsWith('huge-note.md'))!;
    assert.ok(huge.content.startsWith('large wiki')); assert.ok(huge.content.length <= 4000);
    await writeFile(path.join(target, 'roles/coordinator/wiki/test-note.md'), 'tampered snapshot content');
    const changed = await (await fetch(`${state.server.address}/api/studio`, { headers: { Cookie: auth.Cookie } })).text();
    assert.match(changed, /快照缺失或校验不符/);
    assert.doesNotMatch(changed, /tampered snapshot content|public method/);
    const originalResolve = state.sessions.resolve.bind(state.sessions);
    state.sessions.resolve = token => {
      const current = originalResolve(token);
      if (current) queueMicrotask(() => state.sessions.revoke(token));
      return current;
    };
    const revoked = await fetch(`${state.server.address}/api/studio`, { headers: { Cookie: auth.Cookie } });
    assert.equal(revoked.status, 401, 'A session revoked during snapshot I/O cannot receive its private response');
    assert.deepEqual(await revoked.json(), { error: 'PAIRING_REQUIRED' });
  } finally { await state.close(); }
});

test('all project reads and SSE replay require a live session for the selected chat', async () => {
  const state = await setup();
  const abort = new AbortController();
  const fetchPath = (part: string, headers?: Record<string, string>) =>
    fetch(state.server.address + part, { headers, signal: abort.signal });
  try {
    const own = '/api/projects/' + state.own.id;
    const foreign = '/api/projects/' + state.foreign.id;
    for (const url of ['/api/snapshot', '/api/stream', own, own + '/artifacts/brief/revisions/1']) {
      const res = await fetchPath(url);
      assert.equal(res.status, 401);
      assert.deepEqual(await res.json(), { error: 'PAIRING_REQUIRED' });
    }
    const auth = await state.pair();
    const snapshot = await (await fetchPath('/api/snapshot', auth)).json() as { projects: { id: string }[] };
    assert.deepEqual(new Set(snapshot.projects.map(row => row.id)), new Set([state.own.id, state.other.id]));
    assert.equal((await fetchPath(own, auth)).status, 200);
    for (const url of [foreign, foreign + '/artifacts/brief/revisions/1']) {
      assert.equal((await fetchPath(url, auth)).status, 404);
    }
    state.db.emitEvent(state.foreign.id, 'foreign-replay', {});
    state.db.emitEvent(state.own.id, 'own-replay', {});
    const stream = await fetchPath('/api/stream?sinceSeq=0', auth);
    const reader = stream.body!.getReader();
    const timer = setTimeout(() => abort.abort(), 5000);
    let data = '';
    try {
      while (!data.includes('own-replay')) {
        const row = await reader.read(); assert.equal(row.done, false);
        data += new TextDecoder().decode(row.value);
      }
      assert.equal((await state.post('/api/logout', {}, auth)).status, 200);
      state.db.emitEvent(state.own.id, 'after-logout', {});
      for (;;) {
        const row = await reader.read();
        if (row.done) break;
        data += new TextDecoder().decode(row.value);
      }
    } finally { clearTimeout(timer); }
    assert.doesNotMatch(data, /foreign-replay|after-logout/);
    assert.ok(!data.includes(state.foreign.id));
    assert.equal((await fetchPath(own, auth)).status, 401);
  } finally { abort.abort(); await state.close(); }
});

test('the oldest unanswered pairing is replaceable, approved pairings and live sessions are retained', () => {
  const sessions = new ConsoleSessions(new Set(['chat-a']), { capacity: 2 });
  const actor = { actorUnionId: 'owner', chatId: 'chat-a' };
  const approved = sessions.beginPairing();
  assert.ok(sessions.authorize(approved.code, actor));
  const pending = sessions.beginPairing();
  const next = sessions.beginPairing();
  assert.equal(sessions.exchange(pending.pollToken).status, 'invalid');
  assert.ok(sessions.authorize(next.code, actor));
  assert.throws(() => sessions.beginPairing(), /CONSOLE_PAIRING_LIMIT/);
  const paired = sessions.exchange(approved.pollToken);
  assert.equal(paired.status, 'authorized');
  sessions.beginPairing(); sessions.beginPairing();
  assert.equal(sessions.exchange(next.pollToken).status, 'authorized');
  assert.equal(sessions.resolve(paired.sessionToken)?.chatId, actor.chatId);
});

test('loopback pairing throttles new requests without trusting forwarded IP headers', async () => {
  const state = await setup();
  try {
    for (let i = 0; i < 8; i++) {
      assert.equal((await state.post('/api/pairing', {}, { 'X-Forwarded-For': '192.0.2.' + (i + 1) })).status, 201);
    }
    const denied = await state.post('/api/pairing', {});
    assert.equal(denied.status, 429);
    assert.equal(denied.headers.get('retry-after'), '30');
    assert.deepEqual(await denied.json(), { error: 'PAIRING_LIMIT' });
  } finally { await state.close(); }
});
