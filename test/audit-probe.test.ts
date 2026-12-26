import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { DockerAuditProbe, validateAuditSpec } from '../apps/server/src/eval/audit-probe.js';
import { acceptanceDraftIssue } from '../apps/server/src/agents/external-role-context.js';
import { publicFailureSummary } from '../apps/server/src/gateway/public-error.js';
import { validateAcceptancePlan } from '../apps/server/src/eval/audit-spec.js';
import { tierAcceptance } from '../apps/server/src/eval/complexity-tiers.js';
import { hashSourceArtifacts } from '../packages/protocol/src/source-hash.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import type { ProjectRow } from '../apps/server/src/store/db.js';
import type { ContainerProbeDockerCommand } from '../apps/server/src/eval/container-acceptance.js';

test('draft and workflow apply the same policy and publish only stable error codes', () => {
  const readOnly = tierAcceptance('simple');
  const statusOnly = structuredClone(readOnly);
  for (const phase of statusOnly.phases) for (const r of phase.requests) r.expect = { status: r.expect.status };
  const code = (value: unknown, policy: 'basic' | 'probe' | 'release') =>
    acceptanceDraftIssue('contract', JSON.stringify(value), policy)?.code;
  assert.equal(code(statusOnly, 'basic'), undefined);
  assert.equal(code(readOnly, 'probe'), undefined);
  assert.equal(code(readOnly, 'release'), 'ACCEPTANCE_COVERAGE_MISSING: contract');
  assert.equal(code(tierAcceptance('medium'), 'release'), undefined);
  assert.equal(acceptanceDraftIssue('contract', '{', 'release')?.code, 'ACCEPTANCE_SPEC_INVALID: contract');
  for (const policy of ['probe', 'release'] as const) {
    assert.equal(code(statusOnly, policy), 'ACCEPTANCE_COVERAGE_MISSING: contract');
    assert.throws(() => validateAcceptancePlan(statusOnly, policy), /ACCEPTANCE_COVERAGE_MISSING/);
  }
  const summary = publicFailureSummary(new Error('ACCEPTANCE_COVERAGE_MISSING: private note'));
  assert.match(summary, /^ACCEPTANCE_COVERAGE_MISSING/);
  assert.doesNotMatch(summary, /private note/);
});

test('release coverage rejects a status-only plan, optional readback, missing denial and unsafe transport', () => {
  const spec = () => structuredClone(tierAcceptance('medium'));
  validateAuditSpec(spec(), true);
  validateAuditSpec(tierAcceptance('complex'), true);
  validateAuditSpec(tierAcceptance('simple'), false);
  for (const change of ['only-status', 'optional', 'no-restart', 'no-denial', 'no-write', 'host', 'slash', 'body']) {
    const value = spec();
    for (const phase of value.phases) {
      if (change === 'no-restart') delete phase.restart;
      for (const r of phase.requests) {
        if (change === 'only-status') r.expect = { status: r.expect.status };
        if (change === 'optional' && phase.restart) r.required = false;
        if (change === 'no-denial' && r.expect.status! >= 400) r.required = false;
        if (change === 'no-write' && r.method !== 'GET' && r.expect.status! < 300) r.required = false;
        if (change === 'host') r.headers = { Host: 'example.invalid' };
        if (change === 'slash') r.path = '//example.invalid';
        if (change === 'body' && r.method === 'GET') r.body = 'invalid';
      }
    }
    assert.throws(() => validateAuditSpec(value, true), /ACCEPTANCE_/, change);
  }
});

test('audit mounts only approved bytes, uses rootless loopback and removes data on restart and cancellation', async t => {
  const pack = await loadCrewPack(path.resolve('crews/mvp-fullstack-crew'));
  const node = pack.workflow.nodes.find(n => n.id === 'independent_audit')!;
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-audit-http-'));
  const artifactsDir = path.join(root, 'artifacts');
  t.after(() => rm(root, { recursive: true, force: true }));
  const items = await Promise.all(node.validatorConfig!.auditor_verified_real_files!.sourceArtifacts!.map(async id => {
    const rel = pack.manifest.artifacts.find(a => a.id === id)!.path;
    const target = path.join(artifactsDir, rel);
    await mkdir(path.dirname(target), { recursive: true });
    const bytes = Buffer.from('synthetic-' + id);
    await writeFile(target, bytes);
    return { id, bytes };
  }));
  await writeFile(path.join(artifactsDir, 'private.txt'), 'private');
  const input = { pack, node, sourceHash: hashSourceArtifacts(items), artifactsDir, spec: tierAcceptance('medium'),
    project: { id: 'synthetic' } as ProjectRow };
  const inaccurate = { ...input, sourceHash: 'stale', signal: new AbortController().signal };
  const noDocker = new DockerAuditProbe(undefined, { run: async () => { throw Error('unexpected docker'); } });
  await assert.rejects(noDocker.run(inaccurate), /ACCEPTANCE_SOURCE_CHANGED/);
  const rootful = new DockerAuditProbe(undefined, { run: async () => '[]' });
  await assert.rejects(rootful.run({ ...input, signal: inaccurate.signal }), /ACCEPTANCE_ROOTLESS_REQUIRED/);
  for (const fail of ['none', 'cancel', 'restart', 'cleanup']) {
    const controller = new AbortController();
    const calls: string[][] = [];
    const docker: ContainerProbeDockerCommand = { run: async (args, signal) => {
      calls.push(args);
      if (args[0] === 'info') return '["name=rootless"]';
      if (args[0] === 'restart' && fail === 'restart') throw Error('unavailable');
      if (args[0] === 'volume' && args[1] === 'rm' && fail === 'cleanup') throw Error('busy');
      if (args[0] !== 'run') return '';
      assert.ok(args.includes('--read-only'));
      assert.ok(args.includes('--pull=never'));
      if (args.includes('--network=none')) {
        assert.ok(args.includes('--user=65534:65534'));
        const mount = args.find(a => a.startsWith('type=bind'));
        if (mount) {
          assert.ok(mount.endsWith(',target=/work/app,readonly'));
          const app = mount.split('source=')[1]!.split(',')[0]!;
          assert.deepEqual((await readdir(app)).sort(), ['public', 'server.mjs']);
          assert.equal(await readFile(path.join(app, 'server.mjs'), 'utf8'), 'synthetic-app_server');
          if (fail === 'cancel') { controller.abort(); signal?.throwIfAborted(); }
        }
        return 'container-id';
      }
      assert.ok(args.some(a => a.startsWith('container:crewos-audit-')));
      assert.ok(!args.includes('--mount'));
      const wire = args.find(a => a.startsWith('CREWOS_PROBE_SPEC='))!;
      assert.doesNotMatch(wire, /"expect":|"description":/);
      const requests = JSON.parse(wire.slice('CREWOS_PROBE_SPEC='.length)).requests as { id: string }[];
      return JSON.stringify(requests.map(({ id }) => ({ id, status: 200, headers: {}, text: '{}', durationMs: 1 })));
    } };
    const probe = new DockerAuditProbe(undefined, docker);
    const run = probe.run({ ...input, signal: controller.signal });
    if (fail === 'cancel') await assert.rejects(run, { name: 'AbortError' });
    else if (fail === 'cleanup') await assert.rejects(run, /ACCEPTANCE_CLEANUP_FAILED/);
    else {
      const result = await run;
      assert.equal(result.verdict, 'failed');
      if (fail === 'none') assert.equal(result.app.restarts, 1);
      else assert.equal(result.infrastructureError, 'ACCEPTANCE_PROBE_FAILED');
    }
    assert.deepEqual(calls.at(-1)!.slice(0, 2), ['volume', 'rm']);
    assert.ok(calls.filter(a => a[0] === 'rm').length >= 2);
    assert.deepEqual(await readdir(root), ['artifacts']);
  }
});
