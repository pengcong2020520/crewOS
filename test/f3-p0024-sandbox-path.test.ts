import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { renderAcpRoleBootstrap } from '../apps/server/src/agents/acp-role-bootstrap.js';
import { DEFAULT_NODE_IMAGE, DockerNodeSandbox, type SandboxRunFile } from '../apps/server/src/sandbox/docker-node.js';
import type { RoleProfile } from '../apps/server/src/agents/role-profile.js';

const exec = promisify(execFile);
const acceptance = { id: 'F3-P0024-PATH-01', version: 1, type: 'requirement_acceptance' } as const;
const profile: RoleProfile = {
  role: { id: 'builder', runtime: 'acp:codex', readDirs: [], writeDirs: ['app', 'tests'], skills: [] },
  name: 'Builder', identity: 'Builder identity', soul: 'Build approved code', instructions: 'Write declared outputs',
  skills: [], wiki: [],
};
const outputs = [
  { id: 'app_server', path: 'app/server.mjs' },
  { id: 'app_tests', path: 'tests/server.test.mjs' },
];

test(`${acceptance.id} v${acceptance.version} (${acceptance.type}): native role context distinguishes ACP output and test roots`, () => {
  const bootstrap = renderAcpRoleBootstrap(profile, { packId: 'test-crew', packHash: 'a'.repeat(64), outputs }).content;
  assert.match(bootstrap, /\/work\/outputs\/app\/server\.mjs/);
  assert.match(bootstrap, /\/work\/outputs\/tests\/server\.test\.mjs/);
  assert.match(bootstrap, /测试.*\/work\/app\/server\.mjs/s);
  assert.match(bootstrap, /测试.*\/work\/tests\/server\.test\.mjs/s);
  assert.match(bootstrap, /new URL\('\.\.\/app\/server\.mjs', import\.meta\.url\)/);
  assert.match(bootstrap, /不要.*硬编码.*\/work\/outputs/s);
});

test(`${acceptance.id} v${acceptance.version}: fixed sandbox mounts staged relative paths at /work without an outputs alias`, async t => {
  const stage = await realpath(await mkdtemp(path.join(tmpdir(), 'crewos-f3-p0024-')));
  t.after(() => rm(stage, { recursive: true, force: true }));
  await mkdir(path.join(stage, 'app'));
  await mkdir(path.join(stage, 'tests'));
  await writeFile(path.join(stage, outputs[0]!.path), 'export const answer = 42;\n');
  await writeFile(path.join(stage, outputs[1]!.path),
    "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\n"
    + "test('same-source relative import', async () => { const { answer } = await import(new URL('../app/server.mjs', import.meta.url)); assert.equal(answer, 42); });\n");

  let testStarted = false;
  const fake: SandboxRunFile = async (_docker, args) => {
    if (args[0] === 'rm') return { stdout: '', stderr: '' };
    assert(args.includes('--workdir=/work'));
    const mounts = args.filter(arg => arg.startsWith('type=bind,'));
    assert.deepEqual(mounts, [`type=bind,source=${stage},target=/work,readonly`]);
    assert(!args.some(arg => arg.includes('target=/work/outputs')));
    assert(args.includes('--read-only'));
    assert(args.includes('--network=none'));
    assert(args.includes('--user=65534:65534'));
    if (args.includes('--eval')) {
      const bytes = await readFile(path.join(stage, args.at(-1)!));
      return { stdout: createHash('sha256').update(bytes).digest('hex'), stderr: '' };
    }
    testStarted = true;
    assert.deepEqual(args.slice(args.indexOf(DEFAULT_NODE_IMAGE) + 1), ['node', '--test', 'tests/server.test.mjs']);
    // The real bind mount maps /work/<relative> to stage/<relative>.
    await access(path.join(stage, 'app/server.mjs'));
    await assert.rejects(access(path.join(stage, 'outputs/app/server.mjs')), { code: 'ENOENT' });
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = await exec(process.execPath, ['--test', 'tests/server.test.mjs'], { cwd: stage, env });
    return { stdout: result.stdout, stderr: result.stderr };
  };
  const result = await new DockerNodeSandbox(undefined, 'fixture-docker', fake).runTests(stage, ['node', '--test', 'tests/server.test.mjs']);
  assert(testStarted);
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /same-source relative import/);
});
