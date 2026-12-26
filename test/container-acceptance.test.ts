import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { DEFAULT_NODE_IMAGE } from '../apps/server/src/sandbox/docker-node.js';
import { containerProbeScript, defaultProbeDockerBinary, resolveProbeDockerBinary, runContainerAcceptance,
  runContainerHttpProbe, type ContainerProbeDockerCommand } from '../apps/server/src/eval/container-acceptance.js';
import { evaluateAcceptanceResponse, runDeliveryAcceptance, trustedLocalFixtureMode, validateAcceptanceSpec,
  type AcceptanceRequest, type AcceptanceSpec } from '../apps/server/src/eval/delivery-acceptance.js';

const execute = promisify(execFile);

const request: AcceptanceRequest = {
  id: 'page', description: 'serves the page', method: 'GET', path: '/', expect: { status: 200, textIncludes: 'ready' },
};

const twoPhaseSpec: AcceptanceSpec = {
  schemaVersion: 1,
  id: 'container-probe-test',
  title: 'Container probe test',
  phases: [
    { name: 'first', requests: [request] },
    { name: 'second', restart: true,
      requests: [{ ...request, id: 'after_restart', description: 'serves after the restart' }] },
  ],
};

class ProbeFake implements ContainerProbeDockerCommand {
  readonly calls: string[][] = [];
  constructor(readonly respond: (requests: AcceptanceRequest[]) => unknown[]) {}
  async run(args: string[]): Promise<string> {
    this.calls.push(args);
    if (args[0] === 'rm') return '';
    if (args[0] !== 'run') throw new Error(`Unexpected Docker command: ${args.join(' ')}`);
    const env = args.find((part) => part.startsWith('CREWOS_PROBE_SPEC='));
    if (!env) throw new Error('PROBE_SPEC_ENV_MISSING');
    const spec = JSON.parse(env.slice('CREWOS_PROBE_SPEC='.length)) as { requests: AcceptanceRequest[] };
    return JSON.stringify(this.respond(spec.requests));
  }
}

function ok(requests: AcceptanceRequest[]): unknown[] {
  return requests.map((item) => ({ id: item.id, status: 200,
    headers: { 'content-type': 'text/plain' }, text: 'ready', durationMs: 1 }));
}

test('container probe script turns declared requests into raw responses', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ready'); return; }
    res.writeHead(404); res.end('missing');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TEST_SERVER_ADDRESS_MISSING');
  try {
    const { stdout } = await execute(process.execPath, ['--input-type=module', '-e', containerProbeScript], {
      env: { ...process.env, CREWOS_PROBE_SPEC: JSON.stringify({ requests: [request] }),
        CREWOS_PROBE_BASE: `http://127.0.0.1:${address.port}`, CREWOS_PROBE_TIMEOUT_MS: '2000' },
    });
    const parsed = JSON.parse(stdout) as Array<{ id: string; status: number; text: string }>;
    assert.deepEqual(parsed.map((item) => ({ id: item.id, status: item.status, text: item.text })),
      [{ id: 'page', status: 200, text: 'ready' }]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('container probe uses a pinned, read-only, non-root, internal-network container', async () => {
  const docker = new ProbeFake(ok);
  const responses = await runContainerHttpProbe({ docker, image: DEFAULT_NODE_IMAGE,
    network: 'crewos-preview-net-00000000-0000-4000-8000-000000000000',
    target: 'http://crewos-preview-00000000-0000-4000-8000-000000000000:8080', requests: [request] });
  assert.equal(responses[0]?.status, 200);
  const run = docker.calls.find((call) => call[0] === 'run');
  assert.ok(run);
  const pair = (name: string) => {
    const index = run.indexOf(name);
    return index >= 0 ? run[index + 1] : undefined;
  };
  assert.equal(pair('--network'), 'crewos-preview-net-00000000-0000-4000-8000-000000000000');
  assert.ok(run.includes('--read-only'));
  assert.ok(run.includes('--cap-drop') && pair('--cap-drop') === 'ALL');
  assert.equal(pair('--user'), '65534:65534');
  assert.ok(pair('--security-opt') === 'no-new-privileges');
  assert.ok(pair('--memory') === '128m');
  assert.ok(pair('--pids-limit') === '32');
  assert.ok(run.includes(DEFAULT_NODE_IMAGE));
  assert.ok(run.some((part) => part.startsWith('CREWOS_PROBE_BASE=http://crewos-preview-00000000-0000-4000-8000-000000000000:8080')));
});

test('container acceptance keeps restart phases unevaluable without a controlled restart', async () => {
  const docker = new ProbeFake(ok);
  const result = await runContainerAcceptance({ docker, image: DEFAULT_NODE_IMAGE,
    network: 'crewos-preview-net-00000000-0000-4000-8000-000000000000',
    target: 'http://crewos-preview-00000000-0000-4000-8000-000000000000:8080', spec: twoPhaseSpec });
  assert.equal(result.verdict, 'unevaluable');
  assert.equal(result.infrastructureError, 'ACCEPTANCE_RESTART_UNSUPPORTED');
  assert.equal(result.checks.length, 2);
  assert.equal(result.checks[0]?.status, 'passed');
  assert.equal(result.checks[1]?.status, 'unevaluable');
  assert.equal(result.checks[1]?.reasonCode, 'ACCEPTANCE_RESTART_UNSUPPORTED');
  assert.equal(result.executionMode, 'isolated-container');
  assert.equal(result.probe.runs, 1);
});

test('container acceptance still runs restart-independent checks when restart is unavailable', async () => {
  const docker = new ProbeFake(ok);
  const spec: AcceptanceSpec = {
    schemaVersion: 1,
    id: 'container-probe-mixed-restart',
    title: 'Mixed restart probe',
    phases: [
      { name: 'first', requests: [request] },
      { name: 'restart', restart: true, requests: [
        { ...request, id: 'persisted', description: 'survives the restart' },
        { ...request, id: 'after_restart', description: 'does not need the restart', path: '/after',
          requiresRestart: false },
      ] },
    ],
  };
  const result = await runContainerAcceptance({ docker, image: DEFAULT_NODE_IMAGE,
    network: 'crewos-preview-net-00000000-0000-4000-8000-000000000000',
    target: 'http://crewos-preview-00000000-0000-4000-8000-000000000000:8080', spec });
  assert.equal(result.verdict, 'unevaluable');
  assert.equal(result.infrastructureError, 'ACCEPTANCE_RESTART_UNSUPPORTED');
  assert.deepEqual(result.failedRequired, []);
  assert.equal(result.checks.length, 3);
  assert.equal(result.checks[1]?.id, 'persisted');
  assert.equal(result.checks[1]?.status, 'unevaluable');
  assert.equal(result.checks[2]?.id, 'after_restart');
  assert.equal(result.checks[2]?.status, 'passed');
  assert.equal(result.probe.runs, 2);
  assert.equal(docker.calls.filter((call) => call[0] === 'run').length, 2);
});

test('container acceptance runs every phase when the host supplies a restart', async () => {
  const docker = new ProbeFake(ok);
  let restarts = 0;
  const result = await runContainerAcceptance({ docker, image: DEFAULT_NODE_IMAGE,
    network: 'crewos-preview-net-00000000-0000-4000-8000-000000000000',
    target: 'http://crewos-preview-00000000-0000-4000-8000-000000000000:8080', spec: twoPhaseSpec,
    restartTarget: async () => { restarts++; } });
  assert.equal(result.verdict, 'passed');
  assert.deepEqual(result.failedRequired, []);
  assert.equal(result.app.restarts, 1);
  assert.equal(restarts, 1);
  assert.equal(result.probe.runs, 2);
});

test('container acceptance preserves a known required failure over a later infrastructure error', async () => {
  const docker = new ProbeFake((requests) => requests.map((item) => ({ id: item.id, status: 500,
    headers: { 'content-type': 'text/plain' }, text: 'nope', durationMs: 1 })));
  const result = await runContainerAcceptance({ docker, image: DEFAULT_NODE_IMAGE,
    network: 'crewos-preview-net-00000000-0000-4000-8000-000000000000',
    target: 'http://crewos-preview-00000000-0000-4000-8000-000000000000:8080', spec: twoPhaseSpec });
  assert.equal(result.verdict, 'failed');
  assert.deepEqual(result.failedRequired, ['page']);
  assert.equal(result.infrastructureError, 'ACCEPTANCE_RESTART_UNSUPPORTED');
});

test('container acceptance keeps a required status failure when a bodyless response returns 204', async () => {
  const docker = new ProbeFake((requests) => requests.map((item) => ({
    id: item.id,
    status: item.method === 'DELETE' ? 204 : 200,
    headers: { 'content-type': 'text/plain' },
    text: item.method === 'DELETE' ? '' : 'ready',
    durationMs: 1,
  })));
  const spec: AcceptanceSpec = {
    schemaVersion: 1,
    id: 'container-probe-bodyless',
    title: 'Bodyless response probe',
    phases: [
      { name: 'write', requests: [request] },
      { name: 'restart', restart: true, requests: [
        { id: 'delete_authorized', description: 'deletes the entries expecting 200',
          method: 'DELETE', path: '/api/entries', expect: { status: 200 }, requiresRestart: false },
        { id: 'deleted', description: 'reflects the delete immediately',
          method: 'GET', path: '/api/entries', expect: { status: 200, textIncludes: 'ready' },
          requiresRestart: false },
      ] },
    ],
  };
  const result = await runContainerAcceptance({ docker, image: DEFAULT_NODE_IMAGE,
    network: 'crewos-preview-net-00000000-0000-4000-8000-000000000000',
    target: 'http://crewos-preview-00000000-0000-4000-8000-000000000000:8080', spec });
  assert.equal(result.verdict, 'failed');
  assert.deepEqual(result.failedRequired, ['delete_authorized']);
  assert.equal(result.checks.find((check) => check.id === 'delete_authorized')?.status, 'failed');
  assert.equal(result.checks.find((check) => check.id === 'deleted')?.status, 'passed');
});

test('container acceptance rejects unpinned images, public targets and unsafe networks', async () => {
  const docker = new ProbeFake(ok);
  const base = { docker, image: DEFAULT_NODE_IMAGE,
    network: 'crewos-preview-net-00000000-0000-4000-8000-000000000000',
    target: 'http://crewos-preview-00000000-0000-4000-8000-000000000000:8080', requests: [request] };
  await assert.rejects(() => runContainerHttpProbe({ ...base, image: 'node:latest' }), /ACCEPTANCE_IMAGE_NOT_PINNED/);
  await assert.rejects(() => runContainerHttpProbe({ ...base, network: 'bridge' }), /ACCEPTANCE_NETWORK_INVALID/);
  await assert.rejects(() => runContainerHttpProbe({ ...base, target: 'https://example.com:443' }), /ACCEPTANCE_TARGET_INVALID/);
  await assert.rejects(() => runContainerHttpProbe({ ...base, target: 'http://evil.example:8080' }), /ACCEPTANCE_TARGET_INVALID/);
  await assert.rejects(() => runContainerHttpProbe({ ...base,
    target: 'http://user:pass@crewos-preview-00000000-0000-4000-8000-000000000000:8080' }),
  /ACCEPTANCE_TARGET_INVALID/);
  await assert.rejects(() => runContainerHttpProbe({ ...base,
    target: 'http://crewos-preview-00000000-0000-4000-8000-000000000000:8080/api' }),
  /ACCEPTANCE_TARGET_INVALID/);
});

test('probe docker binary defaults to the absolute guest path and rejects PATH lookups', () => {
  assert.equal(defaultProbeDockerBinary, '/usr/bin/docker');
  assert.equal(resolveProbeDockerBinary({}), '/usr/bin/docker');
  assert.equal(resolveProbeDockerBinary({ CREWOS_DOCKER_BIN: '/opt/homebrew/bin/docker' }),
    '/opt/homebrew/bin/docker');
  assert.throws(() => resolveProbeDockerBinary({ CREWOS_DOCKER_BIN: 'docker' }), /ACCEPTANCE_DOCKER_BINARY_INVALID/);
});

test('both acceptance runners reject an all-optional spec before any probe or app is started', async () => {
  const spec: AcceptanceSpec = { ...twoPhaseSpec, phases: [
    { name: 'first', requests: [{ ...request, required: false }] },
  ] };
  const docker = new ProbeFake(ok);
  await assert.rejects(runContainerAcceptance({ docker, spec, image: DEFAULT_NODE_IMAGE,
    network: 'crewos-preview-net-01234567-0123-4123-8123-0123456789ab',
    target: 'http://crewos-preview-01234567-0123-4123-8123-0123456789ab:3000' }), /ACCEPTANCE_SPEC_INVALID/);
  assert.equal(docker.calls.length, 0);
  await assert.rejects(runDeliveryAcceptance({ trust: trustedLocalFixtureMode,
    artifactsDir: '/not-used-by-this-test', spec }), /ACCEPTANCE_SPEC_INVALID/);
});

test('acceptance requires meaningful predicates, checks types and permits optional observations', () => {
  const check = (item: AcceptanceRequest) => validateAcceptanceSpec({
    ...twoPhaseSpec, phases: [{ name: 'first', requests: [item, { ...request, id: 'extra', required: false }] }],
  });
  assert.doesNotThrow(() => check(request));
  assert.doesNotThrow(() => check({ ...request, expect: { json: { path: '', equals: null } } }));
  assert.doesNotThrow(() => check({ ...request, expect: { json: { path: 'result' } } }));
  for (const expect of [{}, { statusIn: [] }, { statusIn: [0] }, { headerEquals: {} }, { textIncludes: '' },
    { json: {} }, { json: { path: '' } }, { json: { path: '', type: 'unknown' } }, { status: 700 }]) {
    assert.throws(() => check({ ...request, expect } as AcceptanceRequest), /ACCEPTANCE_SPEC_INVALID/);
  }
  assert.throws(() => check({ ...request, required: 'false' } as unknown as AcceptanceRequest), /ACCEPTANCE_SPEC_INVALID/);
  const response = new Response('null');
  assert.equal(evaluateAcceptanceResponse({ ...request, expect: { json: { path: '', type: 'object' } } },
    response, 'null'), 'JSON_TYPE_MISMATCH');
  assert.equal(evaluateAcceptanceResponse({ ...request, expect: { headerEquals: { 'x-required': '' } } },
    response, 'null'), 'HEADER_MISMATCH');
});
