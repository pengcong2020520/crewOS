import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AcpCodexExecutor } from '../apps/server/src/agents/acp-codex-executor.js';
import { prepareMacAcpSandbox } from '../apps/server/src/agents/acp-os-sandbox.js';
import { RuntimeExecutorRouter } from '../apps/server/src/agents/runtime-executor-router.js';
import { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { CrewDb } from '../apps/server/src/store/db.js';
import { prepareRoleWorkspace } from '../packages/core-guard/src/access.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';

const fakeAgent = path.join(process.cwd(), 'test/fixtures/fake-acp-agent.mjs');

async function setup(scenario: string, offlineSandbox = false) {
  const parent = offlineSandbox ? path.join(process.cwd(), 'data') : tmpdir();
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, 'crewos-acp-test-'));
  const packDir = path.join(root, 'crews/mvp-brief-spec-crew');
  await cp(path.join(process.cwd(), 'crews/mvp-brief-spec-crew'), packDir, { recursive: true });
  const manifestFile = path.join(packDir, 'crew.yaml');
  await writeFile(manifestFile, (await readFile(manifestFile, 'utf8')).replace('runtime: messages-tool-use', 'runtime: acp:codex'));
  const pack = await loadCrewPack(packDir);
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const project = db.createProject({ title: 'ACP 测试', demand: '只写范围说明和空问题数组',
    chatId: 'test-chat', rootId: 'test-root', ownerId: 'owner', packId: pack.manifest.id,
    packVersion: pack.manifest.version, packHash: await hashPack(pack.dir), entryNodeId: pack.workflow.entry,
    budgetLimitUsd: 2.5, stepLimitUsd: .45 });
  const node = pack.workflow.nodes.find((item) => item.id === 'clarify_scope')!;
  const workspace = await prepareRoleWorkspace(root, pack.manifest.id, project.id, node.role!, pack.dir);
  const executor = new AcpCodexExecutor(db, { agentScript: fakeAgent, agentArgs: [scenario],
    ...(offlineSandbox ? { offlineSandboxPreflight: true } : { testOnlyUnconfinedAgent: true }) });
  const controller = new AbortController();
  const execute = () => executor.execute({ project, node, workspace, pack, idempotencyKey: `${project.id}:${node.id}`, signal: controller.signal });
  return { root, db, pack, project, node, workspace, executor, controller, execute };
}

test('ACP refuses a real child without a verified OS sandbox profile', async () => {
  const state = await setup('success', true);
  try {
    const executor = new AcpCodexExecutor(state.db, { agentScript: fakeAgent });
    await assert.rejects(executor.execute({ project: state.project, node: state.node,
      workspace: state.workspace, pack: state.pack, idempotencyKey: 'sandbox-required',
      signal: state.controller.signal }),
    process.platform === 'darwin' ? /ACP_OS_SANDBOX_PROFILE_REQUIRED/ : /ACP_OS_SANDBOX_UNAVAILABLE/);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('macOS offline ACP fixture completes a handshake behind real host and child-process file denials',
  { skip: process.platform !== 'darwin' }, async () => {
    const state = await setup('success', true);
    try {
      const result = await state.execute();
      assert.equal(result.costUsd, .001);
      assert.equal(state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='acp_sandbox_started'")
        .get(state.project.id)!.n, 1);
    } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
  });

test('macOS rejects permissive or changed ACP profiles before starting an agent',
  { skip: process.platform !== 'darwin' }, async () => {
    await mkdir(path.join(process.cwd(), 'data'), { recursive: true });
    const root = await mkdtemp(path.join(process.cwd(), 'data/crewos-acp-profile-'));
    const stage = path.join(root, 'stage');
    const profile = path.join(root, 'acp.sb');
    await mkdir(stage);
    try {
      const body = '(version 1) (allow default)';
      await writeFile(profile, body, { mode: 0o600 });
      const agentPath = path.join(process.cwd(), 'node_modules/@agentclientprotocol/codex-acp/dist/index.js');
      const run = (sha256: string) => prepareMacAcpSandbox({ stage, agentPath, repoRoot: process.cwd(),
        profile: { path: profile, sha256 } });
      await assert.rejects(run('0'.repeat(64)), /ACP_SANDBOX_PROFILE_CHANGED/);
      await assert.rejects(run(createHash('sha256').update(body).digest('hex')), /ACP_SANDBOX_PROFILE_UNSAFE/);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

test('ACP stdio agent reads its declared skill and returns only declared outputs with a USD cost', async () => {
  const state = await setup('success');
  try {
    const result = await state.execute();
    assert.equal(result.costUsd, .001);
    assert.deepEqual(Object.keys(result.artifacts).sort(), ['clarify_questions', 'scope_brief']);
    assert.match(result.artifacts.scope_brief!, /环境越权变量数量：0/);
    assert.equal(state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_tool_call'")
      .get(state.project.id)!.n, 2);
    assert.equal(state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='acp_sandbox_started'")
      .get(state.project.id)!.n, 0);
    await assert.rejects(access(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md')));
  } finally { state.db.close(); }
});

test('runtime router selects declared ACP and never falls back for an unavailable runtime', async () => {
  const state = await setup('success');
  try {
    let directCalls = 0;
    const direct = { async execute() { directCalls++; return { artifacts: {}, costUsd: 0 }; } };
    const input = { project: state.project, node: state.node, workspace: state.workspace,
      pack: state.pack, idempotencyKey: 'route-test', signal: state.controller.signal };
    const router = new RuntimeExecutorRouter({ messages: direct, acpCodex: state.executor });
    assert.equal((await router.execute(input)).costUsd, .001);
    assert.equal(directCalls, 0);
    state.pack.manifest.roles[0]!.runtime = 'acp:hermes';
    assert.throws(() => router.execute(input), /RUNTIME_UNAVAILABLE: acp:hermes/);
    state.pack.manifest.roles[0]!.runtime = 'openclaw';
    assert.throws(() => router.execute(input), /RUNTIME_UNAVAILABLE: openclaw/);
    state.pack.manifest.roles[0]!.runtime = 'pi';
    assert.throws(() => router.execute(input), /RUNTIME_UNAVAILABLE: pi/);
    assert.equal(directCalls, 0);
  } finally { state.db.close(); }
});

test('ACP output reaches the normal workflow gate and is checked against collected hashes', async () => {
  const state = await setup('success');
  try {
    const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor);
    assert.equal((await runner.resume(state.project.id)).status, 'waiting_gate');
    assert.match(await readFile(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md'), 'utf8'), /范围说明/);
    assert.equal(state.db.getProject(state.project.id)?.spent_usd, .001);
    assert.equal(state.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?')
      .get(state.project.id)!.n, 1);
    await writeFile(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md'), 'tampered');
    assert.throws(() => runner.submitGate(state.project.id, 'owner', 'approve'), /GATE_ARTIFACT_TAMPERED/);
  } finally { state.db.close(); }
});

test('ACP denies client permissions and filesystem requests even when agent continues', async () => {
  for (const scenario of ['permission', 'fs_request', 'wrong_session', 'symlink', 'missing_cost']) {
    const state = await setup(scenario);
    try {
      await assert.rejects(state.execute(), /ACP_(?:PERMISSION_REQUESTED|CLIENT_METHOD_DENIED|SESSION_CROSSING|COST_UNKNOWN)|SYMLINK_PATH/);
      await assert.rejects(access(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md')));
    } finally { state.db.close(); }
  }
});

test('ACP budget crossing pauses workflow, bills the known amount and publishes no artifact', async () => {
  const state = await setup('over_budget');
  try {
    const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor);
    assert.equal((await runner.resume(state.project.id)).status, 'budget_paused');
    assert.equal(state.db.getProject(state.project.id)?.spent_usd, 1);
    assert.equal(state.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?')
      .get(state.project.id)!.n, 0);
    await assert.rejects(access(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md')));
  } finally { state.db.close(); }
});

test('ACP cancellation and crash do not return an accepted output', async () => {
  for (const scenario of ['wait_cancel', 'crash']) {
    const state = await setup(scenario);
    try {
      if (scenario === 'wait_cancel') setTimeout(() => state.controller.abort(new Error('PROJECT_STOPPED')), 100);
      await assert.rejects(state.execute(), scenario === 'wait_cancel' ? /ACP_ABORTED/ : /ACP_RUNTIME_FAILED/);
      await assert.rejects(access(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md')));
    } finally { state.db.close(); }
  }
});
