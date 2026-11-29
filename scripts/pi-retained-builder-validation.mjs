import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CrewDb } from '../dist/apps/server/src/store/db.js';
import { WorkflowRunner } from '../dist/apps/server/src/engine/workflow.js';
import { DockerNodeSandbox } from '../dist/apps/server/src/sandbox/docker-node.js';
import { prepareRoleWorkspace } from '../dist/packages/core-guard/src/access.js';
import { loadCrewPack } from '../dist/packages/protocol/src/crew.js';
import { hashPack } from '../dist/packages/protocol/src/hash.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataRoot = await realpath(path.join(repoRoot, 'data'));
const retained = process.argv[2] ? await realpath(process.argv[2]) : '';
if (!retained.startsWith(`${dataRoot}${path.sep}pi-five-role-local-`)) throw new Error('RETAINED_PREFLIGHT_PATH_INVALID');
const projects = (await readdir(path.join(retained, 'workspace'), { withFileTypes: true }))
  .filter((entry) => entry.isDirectory());
if (projects.length !== 1) throw new Error('RETAINED_PREFLIGHT_PROJECT_INVALID');
const retainedProjectId = projects[0].name;
const retainedArtifacts = path.join(retained, 'workspace', retainedProjectId, 'artifacts');
const draftDir = path.join(retained, 'workspace', retainedProjectId,
  'roles/fullstack-builder/scratch/.agent-tools/implement_app');
const root = await mkdtemp(path.join(dataRoot, 'pi-builder-zero-model-'));
let db;
try {
  const packDir = path.join(root, 'crews/mvp-fullstack-crew');
  await cp(path.join(repoRoot, 'crews/mvp-fullstack-crew'), packDir, { recursive: true });
  const pack = await loadCrewPack(packDir);
  db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const project = db.createProject({ title: '保留草稿零模型发布校验', demand: '合成待办清单',
    chatId: 'offline-check', rootId: 'offline-check', ownerId: 'offline-owner',
    packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: await hashPack(pack.dir),
    entryNodeId: 'implement_app', budgetLimitUsd: 2.5, stepLimitUsd: .8 });
  const node = pack.workflow.nodes.find((item) => item.id === 'implement_app');
  assert.ok(node);
  const workspace = await prepareRoleWorkspace(root, pack.manifest.id, project.id, node.role, pack.dir);
  for (const id of node.dependsOnArtifacts ?? []) {
    const artifact = pack.manifest.artifacts.find((item) => item.id === id);
    assert.ok(artifact);
    const target = path.join(workspace.artifactsDir, artifact.path);
    await mkdir(path.dirname(target), { recursive: true });
    await cp(path.join(retainedArtifacts, artifact.path), target);
  }
  const outputs = {};
  const draftHashes = {};
  for (const id of node.outputs ?? []) {
    const artifact = pack.manifest.artifacts.find((item) => item.id === id);
    assert.ok(artifact);
    const content = await readFile(path.join(draftDir, artifact.path), 'utf8');
    outputs[id] = content;
    draftHashes[id] = createHash('sha256').update(content).digest('hex');
  }
  // Limit this disposable harness to the builder: audit and delivery are not
  // claimed by a zero-model check of a retained builder draft.
  node.next = 'done';
  let fixtureReads = 0;
  const executor = { execute: async () => { fixtureReads++; return { artifacts: outputs, costUsd: 0 }; } };
  const runner = new WorkflowRunner(db, root, pack, executor, undefined, new DockerNodeSandbox());
  const result = await runner.resume(project.id);
  assert.equal(result.status, 'done');
  assert.equal(fixtureReads, 1);
  const checkpoint = db.raw.prepare("SELECT 1 FROM step_checkpoints WHERE project_id=? AND node_id='implement_app' AND status='done'")
    .get(project.id);
  assert.ok(checkpoint);
  const sandbox = db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='sandbox_test' ORDER BY seq DESC LIMIT 1")
    .get(project.id);
  assert.ok(sandbox);
  const tested = JSON.parse(sandbox.payload_json);
  const tests = Number(tested.output.match(/(?:^|\n)ℹ tests (\d+)/)?.[1] ?? 0);
  const passed = Number(tested.output.match(/(?:^|\n)ℹ pass (\d+)/)?.[1] ?? 0);
  assert.equal(tested.exitCode, 0);
  assert.ok(tests >= 8 && passed === tests);
  for (const id of node.outputs ?? []) {
    const artifact = pack.manifest.artifacts.find((item) => item.id === id);
    const formal = await readFile(path.join(workspace.artifactsDir, artifact.path));
    assert.equal(createHash('sha256').update(formal).digest('hex'), draftHashes[id]);
  }
  console.log(JSON.stringify({ outcome: 'pass', modelCalls: 0, fixtureReads,
    builderCheckpoint: true, sandbox: { exitCode: tested.exitCode, tests, passed }, draftHashes }));
} finally {
  db?.close();
  await rm(root, { recursive: true, force: true });
}
