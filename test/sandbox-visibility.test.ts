import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { access, chmod, cp, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_NODE_IMAGE, DockerNodeSandbox, SandboxInfrastructureError, preflightNodeWorkspace,
  type SandboxRunFile } from '../apps/server/src/sandbox/docker-node.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { publicFailureSummary } from '../apps/server/src/gateway/public-error.js';

const exec = promisify(execFile);
test('sandbox infrastructure failures have safe operational guidance instead of asking for code rewrites', () => {
  assert.equal(publicFailureSummary(new SandboxInfrastructureError('SANDBOX_SOURCE_NOT_VISIBLE')),
    'SANDBOX_SOURCE_NOT_VISIBLE: 沙箱环境不可用，请管理员检查 Docker 和工作区挂载');
  assert.equal(publicFailureSummary(String(new SandboxInfrastructureError('SANDBOX_SOURCE_NOT_VISIBLE'))),
    'SANDBOX_SOURCE_NOT_VISIBLE: 沙箱环境不可用，请管理员检查 Docker 和工作区挂载');
  assert.doesNotMatch(publicFailureSummary('SANDBOX_SOURCE_NOT_VISIBLE: /private/fixture-only/secret'), /private|secret/);
});
async function root() { return mkdtemp(path.join(tmpdir(), 'crewos-sandbox-visible-')); }
function source(args: readonly string[]): string {
  const mount = args[args.indexOf('--mount') + 1]!;
  assert.ok(mount.startsWith('type=bind,source=') && mount.endsWith(',target=/work,readonly'));
  return mount.slice('type=bind,source='.length, -',target=/work,readonly'.length);
}
async function probeReply(args: readonly string[]) {
  assert.ok(args.includes('--eval'));
  const bytes = await readFile(path.join(source(args), args.at(-1)!));
  return { stdout: createHash('sha256').update(bytes).digest('hex'), stderr: '' };
}
function restricted(args: readonly string[]) {
  for (const flag of ['--pull=never', '--network=none', '--read-only', '--user=65534:65534',
    '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=64', '--memory=256m', '--cpus=1',
    '--tmpfs=/tmp:rw,nosuid,nodev,size=64m', '--env=CREWOS_TEST_TMP=/tmp', DEFAULT_NODE_IMAGE]) assert.ok(args.includes(flag), flag);
  assert.equal(args.includes('--volume'), false);
}

test('canary preflight uses the exact source and fixed restricted script before each user test', async t => {
  const dir = await root(); t.after(() => rm(dir, { recursive: true, force: true }));
  const canonical = await realpath(dir);
  const calls: Array<{ args: readonly string[]; timeout: number }> = [];
  const fake: SandboxRunFile = async (_file, args, options) => {
    calls.push({ args, timeout: options.timeout }); restricted(args);
    assert.equal(source(args), canonical);
    if (args.includes('--eval')) {
      assert.equal(options.timeout, 10_000);
      assert.equal(args.includes('--test'), false, 'Visibility must not execute user tests');
      return probeReply(args);
    }
    assert.equal(options.timeout, 20_000);
    assert.deepEqual(args.slice(args.indexOf(DEFAULT_NODE_IMAGE) + 1), ['node', '--test', 'tests/server.test.mjs']);
    assert.deepEqual(await readdir(dir), [], 'The canary must be removed before user code runs');
    return { stdout: '8 tests passed', stderr: '' };
  };
  const sandbox = new DockerNodeSandbox(undefined, 'fixture-docker', fake);
  for (let index = 0; index < 2; index++) assert.equal((await sandbox.runTests(dir, ['node', '--test', 'tests/server.test.mjs'])).exitCode, 0);
  assert.deepEqual(calls.map(call => call.args.includes('--eval')), [true, false, true, false]);
  assert.notEqual(calls[0]!.args.at(-1), calls[2]!.args.at(-1), 'Every probe uses a fresh host canary');
  assert.deepEqual(await readdir(dir), []);
});

test('missing remote mount, wrong canary, unavailable daemon and probe timeout stop before user tests', async t => {
  for (const [name, code] of [['missing', 'SANDBOX_SOURCE_NOT_VISIBLE'], ['mismatch', 'SANDBOX_SOURCE_MISMATCH'],
    ['daemon', 'DOCKER_UNAVAILABLE'], ['timeout', 'SANDBOX_PREFLIGHT_TIMEOUT']] as const) {
    const dir = await root(); t.after(() => rm(dir, { recursive: true, force: true }));
    const calls: string[][] = [];
    const fake: SandboxRunFile = async (_file, args) => {
      calls.push([...args]);
      if (args[0] === 'rm') return { stdout: '', stderr: '' };
      restricted(args);
      assert.ok(args.includes('--eval'), 'No user test or forced diagnostic may follow a failed probe');
      if (name === 'mismatch') return { stdout: '0'.repeat(64), stderr: '' };
      throw Object.assign(new Error('fixture infrastructure failure'), name === 'missing'
        ? { code: 125, stderr: 'bind source path does not exist' }
        : name === 'daemon' ? { code: 125, stderr: 'Cannot connect to the Docker daemon' }
          : { code: 'ETIMEDOUT', killed: true });
    };
    await assert.rejects(new DockerNodeSandbox(undefined, 'fixture-docker', fake).runTests(dir,
      ['node', '--test', 'tests/server.test.mjs']), error => error instanceof SandboxInfrastructureError && error.message === code);
    assert.equal(calls.filter(args => args[0] === 'run').length, 1);
    assert.deepEqual(await readdir(dir), [], `${name} left a temporary canary`);
  }
});

test('cancelling the probe removes its container and host canary without test or diagnostic execution', async t => {
  const dir = await root(); t.after(() => rm(dir, { recursive: true, force: true }));
  const controller = new AbortController();
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const calls: string[][] = [];
  const fake: SandboxRunFile = async (_file, args, options) => {
    calls.push([...args]);
    if (args[0] === 'rm') return { stdout: '', stderr: '' };
    assert.ok(args.includes('--eval')); entered();
    return new Promise((_, reject) => options.signal!.addEventListener('abort',
      () => reject(new DOMException('Fixture stopped', 'AbortError')), { once: true }));
  };
  const pending = new DockerNodeSandbox(undefined, 'fixture-docker', fake).runTests(dir,
    ['node', '--test', 'tests/server.test.mjs'], controller.signal);
  await started; controller.abort(new Error('PROJECT_STOPPED'));
  await assert.rejects(pending, /PROJECT_STOPPED/);
  assert.equal(calls.filter(args => args[0] === 'run').length, 1);
  assert.ok(calls.some(args => args[0] === 'rm' && args[1] === '-f' && args[2]!.startsWith('crewos-test-canary-')));
  assert.deepEqual(await readdir(dir), []);
});

test('daemon loss after a good probe is infrastructure failure while ordinary test failures remain results', async t => {
  for (const daemonLost of [false, true]) {
    const dir = await root(); t.after(() => rm(dir, { recursive: true, force: true }));
    const fake: SandboxRunFile = async (_file, args) => {
      if (args[0] === 'rm') return { stdout: '', stderr: '' };
      if (args.includes('--eval')) return probeReply(args);
      throw Object.assign(new Error('fixture failure'), { code: daemonLost ? 125 : 1,
        stdout: '', stderr: daemonLost ? 'Cannot connect to the Docker daemon'
          : 'Error: Failed to connect to business upstream: context deadline exceeded' });
    };
    const result = new DockerNodeSandbox(undefined, 'fixture-docker', fake).runTests(dir, ['node', '--test', 'tests/server.test.mjs']);
    if (daemonLost) await assert.rejects(result, /DOCKER_UNAVAILABLE/);
    else {
      const failed = await result; assert.equal(failed.exitCode, 1); assert.equal(failed.timedOut, false);
      assert.match(failed.output, /Failed to connect to business upstream/);
    }
  }
});

test('test timeout keeps the restricted forced-exit diagnostic and never turns it into a pass', async t => {
  const dir = await root(); t.after(() => rm(dir, { recursive: true, force: true }));
  const calls: string[][] = [];
  const fake: SandboxRunFile = async (_file, args, options) => {
    calls.push([...args]);
    if (args[0] === 'rm') return { stdout: '', stderr: '' };
    restricted(args);
    if (args.includes('--eval')) return probeReply(args);
    if (args.includes('--test-force-exit')) {
      assert.equal(options.timeout, 15_000);
      return { stdout: 'diagnostic only', stderr: '' };
    }
    throw Object.assign(new Error('fixture test timeout'), { killed: true, code: 'SIGTERM', stderr: 'test did not exit' });
  };
  const result = await new DockerNodeSandbox(undefined, 'fixture-docker', fake).runTests(dir, ['node', '--test', 'tests/server.test.mjs']);
  assert.equal(result.timedOut, true); assert.notEqual(result.exitCode, 0);
  assert.match(result.output, /Diagnostic only/);
  assert.equal(calls.filter(args => args.includes('--test-force-exit')).length, 1);
});

test('cancellation during the timeout diagnostic removes that container and does not return its output as a result', async t => {
  const dir = await root(); t.after(() => rm(dir, { recursive: true, force: true }));
  const controller = new AbortController();
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const removals: string[] = [];
  const fake: SandboxRunFile = async (_file, args, options) => {
    if (args[0] === 'rm') { removals.push(args[2]!); return { stdout: '', stderr: '' }; }
    restricted(args);
    if (args.includes('--eval')) return probeReply(args);
    if (args.includes('--test-force-exit')) {
      entered();
      return new Promise((_, reject) => options.signal!.addEventListener('abort',
        () => reject(new DOMException('Fixture stopped', 'AbortError')), { once: true }));
    }
    throw Object.assign(new Error('fixture test timeout'), { killed: true, code: 'SIGTERM' });
  };
  const pending = new DockerNodeSandbox(undefined, 'fixture-docker', fake).runTests(dir,
    ['node', '--test', 'tests/server.test.mjs'], controller.signal);
  await started; controller.abort(new Error('PROJECT_STOPPED'));
  await assert.rejects(pending, /PROJECT_STOPPED/);
  assert.equal(removals.length, 2);
  assert.ok(removals[1]!.endsWith('-diag'));
  assert.deepEqual(await readdir(dir), []);
});

test('a timed-out test and timed-out diagnostic both remove their containers and cannot count as passing', async t => {
  const dir = await root(); t.after(() => rm(dir, { recursive: true, force: true }));
  const removals: string[] = [];
  let diagnostics = 0;
  const fake: SandboxRunFile = async (_file, args, options) => {
    if (args[0] === 'rm') { removals.push(args[2]!); return { stdout: '', stderr: '' }; }
    restricted(args);
    if (args.includes('--eval')) return probeReply(args);
    if (args.includes('--test-force-exit')) {
      diagnostics++; assert.equal(options.timeout, 15_000);
      throw Object.assign(new Error('fixture diagnostic timeout'), {
        killed: true, code: 'SIGTERM', stdout: '8 tests passed before hanging', stderr: 'diagnostic did not exit',
      });
    }
    assert.equal(options.timeout, 20_000);
    throw Object.assign(new Error('fixture test timeout'), { killed: true, code: 'SIGTERM' });
  };
  const result = await new DockerNodeSandbox(undefined, 'fixture-docker', fake).runTests(dir,
    ['node', '--test', 'tests/server.test.mjs']);
  assert.equal(result.timedOut, true);
  assert.notEqual(result.exitCode, 0);
  assert.equal(diagnostics, 1);
  assert.equal(removals.length, 2);
  assert.equal(removals[1], `${removals[0]}-diag`);
  assert.match(result.output, /Diagnostic only/);
  assert.deepEqual(await readdir(dir), []);
});

test('startup checks actual admitted crew needs and leaves document-only crews independent of Docker', async t => {
  const dir = await root(); t.after(() => rm(dir, { recursive: true, force: true }));
  const brief = await loadCrewPack(path.resolve('crews/mvp-brief-spec-crew'));
  const full = await loadCrewPack(path.resolve('crews/mvp-fullstack-crew'));
  const sources: string[] = [];
  const fake = { preflight: async (sourceDir: string) => { sources.push(sourceDir); } };
  await preflightNodeWorkspace(dir, [brief], fake);
  assert.deepEqual(sources, []);
  await assert.rejects(access(path.join(dir, 'workspace')));
  await preflightNodeWorkspace(dir, [brief, full], fake);
  assert.deepEqual(sources, [path.join(dir, 'workspace')]);
});

test('business startup fails its actual workspace probe before transport or any model request', async t => {
  const dir = await root(); t.after(() => rm(dir, { recursive: true, force: true }));
  const gateway = createServer((request, response) => {
    if (request.url === '/health') { response.writeHead(200).end(); return; }
    if (request.url === '/admin/durability') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ journalMode: 'wal', synchronous: 2 }));
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => gateway.close(() => resolve())));
  const gatewayUrl = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`;
  await cp(path.resolve('crews/mvp-fullstack-crew'), path.join(dir, 'crews/mvp-fullstack-crew'), { recursive: true });
  const docker = path.join(dir, 'docker.cjs');
  await writeFile(docker, '#!/usr/bin/env node\nif(process.argv[2]!=="rm"){process.stderr.write("Cannot connect to the Docker daemon");process.exit(125)}\n');
  await chmod(docker, 0o755);
  const entry = fileURLToPath(new URL('../apps/server/src/feishu-dev.js', import.meta.url));
  await assert.rejects(exec(process.execPath, [entry], { cwd: dir, timeout: 5000,
    env: { PATH: process.env.PATH, HOME: dir, FEISHU_APP_ID: 'fixture-app', FEISHU_APP_SECRET: 'fixture-only',
      FEISHU_TEST_CHAT_ID: 'fixture-chat', MODEL_BASE_URL: 'https://fixture.invalid', MODEL_API_KEY: 'fixture-only',
      MODEL_NAME: 'fixture-model', CREWOS_DOCKER_BIN: docker,
      CREWOS_PI_GATEWAY_URL: gatewayUrl, CREWOS_PI_LEDGER_URL: gatewayUrl,
      BIFROST_SETUP_TOKEN: 'synthetic-bifrost-token-for-preflight',
      CREWOS_EGRESS_ADMIN_TOKEN: 'synthetic-ledger-token-for-preflight' } }), error => {
    const result = error as Error & { code?: number; stderr?: string; stdout?: string };
    assert.equal(result.code, 1); assert.match(result.stderr ?? '', /DOCKER_UNAVAILABLE/);
    assert.doesNotMatch(`${result.stdout ?? ''}${result.stderr ?? ''}`, /workflow connected|websocket|fixture-only/);
    return true;
  });
  assert.deepEqual(await readdir(path.join(dir, 'workspace')), []);
});
