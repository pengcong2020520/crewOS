import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { createServer as createUnixServer } from 'node:net';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CrewDb } from '../apps/server/src/store/db.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { hashSourceArtifacts } from '../packages/protocol/src/source-hash.js';
import { DockerPreviewManager, type PreviewDockerCommand } from '../apps/server/src/preview/docker-manager.js';
import { createPreviewGateway } from '../apps/server/src/preview/gateway.js';
import { PreviewLeaseStore } from '../apps/server/src/preview/lease-store.js';

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TEST_SERVER_ADDRESS_MISSING');
  return address.port;
}
async function close(server: Server): Promise<void> { await new Promise<void>((resolve) => server.close(() => resolve())); }
async function fixture(): Promise<{ dir: string; db: CrewDb; projectId: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'crewos-preview-test-'));
  const db = new CrewDb(path.join(dir, 'data', 'crewos.sqlite'));
  const project = db.createProject({ title: 'synthetic preview', demand: 'local test only', chatId: 'chat', rootId: 'root',
    ownerId: 'owner', packId: 'mvp-fullstack-crew', packVersion: '0.2.1', packHash: 'a'.repeat(64),
    entryNodeId: 'clarify_scope', budgetLimitUsd: 2, stepLimitUsd: 0.4 });
  return { dir, db, projectId: project.id };
}
function rawGet(port: number, route: string, host?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path: route,
      headers: host ? { Host: host } : undefined }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end();
  });
}
function rawPost(port: number, route: string, host: string, headers: Record<string, string>, input = ''):
  Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path: route, method: 'POST',
      headers: { Host: host, ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(input);
  });
}

test('preview Compose rejects macOS forwarding and uses one guest socket for CLI and bind', async () => {
  const dir = await mkdtemp(path.join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'crpv-'));
  const socket = path.join(dir, 'docker.sock');
  const fakeDocker = path.join(dir, 'docker');
  const log = path.join(dir, 'docker-calls.jsonl');
  const unix = createUnixServer();
  await new Promise<void>((resolve, reject) => { unix.once('error', reject); unix.listen(socket, resolve); });
  await writeFile(fakeDocker, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(process.env.CREWOS_FAKE_DOCKER_LOG, JSON.stringify({ args,
  socket: process.env.CREWOS_PREVIEW_ROOTLESS_SOCKET,
  consolePort: process.env.CREWOS_CONSOLE_PORT,
  user: process.env.CREWOS_PREVIEW_UID + ':' + process.env.CREWOS_PREVIEW_GID }) + '\\n');
if (args.includes('{{json .SecurityOptions}}')) process.stdout.write('["name=rootless"]');
else if (args.includes('{{json .Labels}}')) process.stdout.write('["crewos.preview.dedicated=true"]');
`, { mode: 0o700 });
  const entry = pathToFileURL(path.resolve('scripts/preview-compose.mjs')).href;
  const env = { ...process.env, CREWOS_PREVIEW_ROOTLESS_SOCKET: socket,
    CREWOS_RUNTIME_ROOT: dir, CREWOS_PREVIEW_DOCKER_BIN: fakeDocker, CREWOS_FAKE_DOCKER_LOG: log,
    CREWOS_CONSOLE_PORT: '4872' };
  const run = (platform: string, consolePort = '4872') => spawnSync(process.execPath, ['--input-type=module', '--eval',
    `Object.defineProperty(process,'platform',{value:${JSON.stringify(platform)}}); process.argv[2]='config'; await import(${JSON.stringify(entry)});`],
  { cwd: process.cwd(), env: { ...env, CREWOS_CONSOLE_PORT: consolePort }, encoding: 'utf8' });
  try {
    const mac = run('darwin');
    assert.equal(mac.status, 1);
    assert.match(mac.stderr, /PREVIEW_COMPOSE_LINUX_HOST_REQUIRED/);
    await assert.rejects(readFile(log, 'utf8'), { code: 'ENOENT' });
    const linux = run('linux');
    assert.equal(linux.status, 0, linux.stderr);
    const calls = (await readFile(log, 'utf8')).trim().split('\n').map((line) =>
      JSON.parse(line) as { args: string[]; socket: string; user: string; consolePort: string });
    assert.equal(calls.length, 3);
    for (const call of calls) {
      assert.deepEqual(call.args.slice(0, 2), ['--host', `unix://${socket}`]);
      assert.equal(call.socket, socket);
      assert.equal(call.consolePort, '4872');
    }
    assert.deepEqual(calls[2]!.args.slice(2, 5), ['compose', '-f', path.resolve('deploy/preview.compose.yaml')]);
    // Rootless container root is the deploying user; any other UID maps to a subordinate UID.
    assert.equal(calls[2]!.user, '0:0');
    assert.match(await readFile('deploy/preview.compose.yaml', 'utf8'), /CREWOS_CONSOLE_PORT: \$\{CREWOS_CONSOLE_PORT-4870\}/);
    for (const badPort of ['', '04870', '1e3', '65536']) {
      const bad = run('linux', badPort);
      assert.equal(bad.status, 1);
      assert.match(bad.stderr, /CREWOS_CONSOLE_PORT_INVALID/);
    }
    assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 3, 'bad config fails before Docker calls');
  } finally { await new Promise<void>((resolve) => unix.close(() => resolve())); await rm(dir, { recursive: true, force: true }); }
});

test('preview gateway requires a live lease, strips cookies and blocks traversal and external redirects', async () => {
  const { dir, db, projectId } = await fixture();
  const received: Array<{ cookie: string | undefined; auth: string | undefined; host: string | undefined }> = [];
  const upstream = createServer((req, res) => {
    received.push({ cookie: req.headers.cookie, auth: req.headers.authorization, host: req.headers.host });
    if (req.url === '/expired-during-read') {
      db.raw.prepare("UPDATE preview_leases SET expires_at='2000-01-01T00:00:00.000Z' WHERE lease_id=?").run(lease.lease_id);
    }
    if (req.url === '/redirect') { res.writeHead(302, { location: 'https://example.com/' }); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'token=secret; HttpOnly' });
    res.end('<script>document.body.textContent="preview"</script>');
  });
  const port = await listen(upstream);
  const store = new PreviewLeaseStore(db);
  db.setProjectState(projectId, 'done', 'done');
  const lease = store.begin(projectId, 'b'.repeat(64));
  store.healthy(lease.lease_id);
  const gateway = createPreviewGateway(store, { upstreamForLease: () => ({ host: '127.0.0.1', port }) });
  const gatewayPort = await listen(gateway);
  const host = `${lease.lease_id}.localhost:${gatewayPort}`;
  const base = `http://${host}`;
  try {
    const response = await fetch(`${base}/`, { headers: { cookie: 'control=private', authorization: 'Bearer secret' } });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /preview/);
    assert.equal(response.headers.get('set-cookie'), null);
    assert.match(response.headers.get('content-security-policy') ?? '', /sandbox allow-scripts allow-forms allow-same-origin/);
    assert.match(response.headers.get('content-security-policy') ?? '', /frame-ancestors http:\/\/127\.0\.0\.1:4870/);
    assert.match(response.headers.get('content-security-policy') ?? '', /worker-src 'none'/);
    for (const headers of [new Headers({ 'service-worker': 'script' }), new Headers({ 'sec-fetch-dest': 'worker' })]) {
      const denied = await fetch(base + '/worker.js', { headers });
      assert.equal(denied.status, 403);
      assert.equal(await denied.text(), 'PREVIEW_WORKER_DENIED');
      assert.doesNotMatch(denied.headers.get('content-security-policy') ?? '', /allow-scripts|allow-same-origin/);
    }
    const health = await fetch(base + '/healthz');
    assert.equal(await health.text(), 'ok');
    assert.match(health.headers.get('content-security-policy') ?? '', /sandbox$/);
    assert.deepEqual(received, [{ cookie: undefined, auth: undefined, host }]);
    assert.equal((await rawGet(gatewayPort, '/%2e%2e/secret', host)).status, 404);
    assert.equal((await rawGet(gatewayPort, '/%252e%252e/secret', host)).status, 404);
    assert.equal((await rawGet(gatewayPort, '/api/secret')).status, 404);
    assert.equal((await rawGet(gatewayPort, '/redirect', host)).status, 502);
    const foreignOrigin = await fetch(`${base}/`, { method: 'POST', headers: { origin: 'https://example.com', 'content-type': 'application/json' }, body: '{}' });
    assert.equal(foreignOrigin.status, 403);
    assert.equal(received.length, 2); // only the valid request and blocked redirect reached the app
    const sameOrigin = await fetch(`${base}/api`, { method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(sameOrigin.status, 200);
    assert.equal(received.at(-1)?.host, host);
    const expired = await fetch(base + '/expired-during-read');
    assert.equal(expired.status, 404);
    assert.equal(await expired.text(), 'PREVIEW_NOT_FOUND');
    assert.match(expired.headers.get('content-security-policy') ?? '', /sandbox$/);
    assert.equal((await rawGet(gatewayPort, '/', host)).status, 404);
  } finally { await close(gateway); await close(upstream); db.close(); await rm(dir, { recursive: true, force: true }); }
});

test('preview gateway proxies only byte-empty untyped POST and pins CSP to the configured console port', async () => {
  const { dir, db, projectId } = await fixture();
  const received: Array<{ body: string; type: string | undefined; cookie: string | undefined }> = [];
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString();
      received.push({ body: text, type: req.headers['content-type'], cookie: req.headers.cookie });
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`received:${text.length}`);
    });
  });
  const upstreamPort = await listen(upstream);
  const store = new PreviewLeaseStore(db);
  db.setProjectState(projectId, 'done', 'done');
  const lease = store.begin(projectId, 'b'.repeat(64));
  store.healthy(lease.lease_id);
  const gateway = createPreviewGateway(store, { consolePort: 4872,
    upstreamForLease: () => ({ host: '127.0.0.1', port: upstreamPort }) });
  const gatewayPort = await listen(gateway);
  const host = `${lease.lease_id}.localhost:${gatewayPort}`;
  const origin = `http://${host}`;
  try {
    const empty = await rawPost(gatewayPort, '/api/complete', host, { origin, cookie: 'private=1' });
    assert.deepEqual(empty, { status: 200, body: 'received:0' });
    assert.deepEqual(received, [{ body: '', type: undefined, cookie: undefined }]);

    const typedEmpty = await rawPost(gatewayPort, '/api/complete', host,
      { origin, 'content-type': 'application/json', 'content-length': '0' });
    assert.equal(typedEmpty.status, 200);
    const json = await rawPost(gatewayPort, '/api/complete', host,
      { origin, 'content-type': 'application/json' }, '{}');
    assert.deepEqual(json, { status: 200, body: 'received:2' });
    assert.equal(received.length, 3);
    assert.equal(received.at(-1)?.body, '{}');

    const deniedCases: Array<{ headers: Record<string, string>; input: string }> = [
      { headers: { origin, 'content-length': '1' }, input: 'x' },
      { headers: { origin, 'transfer-encoding': 'chunked' }, input: 'x' },
      { headers: { origin, 'content-type': 'text/plain' }, input: '' },
      { headers: { origin, 'content-type': 'text/plain' }, input: 'x' },
      { headers: { origin, 'content-type': '' }, input: '' },
    ];
    for (const { headers, input } of deniedCases) {
      const denied = await rawPost(gatewayPort, '/api/complete', host, headers, input);
      assert.deepEqual(denied, { status: 415, body: 'PREVIEW_BODY_TYPE_DENIED' });
    }
    assert.equal(received.length, 3, 'unsupported POST requests never reach the app');
    const foreign = await rawPost(gatewayPort, '/api/complete', host, { origin: 'http://127.0.0.1:9999' });
    assert.deepEqual(foreign, { status: 403, body: 'PREVIEW_ORIGIN_DENIED' });
    assert.equal(received.length, 3);

    const response = await fetch(origin, { headers: { origin: 'http://127.0.0.1:9999' } });
    const csp = response.headers.get('content-security-policy') ?? '';
    assert.match(csp, /frame-ancestors http:\/\/127\.0\.0\.1:4872 http:\/\/localhost:4872/);
    assert.doesNotMatch(csp, /frame-ancestors[^;]*:4870|frame-ancestors[^;]*:9999/);
    assert.match(csp, /sandbox$/);
    assert.doesNotMatch(csp, /allow-scripts|allow-same-origin/);
    await response.body?.cancel();
  } finally { await close(gateway); await close(upstream); db.close(); await rm(dir, { recursive: true, force: true }); }
});

test('preview gateway rejects invalid console CSP ports before listening', async () => {
  const { dir, db } = await fixture();
  const store = new PreviewLeaseStore(db);
  try {
    for (const port of [0, 1023, 65536, 4870.5, Number.NaN]) {
      assert.throws(() => createPreviewGateway(store, { consolePort: port }), /CREWOS_CONSOLE_PORT_INVALID/);
    }
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
});

test('restored SQLite lease with missing container is reaped and counted before serving', async () => {
  const { dir, db, projectId } = await fixture();
  const backupPath = path.join(dir, 'restored.sqlite');
  db.setProjectState(projectId, 'done', 'done');
  const store = new PreviewLeaseStore(db);
  const lease = store.begin(projectId, 'b'.repeat(64));
  store.healthy(lease.lease_id);
  db.raw.prepare('VACUUM INTO ?').run(backupPath);
  db.close();
  const restored = new CrewDb(backupPath);
  const docker: PreviewDockerCommand = {
    async run(args) {
      if (args[0] === 'info') return JSON.stringify(args.includes('{{json .Labels}}')
        ? ['crewos.preview.dedicated=true'] : ['name=rootless']);
      if (args[0] === 'container' && args[1] === 'inspect' && args.at(-1) === 'crewos-preview-gateway') {
        return JSON.stringify({ 'crewos.kind': 'preview_gateway' });
      }
      if (args[0] === 'container' && args[1] === 'inspect') throw new Error('No such container');
      // The real CLI falls back to the image API for a missing untyped name; the socket proxy forbids it.
      if (args[0] === 'inspect') throw new Error('403 Forbidden: Request forbidden by administrative rules');
      if (args[0] === 'volume' && args[1] === 'inspect') throw new Error('No such volume');
      if (args[0] === 'network' && args[1] === 'inspect') throw new Error('No such network');
      if (args[0] === 'ps' || args[0] === 'volume' || args[0] === 'network') return '';
      throw new Error(`Unexpected Docker command: ${args.join(' ')}`);
    },
  };
  const manager = new DockerPreviewManager(restored, dir, docker);
  const gateway = createPreviewGateway(manager.leases);
  try {
    assert.equal(manager.leases.resolve(projectId, lease.lease_id)?.state, 'healthy');
    assert.equal(await manager.sweep(), 1);
    assert.equal(manager.leases.get(lease.lease_id)?.state, 'released');
    assert.equal(manager.leases.resolve(projectId, lease.lease_id), undefined);
    const gatewayPort = await listen(gateway);
    assert.equal((await rawGet(gatewayPort, '/', `${lease.lease_id}.localhost:${gatewayPort}`)).status, 404);
    const releases = restored.raw.prepare(`SELECT count(*) AS count FROM project_events
      WHERE project_id=? AND kind='preview_lease_released'`).get(projectId) as { count: number };
    assert.equal(releases.count, 1);
  } finally {
    if (gateway.listening) await close(gateway);
    restored.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// Docker state after a daemon restart or a recreated gateway; names follow the lease ID.
function restartedDocker(lease: { lease_id: string; project_id: string; container_name: string },
  state: { exists: boolean; running: boolean; network: boolean; gatewayAttached: boolean }) {
  const calls: string[][] = [];
  const labels = { 'crewos.managed': 'true', 'crewos.lease_id': lease.lease_id, 'crewos.project_id': lease.project_id };
  const docker: PreviewDockerCommand = {
    async run(args) {
      calls.push(args);
      if (args[0] === 'info') return JSON.stringify(args.includes('{{json .Labels}}')
        ? ['crewos.preview.dedicated=true'] : ['name=rootless']);
      if (args[0] === 'container' && args[1] === 'inspect') {
        if (args.at(-1) === 'crewos-preview-gateway') return JSON.stringify({ 'crewos.kind': 'preview_gateway' });
        if (args.at(-1) === lease.container_name && state.exists) return JSON.stringify({ ...labels, 'crewos.kind': 'preview' });
        throw new Error('No such container');
      }
      if (args[0] === 'ps') return (args.includes('-a') ? state.exists : state.exists && state.running) ? lease.container_name : '';
      if (args[0] === 'rm') { state.exists = false; return ''; }
      if (args[0] === 'network' && args[1] === 'inspect') {
        if (!state.network) throw new Error('No such network');
        return JSON.stringify({ Internal: true, Labels: { ...labels, 'crewos.kind': 'preview_network' },
          Containers: state.gatewayAttached ? { gateway: { Name: 'crewos-preview-gateway' } } : {} });
      }
      if (args[0] === 'network' && args[1] === 'connect') { state.gatewayAttached = true; return ''; }
      if (args[0] === 'network' && args[1] === 'disconnect') { state.gatewayAttached = false; return ''; }
      if (args[0] === 'network' && args[1] === 'rm') { state.network = false; return ''; }
      if (args[0] === 'network' && args[1] === 'ls') return state.network ? `crewos-preview-net-${lease.lease_id}` : '';
      if (args[0] === 'volume' && args[1] === 'inspect') throw new Error('No such volume');
      if (args[0] === 'volume' && args[1] === 'ls') return '';
      throw new Error(`Unexpected Docker command: ${args.join(' ')}`);
    },
  };
  return { docker, calls };
}

test('sweep releases a healthy lease whose container exited after a daemon restart', async () => {
  const { dir, db, projectId } = await fixture();
  db.setProjectState(projectId, 'done', 'done');
  const store = new PreviewLeaseStore(db);
  const lease = store.healthy(store.begin(projectId, 'b'.repeat(64)).lease_id);
  const state = { exists: true, running: false, network: true, gatewayAttached: true };
  const { docker, calls } = restartedDocker(lease, state);
  const manager = new DockerPreviewManager(db, dir, docker);
  try {
    assert.equal(await manager.sweep(), 1);
    assert.equal(manager.leases.get(lease.lease_id)?.state, 'released');
    assert.deepEqual(state, { exists: false, running: false, network: false, gatewayAttached: false });
    assert.equal(calls.filter((call) => call[0] === 'rm').length, 1);
    const release = db.raw.prepare(`SELECT json_extract(payload_json,'$.reason') AS reason FROM project_events
      WHERE project_id=? AND kind='preview_lease_released'`).all(projectId) as Array<{ reason: string }>;
    assert.deepEqual(release.map((row) => row.reason), ['container_not_running']);
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
});

test('sweep reattaches a recreated gateway to running lease networks without releasing them', async () => {
  const { dir, db, projectId } = await fixture();
  db.setProjectState(projectId, 'done', 'done');
  const store = new PreviewLeaseStore(db);
  const lease = store.healthy(store.begin(projectId, 'b'.repeat(64)).lease_id);
  const state = { exists: true, running: true, network: true, gatewayAttached: false };
  const { docker, calls } = restartedDocker(lease, state);
  const manager = new DockerPreviewManager(db, dir, docker);
  try {
    assert.equal(await manager.sweep(), 0);
    assert.equal(manager.leases.get(lease.lease_id)?.state, 'healthy');
    assert.equal(state.gatewayAttached, true);
    assert.deepEqual(calls.find((call) => call[0] === 'network' && call[1] === 'connect'),
      ['network', 'connect', `crewos-preview-net-${lease.lease_id}`, 'crewos-preview-gateway']);
    assert.equal(await manager.sweep(), 0);
    assert.equal(calls.filter((call) => call[0] === 'network' && call[1] === 'connect').length, 1);
    const events = db.raw.prepare(`SELECT count(*) AS count FROM project_events
      WHERE project_id=? AND kind='preview_gateway_reattached'`).get(projectId) as { count: number };
    assert.equal(events.count, 1);
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
});

class FakeDocker implements PreviewDockerCommand {
  readonly calls: string[][] = [];
  rootless = true;
  dedicated = true;
  gateway = true;
  async run(args: string[]): Promise<string> {
    this.calls.push(args);
    if (args[0] === 'info') return JSON.stringify(args.includes('{{json .Labels}}')
      ? (this.dedicated ? ['crewos.preview.dedicated=true'] : [])
      : (this.rootless ? ['name=rootless'] : ['name=seccomp']));
    if (args[0] === 'network' && args[1] === 'inspect') {
      const leaseId = args.at(-1)!.replace('crewos-preview-net-', '');
      const created = this.calls.find((call) => call[0] === 'network' && call[1] === 'create')!;
      return JSON.stringify({ Internal: true, Labels: { 'crewos.managed': 'true',
        'crewos.kind': 'preview_network', 'crewos.lease_id': leaseId,
        'crewos.project_id': created.find((part) => part.startsWith('crewos.project_id='))!.split('=')[1] },
        Containers: { gateway: { Name: 'crewos-preview-gateway' } } });
    }
    if (args[0] === 'network' && args[1] === 'ls') return '';
    if (args[0] === 'create') return 'container-id';
    if (args[0] === 'exec') {
      const copy = this.calls.find((call) => call[0] === 'cp')!;
      const source = copy[1]!.slice(0, -2);
      const digest = async (file: string) => createHash('sha256').update(await readFile(file)).digest('hex');
      return JSON.stringify([await digest(path.join(source, 'server.mjs')), await digest(path.join(source, 'public/index.html'))]);
    }
    if (args[0] === 'volume' && args[1] === 'inspect') {
      const leaseId = args.at(-1)!.replace('crewos-preview-data-', '');
      const created = this.calls.find((call) => call[0] === 'volume' && call[1] === 'create')!;
      return JSON.stringify({ 'crewos.managed': 'true', 'crewos.kind': 'preview_source', 'crewos.lease_id': leaseId,
        'crewos.project_id': created.find((part) => part.startsWith('crewos.project_id='))!.split('=')[1] });
    }
    if (args[0] === 'inspect') throw new Error('403 Forbidden: Request forbidden by administrative rules');
    if (args[0] === 'container' && args[1] === 'inspect') {
      if (args.at(-1) === 'crewos-preview-gateway') return JSON.stringify({ 'crewos.kind': this.gateway ? 'preview_gateway' : 'other' });
      const isLoader = args.at(-1)!.startsWith('crewos-preview-loader-');
      const leaseId = args.at(-1)!.replace(isLoader ? 'crewos-preview-loader-' : 'crewos-preview-', '');
      const create = this.calls.find((call) => call[0] === 'create' && call.includes(args.at(-1)!))!;
      const projectLabel = create.find((part) => part.startsWith('crewos.project_id='))!;
      return JSON.stringify({ 'crewos.managed': 'true', 'crewos.kind': isLoader ? 'preview_loader' : 'preview',
        'crewos.lease_id': leaseId, 'crewos.project_id': projectLabel.split('=')[1] });
    }
    return '';
  }
}

test('preview manager accepts only approved release and rootless gateway, using fixed per-lease network', async () => {
  const { dir, db, projectId } = await fixture();
  const upstream = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('ok'); });
  const port = await listen(upstream);
  const docker = new FakeDocker();
  const manager = new DockerPreviewManager(db, dir, docker, undefined, async () => {
    const response = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(response.status, 200);
    await response.body?.cancel();
  });
  const packDir = path.join(dir, 'crews', 'mvp-fullstack-crew');
  await cp(path.resolve('crews/mvp-fullstack-crew'), packDir, { recursive: true });
  const pack = await loadCrewPack(packDir);
  db.raw.prepare('UPDATE projects SET pack_hash=?, pack_version=? WHERE id=?').run(await hashPack(packDir), pack.manifest.version, projectId);
  const artifactRoot = path.join(dir, 'workspace', projectId, 'artifacts', 'app');
  await mkdir(path.join(artifactRoot, 'public'), { recursive: true });
  const approvedServer = 'const app_html=0;\nimport http from "node:http"; http.createServer((_,r)=>r.end("ok")).listen(8080);\n';
  const transferredCode = ';globalThis.__unapprovedPreview=true;\n';
  const safeHtml = '<!doctype html><title>test</title>';
  const approvedHtml = `${transferredCode}app_html${safeHtml}`;
  await writeFile(path.join(artifactRoot, 'server.mjs'), approvedServer);
  await writeFile(path.join(artifactRoot, 'public', 'index.html'), approvedHtml);
  const testsRoot = path.join(dir, 'workspace', projectId, 'artifacts', 'tests');
  await mkdir(testsRoot, { recursive: true });
  const approvedTests = 'test("approved", () => {})';
  await writeFile(path.join(testsRoot, 'server.test.mjs'), approvedTests);
  try {
    await assert.rejects(manager.launch(projectId, pack), /PREVIEW_PROJECT_NOT_RELEASED/);
    db.setProjectState(projectId, 'done', 'done');
    await assert.rejects(manager.launch(projectId, pack), /PREVIEW_RELEASE_NOT_APPROVED/);
    db.emitEvent(projectId, 'gate_decision', { nodeId: 'gate_release_accept', decision: 'approve', actorId: 'owner', answers: {} });
    await assert.rejects(manager.launch(projectId, pack), /PREVIEW_APPROVED_AUDIT_MISSING/);
    const sourcePairs = async () => Promise.all(['app_server', 'app_html', 'app_tests'].map(async (id) => {
      const declaration = pack.manifest.artifacts.find((artifact) => artifact.id === id)!;
      return { id, bytes: await readFile(path.join(dir, 'workspace', projectId, 'artifacts', declaration.path)) };
    }));
    const approvedSources = await sourcePairs();
    const legacySourceHash = (sources: Awaited<ReturnType<typeof sourcePairs>>) => {
      const hash = createHash('sha256');
      for (const source of sources) hash.update(source.id).update(source.bytes);
      return hash.digest('hex');
    };
    db.emitEvent(projectId, 'audit_sandbox_test', { nodeId: 'independent_audit', sourceHash: legacySourceHash(approvedSources), exitCode: 0 });
    await assert.rejects(manager.launch(projectId, pack), /PREVIEW_APPROVED_AUDIT_MISSING/);
    db.emitEvent(projectId, 'audit_sandbox_test', { nodeId: 'independent_audit', sourceHash: hashSourceArtifacts(approvedSources), exitCode: 0 });
    await assert.rejects(manager.launch(projectId, pack), /PREVIEW_APPROVED_AUDIT_MISSING/);
    db.emitEvent(projectId, 'gate_decision', { nodeId: 'gate_release_accept', decision: 'approve', actorId: 'owner', answers: {} });
    await writeFile(path.join(artifactRoot, 'server.mjs'), `${approvedServer}\n// changed after approval`);
    await assert.rejects(manager.launch(projectId, pack), /PREVIEW_APPROVED_SOURCE_CHANGED/);
    assert.equal(manager.leases.activeForProject(projectId).length, 0);
    await writeFile(path.join(artifactRoot, 'server.mjs'), approvedServer);
    await writeFile(path.join(testsRoot, 'server.test.mjs'), `${approvedTests}\n// changed after approval`);
    await assert.rejects(manager.launch(projectId, pack), /PREVIEW_APPROVED_SOURCE_CHANGED/);
    await writeFile(path.join(testsRoot, 'server.test.mjs'), approvedTests);
    await writeFile(path.join(artifactRoot, 'server.mjs'), `${approvedServer}app_html${transferredCode}`);
    await writeFile(path.join(artifactRoot, 'public', 'index.html'), safeHtml);
    const movedBoundary = await sourcePairs();
    assert.equal(legacySourceHash(movedBoundary), legacySourceHash(approvedSources));
    assert.notEqual(hashSourceArtifacts(movedBoundary), hashSourceArtifacts(approvedSources));
    await assert.rejects(manager.launch(projectId, pack), /PREVIEW_APPROVED_SOURCE_CHANGED/);
    await writeFile(path.join(artifactRoot, 'server.mjs'), approvedServer);
    await writeFile(path.join(artifactRoot, 'public', 'index.html'), approvedHtml);
    docker.rootless = false;
    await assert.rejects(manager.launch(projectId, pack), /PREVIEW_ROOTLESS_DAEMON_REQUIRED/);
    docker.rootless = true;
    docker.dedicated = false;
    await assert.rejects(manager.launch(projectId, pack), /PREVIEW_DEDICATED_DAEMON_REQUIRED/);
    docker.dedicated = true;
    docker.gateway = false;
    await assert.rejects(manager.launch(projectId, pack), /PREVIEW_GATEWAY_CONTAINER_REQUIRED/);
    docker.gateway = true;
    const launched = await manager.launch(projectId, pack);
    assert.equal(manager.leases.resolve(projectId, launched.lease.lease_id)?.state, 'healthy');
    const create = docker.calls.find((call) => call[0] === 'create' && call.includes(launched.lease.container_name))!;
    assert.ok(create.includes('--read-only') && create.includes('65534:65534') && create.includes('ALL'));
    for (const env of ['PORT=8080', 'HOST=0.0.0.0', 'CREWOS_DATA_DIR=/tmp/crewos-data']) assert.ok(create.includes(env), env);
    assert.ok(create.some((part) => part.startsWith('/tmp:rw,')), 'only /tmp is writable');
    assert.ok(create.includes(`crewos-preview-net-${launched.lease.lease_id}`) && !create.includes('--publish'));
    assert.ok(docker.calls.some((call) => call[0] === 'network' && call[1] === 'create' && call.includes('--internal')));
    assert.ok(docker.calls.some((call) => call[0] === 'network' && call[1] === 'connect' && call.includes('crewos-preview-gateway')));
    assert.ok(create.includes(`type=volume,source=crewos-preview-data-${launched.lease.lease_id},target=/work/app,readonly`));
    assert.ok(!create.includes('--volume') && !create.includes('--privileged') && !create.includes('host'));
    assert.equal(launched.url, `http://${launched.lease.lease_id}.localhost:4871/`);
    assert.throws(() => manager.leases.begin(projectId, 'a'.repeat(64)), /UNIQUE constraint failed/);
    db.setProjectState(projectId, 'done', 'stopped');
    assert.equal(manager.leases.resolve(projectId, launched.lease.lease_id), undefined);
    assert.equal(await manager.sweep(), 1);
    assert.ok(docker.calls.some((call) => call[0] === 'rm' && call[1] === '-f'));
    assert.ok(docker.calls.some((call) => call[0] === 'network' && call[1] === 'rm'));
    assert.ok(docker.calls.some((call) => call[0] === 'volume' && call[1] === 'rm'));
  } finally { await close(upstream); db.close(); await rm(dir, { recursive: true, force: true }); }
});
