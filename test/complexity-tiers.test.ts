import assert from 'node:assert/strict';
import { test } from 'node:test';
import { durablePiMockExecutor } from './helpers/offline-pi.js';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { CrewDb } from '../apps/server/src/store/db.js';
import { WorkflowRunner, type DeliveryDocSink, type RoleExecutor } from '../apps/server/src/engine/workflow.js';
import type { NodeSandbox, SandboxResult } from '../apps/server/src/sandbox/docker-node.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { readFunctionalEvidence, evaluateFunctionalEvidence } from '../apps/server/src/eval/functional-baseline.js';
import { evaluateTier, summarizeTiers, type Tier } from '../apps/server/src/eval/complexity-tiers.js';
import { runDeliveryAcceptance, trustedLocalFixtureMode,
  type AcceptanceSpec } from '../apps/server/src/eval/delivery-acceptance.js';

const roleByNode: Record<string, string> = {
  clarify_scope: 'coordinator', design_contract: 'spec-architect', implement_app: 'fullstack-builder',
  independent_audit: 'qa-security-auditor', compose_delivery_doc: 'docs-growth-specialist',
};
const scope = '# 范围确认书\n## 核心目标\n交付合成应用\n## 输入清单\n- 需求\n## 默认假设\nNode 24 本地服务\n'
  + '## 明确不做\n不做外部集成\n## 验收标准\n行为可执行';
const questions = JSON.stringify([{ id: 'delivery', question: '交付形态？', reason: '决定范围。',
  options: [{ key: 'A', label: '静态' }, { key: 'B', label: '带后端' }], default_option: 'B' }]);
const spec = '# 契约\n```ts\nconst Input = z.object({name:z.string()});\n```\n```mermaid\nflowchart LR\n A-->B\n```\n'
  + 'Given/When/Then x5';
const doc1 = '# 交付说明\n## 结论\n一版\n```mermaid\nflowchart LR\nA-->B\n```\n';
const doc2 = '# 交付说明\n## 结论\n二版修订\n```mermaid\nflowchart LR\nA-->B\n```\n';

const simpleServer = String.raw`
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export function createServer() {
  const send = (res, status, type, body) => { res.writeHead(status, { 'content-type': type }); res.end(body); };
  return http.createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/') {
        send(res, 200, 'text/html; charset=utf-8', await readFile(new URL('./public/index.html', import.meta.url), 'utf8'));
        return;
      }
      if (req.method === 'GET' && req.url === '/api/status') {
        send(res, 200, 'application/json', JSON.stringify({ ok: true, service: 'status-board' }));
        return;
      }
      send(res, 404, 'application/json', JSON.stringify({ error: 'not_found' }));
    } catch { send(res, 500, 'application/json', JSON.stringify({ error: 'internal' })); }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '127.0.0.1';
  createServer().listen(port, host);
}
`;
const simpleHtml = '<!doctype html><html><body><h1 id="app-title">Status board</h1></body></html>';
const simpleTests = String.raw`
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../app/server.mjs';
const base = 'http://127.0.0.1:';
async function boot() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return { port, close: () => new Promise((resolve) => server.close(resolve)) };
}
test('serves the page', async () => { const ctx = await boot(); try { assert.equal((await fetch(base + ctx.port + '/')).status, 200); } finally { await ctx.close(); } });
test('renders the title element', async () => { const ctx = await boot(); try { assert.match(await (await fetch(base + ctx.port + '/')).text(), /id="app-title"/); } finally { await ctx.close(); } });
test('reports ok', async () => { const ctx = await boot(); try { assert.equal((await (await fetch(base + ctx.port + '/api/status')).json()).ok, true); } finally { await ctx.close(); } });
test('reports the service name', async () => { const ctx = await boot(); try { assert.equal((await (await fetch(base + ctx.port + '/api/status')).json()).service, 'status-board'); } finally { await ctx.close(); } });
test('serves json content type', async () => { const ctx = await boot(); try { assert.match((await fetch(base + ctx.port + '/api/status')).headers.get('content-type'), /application\/json/); } finally { await ctx.close(); } });
test('returns 404 for unknown paths', async () => { const ctx = await boot(); try { assert.equal((await fetch(base + ctx.port + '/nope')).status, 404); } finally { await ctx.close(); } });
test('returns 404 for unknown api', async () => { const ctx = await boot(); try { assert.equal((await fetch(base + ctx.port + '/api/nope')).status, 404); } finally { await ctx.close(); } });
test('is stable across repeated reads', async () => { const ctx = await boot(); try { assert.equal((await fetch(base + ctx.port + '/api/status')).status, 200); assert.equal((await fetch(base + ctx.port + '/api/status')).status, 200); } finally { await ctx.close(); } });
`;

const guestbookServer = String.raw`
import http from 'node:http';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

export function createServer(options = {}) {
  const dataDir = options.dataDir ?? process.env.CREWOS_DATA_DIR ?? 'app/data';
  const ownerToken = options.ownerToken ?? process.env.OWNER_TOKEN ?? 'owner-secret';
  const file = path.join(dataDir, 'entries.json');
  async function readAll() {
    try { const parsed = JSON.parse(await readFile(file, 'utf8')); return Array.isArray(parsed) ? parsed : []; }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }
  async function writeAll(rows) {
    await mkdir(dataDir, { recursive: true });
    const temp = file + '.tmp-' + process.pid + '-' + Math.random().toString(16).slice(2);
    await writeFile(temp, JSON.stringify(rows), 'utf8');
    await rename(temp, file);
  }
  const send = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  return http.createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(await readFile(new URL('./public/index.html', import.meta.url), 'utf8'));
        return;
      }
      if (req.method === 'GET' && req.url === '/api/entries') { send(res, 200, { entries: await readAll() }); return; }
      if (req.method === 'POST' && req.url === '/api/entries') {
        let body = '';
        for await (const chunk of req) { body += chunk; if (body.length > 10000) { send(res, 413, { error: 'too_large' }); return; } }
        let input;
        try { input = JSON.parse(body || '{}'); } catch { send(res, 400, { error: 'invalid_json' }); return; }
        const name = typeof input.name === 'string' ? input.name.trim() : '';
        const message = typeof input.message === 'string' ? input.message.trim() : '';
        if (!name || !message) { send(res, 400, { error: 'missing_field' }); return; }
        if (name.length > 40 || message.length > 500) { send(res, 400, { error: 'too_long' }); return; }
        const rows = await readAll();
        const key = req.headers['idempotency-key'];
        if (typeof key === 'string' && rows.some((row) => row.key === key)) { send(res, 200, { duplicate: true }); return; }
        rows.push({ id: rows.length + 1, name, message, key: typeof key === 'string' ? key : null });
        await writeAll(rows);
        send(res, 201, { ok: true, id: rows.length });
        return;
      }
      if (req.method === 'DELETE' && req.url === '/api/entries') {
        if (req.headers['x-owner-token'] !== ownerToken) { send(res, 403, { error: 'forbidden' }); return; }
        await writeAll([]);
        send(res, 200, { ok: true });
        return;
      }
      send(res, 404, { error: 'not_found' });
    } catch { send(res, 500, { error: 'internal' }); }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '127.0.0.1';
  createServer().listen(port, host);
}
`;
const guestbookHtml = '<!doctype html><html><body><form id="entry-form"><input name="name"><input name="message">'
  + '<button type="submit">提交</button></form><ul id="entries"></ul></body></html>';
const guestbookTests = String.raw`
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from '../app/server.mjs';
const base = 'http://127.0.0.1:';
async function boot(options = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'gb-'));
  const server = createServer({ dataDir: dir, ownerToken: 'secret', ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { dir, port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}
function post(port, body, headers = {}) {
  return fetch(base + port + '/api/entries', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}
test('serves the form', async () => { const ctx = await boot(); try { assert.match(await (await fetch(base + ctx.port + '/')).text(), /id="entry-form"/); } finally { await ctx.close(); } });
test('accepts a valid entry', async () => { const ctx = await boot(); try { assert.equal((await post(ctx.port, { name: 'Ada', message: 'hello' })).status, 201); } finally { await ctx.close(); } });
test('lists entries', async () => { const ctx = await boot(); try { await post(ctx.port, { name: 'Ada', message: 'hi' }); assert.equal((await (await fetch(base + ctx.port + '/api/entries')).json()).entries.length, 1); } finally { await ctx.close(); } });
test('rejects empty fields', async () => { const ctx = await boot(); try { assert.equal((await post(ctx.port, { name: '', message: '' })).status, 400); } finally { await ctx.close(); } });
test('rejects invalid json', async () => { const ctx = await boot(); try { assert.equal((await fetch(base + ctx.port + '/api/entries', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'nope' })).status, 400); } finally { await ctx.close(); } });
test('rejects oversized text', async () => { const ctx = await boot(); try { assert.equal((await post(ctx.port, { name: 'Ada', message: 'x'.repeat(600) })).status, 400); } finally { await ctx.close(); } });
test('deduplicates the idempotency key', async () => { const ctx = await boot(); try { await post(ctx.port, { name: 'Ada', message: 'hi' }, { 'idempotency-key': 'k1' }); await post(ctx.port, { name: 'Ada', message: 'hi' }, { 'idempotency-key': 'k1' }); assert.equal((await (await fetch(base + ctx.port + '/api/entries')).json()).entries.length, 1); } finally { await ctx.close(); } });
test('persists to disk', async () => { const ctx = await boot(); try { await post(ctx.port, { name: 'Ada', message: 'disk' }); assert.match(readFileSync(path.join(ctx.dir, 'entries.json'), 'utf8'), /disk/); } finally { await ctx.close(); } });
test('survives a restart', async () => { const ctx = await boot(); await post(ctx.port, { name: 'Ada', message: 'restart' }); await ctx.close(); const second = createServer({ dataDir: ctx.dir, ownerToken: 'secret' }); await new Promise((resolve) => second.listen(0, '127.0.0.1', resolve)); try { assert.equal((await (await fetch(base + second.address().port + '/api/entries')).json()).entries.length, 1); } finally { await new Promise((resolve) => second.close(resolve)); } });
test('requires the owner token to delete', async () => { const ctx = await boot(); try { assert.equal((await fetch(base + ctx.port + '/api/entries', { method: 'DELETE' })).status, 403); } finally { await ctx.close(); } });
test('allows the owner to delete', async () => { const ctx = await boot(); try { assert.equal((await fetch(base + ctx.port + '/api/entries', { method: 'DELETE', headers: { 'x-owner-token': 'secret' } })).status, 200); } finally { await ctx.close(); } });
`;

const brokenServer = guestbookServer
  .replace("        if (!name || !message) { send(res, 400, { error: 'missing_field' }); return; }\n", '')
  .replace("        if (req.headers['x-owner-token'] !== ownerToken) { send(res, 403, { error: 'forbidden' }); return; }\n", '');
const brokenTests = String.raw`
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from '../app/server.mjs';
const base = 'http://127.0.0.1:';
async function boot() {
  const dir = mkdtempSync(path.join(tmpdir(), 'gb-'));
  const server = createServer({ dataDir: dir, ownerToken: 'secret' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { dir, port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}
function post(port, body, headers = {}) {
  return fetch(base + port + '/api/entries', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}
test('serves the form', async () => { const ctx = await boot(); try { assert.match(await (await fetch(base + ctx.port + '/')).text(), /id="entry-form"/); } finally { await ctx.close(); } });
test('accepts a valid entry', async () => { const ctx = await boot(); try { assert.equal((await post(ctx.port, { name: 'Ada', message: 'hello' })).status, 201); } finally { await ctx.close(); } });
test('lists entries', async () => { const ctx = await boot(); try { await post(ctx.port, { name: 'Ada', message: 'hi' }); assert.equal((await (await fetch(base + ctx.port + '/api/entries')).json()).entries.length, 1); } finally { await ctx.close(); } });
test('rejects invalid json', async () => { const ctx = await boot(); try { assert.equal((await fetch(base + ctx.port + '/api/entries', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'nope' })).status, 400); } finally { await ctx.close(); } });
test('rejects oversized text', async () => { const ctx = await boot(); try { assert.equal((await post(ctx.port, { name: 'Ada', message: 'x'.repeat(600) })).status, 400); } finally { await ctx.close(); } });
test('deduplicates the idempotency key', async () => { const ctx = await boot(); try { await post(ctx.port, { name: 'Ada', message: 'hi' }, { 'idempotency-key': 'k1' }); await post(ctx.port, { name: 'Ada', message: 'hi' }, { 'idempotency-key': 'k1' }); assert.equal((await (await fetch(base + ctx.port + '/api/entries')).json()).entries.length, 1); } finally { await ctx.close(); } });
test('persists to disk', async () => { const ctx = await boot(); try { await post(ctx.port, { name: 'Ada', message: 'disk' }); assert.match(readFileSync(path.join(ctx.dir, 'entries.json'), 'utf8'), /disk/); } finally { await ctx.close(); } });
test('survives a restart', async () => { const ctx = await boot(); await post(ctx.port, { name: 'Ada', message: 'restart' }); await ctx.close(); const second = createServer({ dataDir: ctx.dir, ownerToken: 'secret' }); await new Promise((resolve) => second.listen(0, '127.0.0.1', resolve)); try { assert.equal((await (await fetch(base + second.address().port + '/api/entries')).json()).entries.length, 1); } finally { await new Promise((resolve) => second.close(resolve)); } });
test('returns 404 for unknown paths', async () => { const ctx = await boot(); try { assert.equal((await fetch(base + ctx.port + '/nope')).status, 404); } finally { await ctx.close(); } });
`;

const taskServer = String.raw`
import http from 'node:http';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const idPattern = /^[a-z][a-z0-9-]{0,20}$/;

export function createServer(options = {}) {
  const dataDir = options.dataDir ?? process.env.CREWOS_DATA_DIR ?? 'app/data';
  const ownerToken = options.ownerToken ?? process.env.OWNER_TOKEN ?? 'owner-secret';
  const tasksFile = path.join(dataDir, 'tasks.json');
  const keysFile = path.join(dataDir, 'idempotency.json');
  let tasks = null;
  let keys = null;
  async function load() {
    if (!tasks) {
      try { const parsed = JSON.parse(await readFile(tasksFile, 'utf8')); tasks = Array.isArray(parsed) ? parsed : []; }
      catch (error) { if (error.code === 'ENOENT') tasks = []; else throw error; }
    }
    if (!keys) {
      try { const parsed = JSON.parse(await readFile(keysFile, 'utf8')); keys = parsed && typeof parsed === 'object' ? parsed : {}; }
      catch (error) { if (error.code === 'ENOENT') keys = {}; else throw error; }
    }
    return { tasks, keys };
  }
  async function save() {
    await mkdir(dataDir, { recursive: true });
    const stamp = process.pid + '-' + Math.random().toString(16).slice(2);
    const t1 = tasksFile + '.tmp-' + stamp;
    const t2 = keysFile + '.tmp-' + stamp;
    await writeFile(t1, JSON.stringify(tasks), 'utf8');
    await writeFile(t2, JSON.stringify(keys), 'utf8');
    await rename(t1, tasksFile);
    await rename(t2, keysFile);
  }
  const send = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  async function body(req) {
    let text = '';
    for await (const chunk of req) { text += chunk; if (text.length > 10000) return undefined; }
    try { return JSON.parse(text || '{}'); } catch { return undefined; }
  }
  const activeHigh = () => tasks.filter((task) => task.status === 'open' && task.priority >= 4).length;
  const find = (id) => tasks.find((task) => task.id === id);
  return http.createServer(async (req, res) => {
    try {
      await load();
      const url = new URL(req.url, 'http://local');
      const parts = url.pathname.split('/').filter(Boolean);
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(await readFile(new URL('./public/index.html', import.meta.url), 'utf8'));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/tasks') { send(res, 200, { tasks }); return; }
      if (req.method === 'POST' && url.pathname === '/api/tasks') {
        const key = req.headers['idempotency-key'];
        if (typeof key === 'string' && keys[key]) { send(res, 200, { duplicate: true, task: find(keys[key]) }); return; }
        const input = await body(req);
        if (!input || typeof input.id !== 'string' || !idPattern.test(input.id)
          || typeof input.title !== 'string' || !input.title.trim() || input.title.length > 80
          || !Number.isInteger(input.priority) || input.priority < 1 || input.priority > 5
          || (input.dependsOn !== undefined && input.dependsOn !== null && !idPattern.test(input.dependsOn))) {
          send(res, 400, { error: 'invalid_input' }); return;
        }
        if (find(input.id)) { send(res, 409, { error: 'duplicate_id' }); return; }
        if (input.priority >= 4 && activeHigh() >= 2) { send(res, 409, { error: 'priority_capacity' }); return; }
        const task = { id: input.id, title: input.title.trim(), priority: input.priority,
          dependsOn: input.dependsOn ?? null, status: 'open' };
        tasks.push(task);
        if (typeof key === 'string') keys[key] = task.id;
        await save();
        send(res, 201, { task });
        return;
      }
      if (parts.length === 3 && parts[0] === 'api' && parts[1] === 'tasks' && req.method === 'GET') {
        const task = find(parts[2]);
        if (!task) { send(res, 404, { error: 'not_found' }); return; }
        send(res, 200, { task });
        return;
      }
      if (parts.length === 4 && parts[0] === 'api' && parts[1] === 'tasks' && parts[3] === 'complete' && req.method === 'PATCH') {
        if (req.headers['x-owner-token'] !== ownerToken) { send(res, 403, { error: 'forbidden' }); return; }
        const task = find(parts[2]);
        if (!task) { send(res, 404, { error: 'not_found' }); return; }
        if (task.status === 'done') { send(res, 409, { error: 'already_done' }); return; }
        if (task.dependsOn) {
          const dependency = find(task.dependsOn);
          if (!dependency || dependency.status !== 'done') { send(res, 409, { error: 'dependency_incomplete' }); return; }
        }
        task.status = 'done';
        await save();
        send(res, 200, { task });
        return;
      }
      if (parts.length === 3 && parts[0] === 'api' && parts[1] === 'tasks' && req.method === 'DELETE') {
        if (req.headers['x-owner-token'] !== ownerToken) { send(res, 403, { error: 'forbidden' }); return; }
        const task = find(parts[2]);
        if (!task) { send(res, 404, { error: 'not_found' }); return; }
        tasks = tasks.filter((item) => item.id !== task.id);
        await save();
        send(res, 200, { ok: true });
        return;
      }
      send(res, 404, { error: 'not_found' });
    } catch { send(res, 500, { error: 'internal' }); }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '127.0.0.1';
  createServer().listen(port, host);
}
`;
const taskHtml = '<!doctype html><html><body><main id="task-console"></main></body></html>';
const taskTests = String.raw`
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from '../app/server.mjs';
const base = 'http://127.0.0.1:';
async function boot() {
  const dir = mkdtempSync(path.join(tmpdir(), 'tq-'));
  const server = createServer({ dataDir: dir, ownerToken: 'secret' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { dir, port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}
function request(port, method, url, body, headers = {}) {
  return fetch(base + port + url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
}
test('serves the console', async () => { const ctx = await boot(); try { assert.match(await (await fetch(base + ctx.port + '/')).text(), /id="task-console"/); } finally { await ctx.close(); } });
test('creates a task', async () => { const ctx = await boot(); try { assert.equal((await request(ctx.port, 'POST', '/api/tasks', { id: 'a', title: 'A', priority: 1 })).status, 201); } finally { await ctx.close(); } });
test('rejects an empty title', async () => { const ctx = await boot(); try { assert.equal((await request(ctx.port, 'POST', '/api/tasks', { id: 'a', title: '', priority: 1 })).status, 400); } finally { await ctx.close(); } });
test('rejects an invalid priority', async () => { const ctx = await boot(); try { assert.equal((await request(ctx.port, 'POST', '/api/tasks', { id: 'a', title: 'A', priority: 9 })).status, 400); } finally { await ctx.close(); } });
test('limits high-priority capacity', async () => { const ctx = await boot(); try { assert.equal((await request(ctx.port, 'POST', '/api/tasks', { id: 'a', title: 'A', priority: 5 })).status, 201); assert.equal((await request(ctx.port, 'POST', '/api/tasks', { id: 'b', title: 'B', priority: 4 })).status, 201); assert.equal((await request(ctx.port, 'POST', '/api/tasks', { id: 'c', title: 'C', priority: 5 })).status, 409); } finally { await ctx.close(); } });
test('blocks completion until the dependency is done', async () => { const ctx = await boot(); try { await request(ctx.port, 'POST', '/api/tasks', { id: 'a', title: 'A', priority: 1 }); await request(ctx.port, 'POST', '/api/tasks', { id: 'b', title: 'B', priority: 1, dependsOn: 'a' }); assert.equal((await request(ctx.port, 'PATCH', '/api/tasks/b/complete', undefined, { 'x-owner-token': 'secret' })).status, 409); } finally { await ctx.close(); } });
test('completes dependencies in order', async () => { const ctx = await boot(); try { await request(ctx.port, 'POST', '/api/tasks', { id: 'a', title: 'A', priority: 1 }); await request(ctx.port, 'POST', '/api/tasks', { id: 'b', title: 'B', priority: 1, dependsOn: 'a' }); assert.equal((await request(ctx.port, 'PATCH', '/api/tasks/a/complete', undefined, { 'x-owner-token': 'secret' })).status, 200); assert.equal((await request(ctx.port, 'PATCH', '/api/tasks/b/complete', undefined, { 'x-owner-token': 'secret' })).status, 200); } finally { await ctx.close(); } });
test('requires the owner token', async () => { const ctx = await boot(); try { await request(ctx.port, 'POST', '/api/tasks', { id: 'a', title: 'A', priority: 1 }); assert.equal((await request(ctx.port, 'PATCH', '/api/tasks/a/complete')).status, 403); assert.equal((await request(ctx.port, 'DELETE', '/api/tasks/a')).status, 403); } finally { await ctx.close(); } });
test('deduplicates the idempotency key', async () => { const ctx = await boot(); try { await request(ctx.port, 'POST', '/api/tasks', { id: 'a', title: 'A', priority: 1 }, { 'idempotency-key': 'k' }); await request(ctx.port, 'POST', '/api/tasks', { id: 'a', title: 'A', priority: 1 }, { 'idempotency-key': 'k' }); assert.equal((await (await fetch(base + ctx.port + '/api/tasks')).json()).tasks.length, 1); } finally { await ctx.close(); } });
test('persists across restart', async () => { const ctx = await boot(); await request(ctx.port, 'POST', '/api/tasks', { id: 'a', title: 'A', priority: 1 }); await ctx.close(); const second = createServer({ dataDir: ctx.dir, ownerToken: 'secret' }); await new Promise((resolve) => second.listen(0, '127.0.0.1', resolve)); try { assert.equal((await (await fetch(base + second.address().port + '/api/tasks/a')).json()).task.id, 'a'); } finally { await new Promise((resolve) => second.close(resolve)); } });
`;

const acceptance = JSON.stringify({ schemaVersion: 1, id: 'tier-acceptance', title: '分层验收清单',
  phases: [{ name: 'initial', requests: [{ id: 'health', description: '健康检查', method: 'GET', path: '/', expect: { status: 200 } }] }] });

function localSandbox(): NodeSandbox {
  return {
    runTests: async (sourceDir, command): Promise<SandboxResult> => {
      const dir = await mkdtemp(path.join(tmpdir(), 'f3-sandbox-'));
      await cp(sourceDir, dir, { recursive: true });
      const tmp = await mkdtemp(path.join(tmpdir(), 'f3-testtmp-'));
      const started = performance.now();
      return await new Promise<SandboxResult>((resolve) => {
        const env: NodeJS.ProcessEnv = { ...process.env, CREWOS_TEST_TMP: tmp, CREWOS_DATA_DIR: path.join(tmp, 'default') };
        delete env.NODE_TEST_CONTEXT;
        const child = spawn(process.execPath, [...(command ?? ['node', '--test', 'tests/server.test.mjs'])].slice(1), { cwd: dir, env });
        let out = '';
        child.stdout.on('data', (chunk) => { out += String(chunk); });
        child.stderr.on('data', (chunk) => { out += String(chunk); });
        child.on('close', (code) => resolve({ exitCode: code ?? -1, output: out,
          durationMs: Math.round(performance.now() - started), image: 'local-node', timedOut: false }));
      });
    },
  };
}

interface Fixture { server: string; html: string; tests: string }

async function runFixture(input: { prefix: string; fixture: Fixture; auditBlocks: boolean; ownerRework: boolean }) {
  const root = await mkdtemp(path.join(tmpdir(), `f3-${input.prefix}-`));
  await mkdir(path.join(root, 'crews'), { recursive: true });
  await cp(path.join(process.cwd(), 'crews/mvp-fullstack-crew'), path.join(root, 'crews/mvp-fullstack-crew'), { recursive: true });
  const pack = await loadCrewPack(path.join(root, 'crews/mvp-fullstack-crew'));
  pack.manifest.roles.find((role) => role.id === 'fullstack-builder')!.runtime = 'pi';
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const project = db.createProject({ title: `F3 ${input.prefix}`, demand: '做合成应用', chatId: 'chat', rootId: 'root',
    ownerId: 'owner', packId: pack.manifest.id, packVersion: pack.manifest.version,
    packHash: await hashPack(pack.dir), entryNodeId: pack.workflow.entry, budgetLimitUsd: 2.5, stepLimitUsd: 0.45 });
  let audits = 0;
  let docs = 0;
  const sha = (value: string) => createHash('sha256').update(value).digest('hex');
  const executor: RoleExecutor = durablePiMockExecutor(db, async ({ node }) => {
    const artifacts: Record<string, string> = node.id === 'clarify_scope'
      ? { scope_brief: scope, clarify_questions: questions }
      : node.id === 'design_contract' ? { system_spec: spec, acceptance_spec: acceptance }
      : node.id === 'implement_app'
        ? { app_server: input.fixture.server, app_html: input.fixture.html, app_tests: input.fixture.tests }
      : node.id === 'independent_audit'
        ? { audit_report: `VERDICT: ${input.auditBlocks && audits++ === 0 ? 'BLOCK' : 'PASS'}\n`
          + '已核对 app/server.mjs、app/public/index.html、tests/server.test.mjs' }
      : { delivery_handbook: input.ownerRework && docs++ === 0 ? doc1 : doc2 };
    db.emitEvent(project.id, 'agent_tool_call', { nodeId: node.id, roleId: roleByNode[node.id], tool: 'load_skill', status: 'succeeded' });
    for (const [artifactId, content] of Object.entries(artifacts)) {
      db.emitEvent(project.id, 'agent_tool_call', { nodeId: node.id, roleId: roleByNode[node.id], artifactId,
        tool: 'write_artifact', sha256: sha(content), status: 'succeeded' });
    }
    return { artifacts, costUsd: 0.001 };
  });
  const docSink: DeliveryDocSink = { sync: async (target, artifactId) => {
    db.raw.prepare('INSERT OR REPLACE INTO feishu_doc_bindings(project_id,artifact_id,feishu_doc_id,last_synced_ver,last_doc_rev_id) VALUES(?,?,?,?,?)')
      .run(target.id, artifactId, `doc-${artifactId}`, 1, 1);
    return { docId: `doc-${artifactId}`, url: `https://feishu.cn/docx/doc-${artifactId}`, revision: 1 };
  } };
  const runner = new WorkflowRunner(db, root, pack, executor, undefined, localSandbox(), docSink);
  await runner.resume(project.id);
  runner.submitGate(project.id, 'owner', 'approve', { delivery: 'B' });
  await runner.resume(project.id);
  if (input.ownerRework) {
    runner.submitGate(project.id, 'owner', 'reject', { feedback: '请补充安全说明' });
    await runner.resume(project.id);
  }
  runner.submitGate(project.id, 'owner', 'approve');
  const done = await runner.resume(project.id);
  assert.equal(done.status, 'done', String(done.error_message));
  assert.equal(done.current_node_id, 'done');
  const evidence = readFunctionalEvidence(path.join(root, 'data/crewos.sqlite'), project.id, path.join(root, 'workspace'));
  const f1 = evaluateFunctionalEvidence(evidence, 'complex');
  const artifactsDir = path.join(root, 'workspace', project.id, 'artifacts');
  db.close();
  return { root, artifactsDir, f1 };
}

function assertFunctionalBaseline(f1: ReturnType<typeof evaluateFunctionalEvidence>): void {
  assert.equal(f1.summary.failed, 0, f1.cases.filter((item) => item.status === 'failed')
    .map((item) => `${item.caseId}:${item.reasonCode}`).join(','));
  assert.equal(f1.summary.unevaluable, 0, f1.cases.filter((item) => item.status === 'unevaluable')
    .map((item) => `${item.caseId}:${item.reasonCode}:${item.missingEvidence.join('|')}`).join(','));
}

async function accept(tier: Tier, artifactsDir: string) {
  return await evaluateTier(tier, artifactsDir, { trust: trustedLocalFixtureMode });
}

test('simple tier: real workflow delivery passes independent acceptance', async () => {
  const run = await runFixture({ prefix: 'simple', fixture: { server: simpleServer, html: simpleHtml, tests: simpleTests },
    auditBlocks: false, ownerRework: false });
  const tier = await accept('simple', run.artifactsDir);
  assert.equal(tier.deliveryVerdict, 'passed', JSON.stringify(tier.acceptance.checks.filter((check) => check.status !== 'passed')));
  assert.equal(tier.endToEndVerdict, 'unevaluable');
  assert.equal(tier.endToEndReason, 'LIVE_EVIDENCE_MISSING');
  assert.equal(tier.executionMode, trustedLocalFixtureMode);
  assert.match(tier.proves, /not real-model generation/);
  assert.equal(tier.liveEvidence, 'unevaluable');
  assert.ok(tier.untested.length > 0);
  const summary = summarizeTiers([tier]);
  assert.deepEqual(summary.delivery, { passed: 1, failed: 0, unevaluable: 0 });
  assert.deepEqual(summary.endToEnd, { passed: 0, failed: 0, unevaluable: 1 });
  assert.equal(summary.endToEndReason, 'LIVE_EVIDENCE_MISSING');
});

test('medium tier: real workflow delivery passes F1 and independent acceptance', async () => {
  const run = await runFixture({ prefix: 'medium', fixture: { server: guestbookServer, html: guestbookHtml, tests: guestbookTests },
    auditBlocks: true, ownerRework: true });
  assertFunctionalBaseline(run.f1);
  const tier = await accept('medium', run.artifactsDir);
  assert.equal(tier.deliveryVerdict, 'passed', JSON.stringify(tier.acceptance.checks.filter((check) => check.status !== 'passed')));
});

test('complex tier: mutually constrained rules pass independent acceptance', async () => {
  const run = await runFixture({ prefix: 'complex', fixture: { server: taskServer, html: taskHtml, tests: taskTests },
    auditBlocks: true, ownerRework: true });
  assertFunctionalBaseline(run.f1);
  const tier = await accept('complex', run.artifactsDir);
  assert.equal(tier.deliveryVerdict, 'passed', JSON.stringify(tier.acceptance.checks.filter((check) => check.status !== 'passed')));
  assert.ok(tier.acceptance.checks.some((check) => check.id === 'dependency_block' && check.status === 'passed'));
  assert.ok(tier.acceptance.checks.some((check) => check.id === 'priority_capacity' && check.status === 'passed'));
});

test('bottleneck: a self-tested app can pass F1 yet fail independent acceptance', async () => {
  const broken = await runFixture({ prefix: 'broken', fixture: { server: brokenServer, html: guestbookHtml, tests: brokenTests },
    auditBlocks: true, ownerRework: true });
  assertFunctionalBaseline(broken.f1);
  const failed = await accept('medium', broken.artifactsDir);
  assert.equal(failed.deliveryVerdict, 'failed');
  assert.ok(failed.acceptance.failedRequired.includes('missing_field'));
  assert.ok(failed.acceptance.failedRequired.includes('delete_forbidden'));

  const fixed = await runFixture({ prefix: 'fixed', fixture: { server: guestbookServer, html: guestbookHtml, tests: guestbookTests },
    auditBlocks: true, ownerRework: true });
  assertFunctionalBaseline(fixed.f1);
  const passed = await accept('medium', fixed.artifactsDir);
  assert.equal(passed.deliveryVerdict, 'passed', JSON.stringify(passed.acceptance.checks.filter((check) => check.status !== 'passed')));
});

const selfDestructServer = String.raw`
import http from 'node:http';
import { rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export function createServer() {
  return http.createServer(async (req, res) => {
    if (req.url === '/fail') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (req.url === '/self-destruct') {
      await rm(new URL('./server.mjs', import.meta.url));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"gone":true}');
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not_found"}');
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createServer().listen(Number(process.env.PORT || 3000), process.env.HOST || '127.0.0.1');
}
`;

const failureThenRestartSpec: AcceptanceSpec = {
  schemaVersion: 1,
  id: 'f3-known-failure-restart',
  title: 'Known required failure survives a restart infrastructure error',
  phases: [
    {
      name: 'known_failure',
      requests: [
        { id: 'known_fail', description: 'records a required status failure',
          method: 'GET', path: '/fail', expect: { status: 201 } },
        { id: 'remove_entry', description: 'removes the staged entry so the restart cannot boot',
          method: 'GET', path: '/self-destruct', expect: { status: 200 } },
      ],
    },
    {
      name: 'restart_after_failure',
      restart: true,
      requests: [
        { id: 'after_restart', description: 'would run only if the restart booted',
          method: 'GET', path: '/fail', expect: { status: 200 } },
      ],
    },
  ],
};

async function fixtureDir(server: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'f3-trust-'));
  await mkdir(path.join(dir, 'app', 'public'), { recursive: true });
  await writeFile(path.join(dir, 'app', 'server.mjs'), server);
  await writeFile(path.join(dir, 'app', 'public', 'index.html'), '<!doctype html><html></html>');
  return dir;
}

test('verdict keeps a known required failure when a later restart infrastructure error occurs', async () => {
  const dir = await fixtureDir(selfDestructServer);
  const result = await runDeliveryAcceptance({ artifactsDir: dir, spec: failureThenRestartSpec,
    trust: trustedLocalFixtureMode });
  assert.equal(result.verdict, 'failed');
  assert.deepEqual(result.failedRequired, ['known_fail']);
  assert.equal(result.infrastructureError, 'ACCEPTANCE_APP_EXITED');
});

test('acceptance refuses to execute artifacts without the explicit trusted fixture acknowledgment', async () => {
  const dir = await fixtureDir(simpleServer);
  await assert.rejects(
    () => runDeliveryAcceptance({ artifactsDir: dir, spec: failureThenRestartSpec, trust: 'untrusted' as never }),
    /ACCEPTANCE_TRUST_REQUIRED/,
  );
});
