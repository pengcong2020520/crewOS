#!/usr/bin/env node
// Real preview lease acceptance on a dedicated rootless Docker daemon (Linux guest only).
// Run after `preview:compose up` and `preview-live-fixture.mjs`; never against business data.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import path from 'node:path';
import { CrewDb } from '../dist/apps/server/src/store/db.js';
import { startConsoleServer } from '../dist/apps/server/src/web/console-server.js';

const command = process.argv[2];
if (!['launch', 'console', 'lifecycle', 'proxy'].includes(command ?? '')) throw new Error('PREVIEW_LIVE_COMMAND_INVALID');
if (process.platform !== 'linux') throw new Error('PREVIEW_LIVE_LINUX_REQUIRED');
const runtime = process.env.CREWOS_RUNTIME_ROOT ?? '';
if (path.dirname(runtime) !== '/tmp' || !path.basename(runtime).startsWith('crewos-preview-live-')) {
  throw new Error('PREVIEW_LIVE_ISOLATED_RUNTIME_REQUIRED');
}
const socket = process.env.CREWOS_PREVIEW_ROOTLESS_SOCKET ?? '';
const dockerBin = process.env.CREWOS_PREVIEW_DOCKER_BIN ?? '/usr/bin/docker';
const dbPath = path.join(runtime, 'data', 'crewos.sqlite');
const chatId = 'synthetic-preview-vm';
const gateway = 'crewos-preview-gateway';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const docker = (args) => execFileSync(dockerBin, ['--host', `unix://${socket}`, ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const tryDocker = (args) => {
  try { return { ok: true, out: docker(args) }; }
  catch (error) { return { ok: false, out: `${error.stdout ?? ''}${error.stderr ?? ''}`.trim() }; }
};
const compose = (args) => execFileSync(process.execPath, ['scripts/preview-compose.mjs', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const inspect = (name) => JSON.parse(docker(['container', 'inspect', '--format', '{{json .}}', name]));
const exists = (kind, name) => tryDocker([kind, 'inspect', name]).ok;
const leaseResources = (leaseId) => ({
  container: exists('container', `crewos-preview-${leaseId}`),
  loader: exists('container', `crewos-preview-loader-${leaseId}`),
  volume: exists('volume', `crewos-preview-data-${leaseId}`),
  network: exists('network', `crewos-preview-net-${leaseId}`),
});

function fetchLease(leaseId, urlPath = '/', method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: 4871, path: urlPath, method,
      headers: { Host: leaseId ? `${leaseId}.localhost:4871` : 'unknown.localhost:4871' }, timeout: 8000 }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function waitHealthz() {
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      const res = await fetch('http://127.0.0.1:4871/healthz', { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch { /* gateway restarting */ }
    await delay(500);
  }
  throw new Error('PREVIEW_LIVE_GATEWAY_UNHEALTHY');
}

function fixtureProjects(db) {
  const rows = db.raw.prepare('SELECT id,title FROM projects WHERE feishu_chat_id=? ORDER BY title').all(chatId);
  const projects = Object.fromEntries(rows.map((row) => [row.title.replace('预览 ', ''), row.id]));
  assert.ok(projects.alpha && projects.beta, 'synthetic alpha/beta fixture');
  return projects;
}

function activeLease(db, projectId) {
  return db.raw.prepare("SELECT * FROM preview_leases WHERE project_id=? AND state='healthy' ORDER BY issued_at DESC LIMIT 1")
    .get(projectId);
}

function launch(projectId) {
  const result = JSON.parse(compose(['launch', projectId]));
  const leaseId = /^http:\/\/([0-9a-f-]{36})\.localhost:4871\/$/.exec(result.url)?.[1];
  assert.ok(leaseId, `lease URL ${result.url}`);
  return { leaseId, url: result.url, expiresAt: result.expiresAt };
}

function probeFrom(container, script) {
  const result = tryDocker(['exec', container, 'node', '-e', script]);
  return result.out.split('\n').at(-1);
}

const reachScript = (url) => `fetch(${JSON.stringify(url)},{signal:AbortSignal.timeout(3000)})
  .then(r=>r.text()).then(t=>console.log('REACHED '+t.slice(0,40)))
  .catch(e=>console.log('BLOCKED '+(e.cause?.code||e.name)))`;

async function verifyLaunch() {
  const db = new CrewDb(dbPath);
  try {
    const projects = fixtureProjects(db);
    const leases = { alpha: launch(projects.alpha), beta: launch(projects.beta) };
    const containers = {};
    for (const [label, lease] of Object.entries(leases)) {
      const info = inspect(`crewos-preview-${lease.leaseId}`);
      const network = JSON.parse(docker(['network', 'inspect', '--format', '{{json .}}', `crewos-preview-net-${lease.leaseId}`]));
      const mount = info.Mounts.find((item) => item.Destination === '/work/app');
      const attached = Object.values(network.Containers ?? {}).map((item) => item.Name).sort();
      assert.equal(info.State.Running, true);
      assert.equal(info.Config.User, '65534:65534');
      assert.equal(info.HostConfig.ReadonlyRootfs, true);
      assert.deepEqual(info.HostConfig.CapDrop, ['ALL']);
      assert.ok(info.HostConfig.SecurityOpt.includes('no-new-privileges'));
      assert.equal(info.HostConfig.PidsLimit, 64);
      assert.equal(info.HostConfig.Memory, 256 * 1024 * 1024);
      assert.equal(info.HostConfig.NanoCpus, 1e9);
      assert.equal(Object.keys(info.HostConfig.PortBindings ?? {}).length, 0);
      assert.deepEqual(Object.keys(info.NetworkSettings.Networks), [`crewos-preview-net-${lease.leaseId}`]);
      assert.equal(mount?.Type, 'volume');
      assert.equal(mount?.RW, false);
      assert.equal(network.Internal, true);
      assert.deepEqual(attached, [gateway, `crewos-preview-${lease.leaseId}`].sort());
      assert.equal(leaseResources(lease.leaseId).loader, false);
      const root = await fetchLease(lease.leaseId);
      const probe = await fetchLease(lease.leaseId, '/probe');
      assert.equal(root.status, 200);
      assert.match(root.body, new RegExp(`CrewOS preview ${label}`));
      assert.match(root.headers['content-security-policy'] ?? '', /sandbox allow-scripts allow-forms allow-same-origin/);
      assert.equal(root.headers['x-content-type-options'], 'nosniff');
      assert.deepEqual(JSON.parse(probe.body), { project: label });
      containers[label] = {
        leaseId: lease.leaseId, user: info.Config.User, readOnlyRoot: true, capDrop: 'ALL',
        pids: 64, memoryMiB: 256, cpus: 1, hostPorts: 0, volumeReadOnly: true,
        network: { internal: true, attached }, root: root.status, probe: JSON.parse(probe.body).project,
        ip: Object.values(info.NetworkSettings.Networks)[0].IPAddress,
      };
    }
    const cookie = await fetchLease(leases.alpha.leaseId, '/cookie');
    const redirect = await fetchLease(leases.alpha.leaseId, '/redirect');
    const traversal = await fetchLease(leases.alpha.leaseId, '/%2e%2e/etc/passwd');
    const unknown = await fetchLease(null, '/');
    const method = await fetchLease(leases.alpha.leaseId, '/', 'DELETE');
    assert.equal(cookie.status, 200);
    assert.equal(cookie.headers['set-cookie'], undefined);
    assert.equal(redirect.status, 502);
    assert.equal(redirect.body, 'PREVIEW_REDIRECT_DENIED');
    assert.equal(traversal.status, 404);
    assert.equal(unknown.status, 404);
    assert.equal(method.status, 405);
    const alpha = `crewos-preview-${leases.alpha.leaseId}`;
    const isolation = {
      betaByIp: probeFrom(alpha, reachScript(`http://${containers.beta.ip}:8080/probe`)),
      betaByName: probeFrom(alpha, reachScript(`http://crewos-preview-${leases.beta.leaseId}:8080/probe`)),
      socketProxy: probeFrom(alpha, reachScript('http://socket-proxy:2375/version')),
      internet: probeFrom(alpha, reachScript('https://example.com/')),
      // The gateway sits on every lease network, so a preview that knew another random lease ID could ask for it.
      gatewayWithBetaHost: probeFrom(alpha, `require('http').get({host:'${gateway}',port:4871,path:'/probe',
        headers:{Host:'${leases.beta.leaseId}.localhost:4871'},timeout:3000},r=>{let b='';r.on('data',c=>b+=c);
        r.on('end',()=>console.log('REACHED '+r.statusCode+' '+b.slice(0,40)))}).on('error',e=>console.log('BLOCKED '+e.code))`),
    };
    for (const key of ['betaByIp', 'betaByName', 'socketProxy', 'internet']) assert.match(isolation[key], /^BLOCKED/, key);
    console.log(JSON.stringify({ status: 'passed', phase: 'launch', leases, containers, gateway: {
      cookieStripped: true, redirect: redirect.status, traversal: traversal.status, unknownHost: unknown.status, deleteMethod: method.status,
    }, isolation }, null, 2));
  } finally { db.close(); }
}

async function serveConsole() {
  const db = new CrewDb(dbPath);
  const handle = await startConsoleServer({ db, repoRoot: process.cwd(), allowedChatIds: new Set([chatId]), port: 4870 });
  console.log(`console ${handle.address}`);
  const stop = () => { void handle.close().finally(() => db.close()); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

async function lifecycle() {
  const evidence = {};
  let db = new CrewDb(dbPath);
  const projects = fixtureProjects(db);
  const releaseReason = (leaseId) => JSON.parse(db.raw.prepare(`SELECT payload_json FROM project_events
    WHERE kind='preview_lease_released' AND json_extract(payload_json,'$.leaseId')=? ORDER BY seq DESC LIMIT 1`)
    .get(leaseId)?.payload_json ?? '{}').reason;
  try {
    // Expiry: move the lease deadline into the past; the gateway must refuse at once and sweep must reclaim.
    const alpha = activeLease(db, projects.alpha);
    db.raw.prepare('UPDATE preview_leases SET expires_at=? WHERE lease_id=?').run(new Date(Date.now() - 1000).toISOString(), alpha.lease_id);
    const expired = await fetchLease(alpha.lease_id);
    const expirySweep = JSON.parse(compose(['sweep']));
    evidence.expiry = { leaseId: alpha.lease_id, gateway: expired.status, sweep: expirySweep,
      resources: leaseResources(alpha.lease_id), reason: releaseReason(alpha.lease_id) };
    assert.equal(expired.status, 404);
    assert.deepEqual(evidence.expiry.resources, { container: false, loader: false, volume: false, network: false });

    // Project stop: a stopped project loses its preview immediately and on the next sweep.
    const beta = activeLease(db, projects.beta);
    db.setProjectState(projects.beta, 'done', 'stopped');
    const stopped = await fetchLease(beta.lease_id);
    const stopSweep = JSON.parse(compose(['sweep']));
    evidence.stop = { leaseId: beta.lease_id, gateway: stopped.status, sweep: stopSweep,
      resources: leaseResources(beta.lease_id), reason: releaseReason(beta.lease_id) };
    assert.equal(stopped.status, 404);
    assert.deepEqual(evidence.stop.resources, { container: false, loader: false, volume: false, network: false });
    db.setProjectState(projects.beta, 'done', 'done');

    // Gateway restart keeps a healthy lease reachable through its lease network.
    const restartLease = launch(projects.alpha);
    docker(['restart', gateway]);
    await waitHealthz();
    const afterGatewayRestart = await fetchLease(restartLease.leaseId, '/probe');
    evidence.gatewayRestart = { leaseId: restartLease.leaseId, status: afterGatewayRestart.status, body: afterGatewayRestart.body };
    assert.equal(afterGatewayRestart.status, 200);

    // Daemon restart: preview containers have no restart policy, so their leases must not stay "healthy".
    execFileSync('systemctl', ['--user', 'restart', 'docker'], { stdio: 'ignore' });
    await waitHealthz();
    const stateResult = tryDocker(['container', 'inspect', '--format', '{{json .State}}', `crewos-preview-${restartLease.leaseId}`]);
    const containerState = stateResult.ok ? JSON.parse(stateResult.out) : { Running: false, removedByStartupSweep: true };
    const afterDaemonRestart = await fetchLease(restartLease.leaseId, '/probe');
    const daemonSweep = JSON.parse(compose(['sweep']));
    const afterDaemonSweep = await fetchLease(restartLease.leaseId, '/probe');
    evidence.daemonRestart = { leaseId: restartLease.leaseId, containerRunning: containerState.Running,
      containerStatus: containerState.Status ?? (containerState.removedByStartupSweep ? 'removed_by_startup_sweep' : null),
      beforeSweep: afterDaemonRestart.status, sweep: daemonSweep, afterSweep: afterDaemonSweep.status,
      leaseState: db.raw.prepare('SELECT state FROM preview_leases WHERE lease_id=?').get(restartLease.leaseId).state,
      resources: leaseResources(restartLease.leaseId), reason: releaseReason(restartLease.leaseId) };
    // The restarted gateway's startup sweep may already have released it; assert the settled state.
    assert.equal(containerState.Running, false);
    assert.equal(afterDaemonSweep.status, 404);
    assert.equal(evidence.daemonRestart.leaseState, 'released');
    assert.equal(evidence.daemonRestart.reason, 'container_not_running');
    assert.deepEqual(evidence.daemonRestart.resources, { container: false, loader: false, volume: false, network: false });

    // Backup restore: back up with a healthy lease, lose the container, restore the backup and restart.
    if (activeLease(db, projects.alpha)) await compose(['release', activeLease(db, projects.alpha).lease_id]);
    const kept = launch(projects.beta);
    const lost = launch(projects.alpha);
    const backup = path.join(runtime, 'backup.sqlite');
    rmSync(backup, { force: true });
    db.raw.exec(`VACUUM INTO '${backup}'`);
    db.close();
    compose(['down']);
    docker(['rm', '-f', `crewos-preview-${lost.leaseId}`]);
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true });
    copyFileSync(backup, dbPath);
    compose(['up']);
    await waitHealthz();
    await delay(1000);
    db = new CrewDb(dbPath);
    const lostAfter = await fetchLease(lost.leaseId, '/probe');
    const keptAfter = await fetchLease(kept.leaseId, '/probe');
    evidence.backupRestore = {
      lost: { leaseId: lost.leaseId, gateway: lostAfter.status, resources: leaseResources(lost.leaseId), reason: releaseReason(lost.leaseId),
        state: db.raw.prepare('SELECT state FROM preview_leases WHERE lease_id=?').get(lost.leaseId).state },
      kept: { leaseId: kept.leaseId, gateway: keptAfter.status, body: keptAfter.body,
        state: db.raw.prepare('SELECT state FROM preview_leases WHERE lease_id=?').get(kept.leaseId).state },
    };
    assert.equal(lostAfter.status, 404);
    assert.deepEqual(evidence.backupRestore.lost.resources, { container: false, loader: false, volume: false, network: false });
    assert.equal(keptAfter.status, 200);
    console.log(JSON.stringify({ status: 'passed', phase: 'lifecycle', evidence }, null, 2));
  } catch (error) {
    console.log(JSON.stringify({ status: 'failed', phase: 'lifecycle', error: error.message, evidence }, null, 2));
    throw error;
  } finally { db.close(); }
}

function proxyChecks() {
  const viaProxy = (args) => {
    const result = tryDocker(['exec', gateway, '/usr/local/bin/docker', '--host', 'tcp://socket-proxy:2375', ...args]);
    return { ok: result.ok, out: result.out.split('\n').slice(-2).join(' ').slice(0, 160) };
  };
  const gatewayInfo = inspect(gateway);
  const nodeImage = 'node@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54';
  const denied = {
    images: viaProxy(['image', 'ls']),
    pull: viaProxy(['pull', 'alpine:3.20']),
    build: viaProxy(['build', '-']),
    secrets: viaProxy(['secret', 'ls']),
    plugins: viaProxy(['plugin', 'ls']),
    swarm: viaProxy(['node', 'ls']),
  };
  const allowed = { containers: viaProxy(['ps', '--format', '{{.Names}}']), volumes: viaProxy(['volume', 'ls', '-q']) };
  // POST and CONTAINERS are coarse: a compromised gateway can create containers. The rootless daemon is the boundary.
  const escape = viaProxy(['run', '--rm', '--privileged', '--network', 'none', '-v', '/:/host:ro', nodeImage,
    'sh', '-c', 'id -u; cat /host/etc/shadow >/dev/null 2>&1 && echo SHADOW_READ || echo SHADOW_DENIED; ls /host/root >/dev/null 2>&1 && echo ROOT_HOME_READ || echo ROOT_HOME_DENIED']);
  const evidence = {
    gateway: { user: gatewayInfo.Config.User, readOnlyRoot: gatewayInfo.HostConfig.ReadonlyRootfs,
      socketMounted: gatewayInfo.Mounts.some((item) => /docker\.sock$/.test(item.Source ?? '') || /docker\.sock$/.test(item.Destination ?? '')) },
    denied, allowed, escape,
  };
  for (const [key, value] of Object.entries(denied)) assert.equal(value.ok, false, key);
  assert.equal(evidence.gateway.socketMounted, false);
  assert.match(escape.out, /SHADOW_DENIED/);
  assert.match(escape.out, /ROOT_HOME_DENIED/);
  console.log(JSON.stringify({ status: 'passed', phase: 'proxy', evidence }, null, 2));
}

if (!existsSync(dbPath)) throw new Error('PREVIEW_LIVE_FIXTURE_MISSING');
const run = { launch: verifyLaunch, console: serveConsole, lifecycle, proxy: proxyChecks }[command];
await run();
