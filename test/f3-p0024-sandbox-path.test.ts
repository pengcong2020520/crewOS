import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { TEST_SANDBOX_PATH_CONTRACT } from '../apps/server/src/agents/role-profile.js';
import { PiAgentExecutor } from '../apps/server/src/agents/pi-agent-executor.js';
import { DEFAULT_NODE_IMAGE, DockerNodeSandbox, type SandboxRunFile } from '../apps/server/src/sandbox/docker-node.js';
import { CrewDb } from '../apps/server/src/store/db.js';
import { prepareRoleWorkspace } from '../packages/core-guard/src/access.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { OfflinePiSession } from './helpers/offline-pi.js';

const exec = promisify(execFile);
const acceptance = { id: 'F3-P0024-PATH-01', version: 2, type: 'requirement_acceptance' } as const;
const outputs = [
  { id: 'app_server', path: 'app/server.mjs' },
  { id: 'app_tests', path: 'tests/server.test.mjs' },
];

test(`${acceptance.id} v${acceptance.version} (${acceptance.type}): shared role context states the runtime-independent test sandbox path contract`, async t => {
  assert.match(TEST_SANDBOX_PATH_CONTRACT, /\/work\/<relative>/);
  assert.match(TEST_SANDBOX_PATH_CONTRACT, /以 \/work 作为测试命令工作目录/);
  assert.match(TEST_SANDBOX_PATH_CONTRACT, /new URL\('\.\.\/app\/server\.mjs', import\.meta\.url\)/);
  assert.match(TEST_SANDBOX_PATH_CONTRACT, /不要.*\/work\/outputs.*硬编码/s);
  assert.doesNotMatch(TEST_SANDBOX_PATH_CONTRACT, /acp/i);
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-f3-pi-prompt-'));
  const db = new CrewDb(path.join(root, 'data/state.sqlite'));
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const pack = await loadCrewPack(path.resolve('crews/mvp-fullstack-crew'));
  pack.manifest.roles.find((role) => role.id === 'fullstack-builder')!.runtime = 'pi';
  const node = pack.workflow.nodes.find((item) => item.id === 'implement_app')!;
  const project = db.createProject({ title: 'Path contract', demand: '交付合成应用', chatId: 'chat', rootId: 'root',
    ownerId: 'owner', packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: await hashPack(pack.dir),
    entryNodeId: node.id, budgetLimitUsd: 2.5, stepLimitUsd: .45 });
  db.emitEvent(project.id, 'gate_decision', { nodeId: 'gate_kickoff', actorId: 'owner', decision: 'approve', answers: {} });
  const workspace = await prepareRoleWorkspace(root, pack.manifest.id, project.id, node.role!, pack.dir);
  for (const id of node.dependsOnArtifacts ?? []) {
    const file = path.join(workspace.artifactsDir, pack.manifest.artifacts.find((item) => item.id === id)!.path);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, id === 'clarify_questions' ? '[]' : '# 合成上游');
  }
  let capturedPrompt = '';
  const executor = new PiAgentExecutor(db, {
    providerId: 'opencode-go', modelId: 'gpt-6-luna', apiKey: 'fixture',
    sandbox: { preflight: async () => {}, runTests: async () => { throw new Error('TEST_NOT_CALLED'); } },
    createSession: async (factory) => new OfflinePiSession(factory, async (_session, prompt) => {
      capturedPrompt = prompt;
      throw new Error('CAPTURE_ONLY');
    }),
  });
  await assert.rejects(executor.execute({ project, node, workspace, pack, idempotencyKey: 'f3-path',
    signal: new AbortController().signal }), /CAPTURE_ONLY/);
  assert.ok(capturedPrompt.includes(TEST_SANDBOX_PATH_CONTRACT));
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
