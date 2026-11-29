import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgentSession, AgentSessionEvent, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { createPrivateSession, PiAgentExecutor } from '../apps/server/src/agents/pi-agent-executor.js';
import { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import type { NodeSandbox, SandboxResult } from '../apps/server/src/sandbox/docker-node.js';
import { CrewDb } from '../apps/server/src/store/db.js';
import { prepareRoleWorkspace } from '../packages/core-guard/src/access.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';

class FakePiSession {
  private listeners = new Set<(event: AgentSessionEvent) => void>();
  readonly state = { messages: [] };
  aborted = false;
  readonly called: string[] = [];
  lastPrompt = '';
  lastTestError = '';
  constructor(readonly tools: ToolDefinition[], readonly scenario: string) {}
  subscribe(listener: (event: AgentSessionEvent) => void): () => void {
    this.listeners.add(listener); return () => { this.listeners.delete(listener); };
  }
  private emit(event: AgentSessionEvent): void { for (const listener of this.listeners) listener(event); }
  async abort(): Promise<void> { this.aborted = true; }
  dispose(): void {}
  private async call(name: string, id: string, args: Record<string, unknown>): Promise<unknown> {
    this.called.push(name);
    this.emit({ type: 'tool_execution_start', toolName: name, toolCallId: id, args });
    const tool = this.tools.find((item) => item.name === name)!;
    return tool.execute(id, args, undefined, undefined, {} as never);
  }
  private charge(cost = .002, model = 'gpt-6-luna', provider = true): void {
    this.emit({ type: 'message_end', message: { role: 'assistant', model,
      usage: { input: 100, output: 30, cacheRead: 10, cacheWrite: 0,
        cost: { total: cost, totalFromProvider: provider } }, stopReason: 'stop' } as never });
  }
  async prompt(prompt: string): Promise<void> {
    this.lastPrompt = prompt;
    if (this.scenario === 'stop') {
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => { if (this.aborted) { clearInterval(timer); resolve(); } }, 5);
      });
      return;
    }
    if (this.scenario === 'unknown_cost') { this.charge(.002, 'unknown-model', false); return; }
    if (this.scenario === 'budget') { this.charge(1); return; }
    if (this.scenario === 'round_limit') { for (let n = 0; n < 25; n++) this.charge(.000001); return; }
    this.charge();
    if (this.scenario.startsWith('builder_')) {
      await this.call('load_skill', 'builder-skill', { skill: 'tdd-slice-implementation' });
      await this.call('write_file', 'builder-server', { scope: 'output', artifact_id: 'app_server',
        content: 'export function status() { return 503; }\n' });
      await this.call('write_file', 'builder-html', { scope: 'output', artifact_id: 'app_html',
        content: '<!doctype html><title>Pi test</title>\n' });
      await this.call('write_file', 'builder-tests', { scope: 'output', artifact_id: 'app_tests',
        content: "import { test } from 'node:test';\ntest('status', () => {});\n" });
      try { await this.call('test', 'builder-failed-test', {}); }
      catch (error) { this.lastTestError = String(error); }
      if (this.scenario === 'builder_many_retests' || this.scenario === 'builder_repair_exhaustion') {
        const failures = this.scenario === 'builder_many_retests' ? 5 : 9;
        for (let n = 2; n <= failures; n++) {
          await assert.rejects(this.call('test', `builder-failed-test-${n}`, {}), /TOOL_TEST_FAILED/);
        }
        assert.equal(this.aborted, this.scenario === 'builder_repair_exhaustion');
        if (this.scenario === 'builder_repair_exhaustion') { this.charge(); return; }
        await this.call('edit_file', 'builder-after-retries-fix', { scope: 'output', artifact_id: 'app_server',
          before: 'return 503', after: 'return 200' });
        await this.call('test', 'builder-after-retries-pass', {});
        this.charge();
        return;
      }
      if (['builder_infra', 'builder_invalid_exit', 'builder_docker_cli_exit', 'builder_timeout']
        .includes(this.scenario)) {
        assert.match(this.lastTestError, this.scenario === 'builder_timeout'
          ? /PI_TEST_TIMEOUT/ : /PI_TEST_SANDBOX_UNAVAILABLE/);
        this.charge();
        return;
      }
      assert.match(this.lastTestError, /TOOL_TEST_FAILED:.*expected 200 got 503/s);
      await this.call('edit_file', 'builder-fix', { scope: 'output', artifact_id: 'app_server',
        before: 'return 503', after: 'return 200' });
      if (this.scenario === 'builder_fix') await this.call('test', 'builder-passed-test', {});
      this.charge();
      return;
    }
    if (this.scenario === 'audit_receipt') {
      await this.call('load_skill', 'audit-skill', { skill: 'adversarial-verify-and-audit' });
      await this.call('write_file', 'audit-report', { scope: 'output', artifact_id: 'audit_report',
        content: 'VERDICT: PASS\napp/server.mjs\napp/public/index.html\ntests/server.test.mjs\n独立沙箱 8/8。' });
      this.charge();
      return;
    }
    if (this.scenario.startsWith('design_')) {
      await this.call('load_skill', 'design-skill', { skill: 'executable-prd-and-contract' });
      if (this.scenario === 'design_limit') {
        for (let n = 1; n <= 5; n++) {
          await assert.rejects(this.call('read_file', `design-denied-${n}`,
            { scope: 'input', artifact_id: 'undeclared_secret' }), /TOOL_INPUT_NOT_DECLARED/);
          assert.equal(this.aborted, n === 5);
        }
        return;
      }
      await assert.rejects(this.call('read_file', 'design-missing-scratch',
        { scope: 'scratch', path: 'wiki/WIKI.md' }), /角色 Wiki 已在提示中，不支持 read_file scope=wiki/);
      await assert.rejects(this.call('read_file', 'design-denied-1',
        { scope: 'input', artifact_id: 'undeclared_secret' }), /TOOL_INPUT_NOT_DECLARED/);
      assert.equal(this.aborted, false);
      const corrected = await this.call('read_file', 'design-corrected',
        { scope: 'input', artifact_id: 'scope_brief' });
      assert.match(JSON.stringify(corrected), /合成范围基线/);
      await this.call('read_file', 'design-questions', { scope: 'input', artifact_id: 'clarify_questions' });
      await this.call('write_file', 'design-output', { scope: 'output', artifact_id: 'system_spec',
        content: '# 系统契约\n\nconst Signup = z.object({ name: z.string() });\n\n```mermaid\nflowchart TD\nA-->B\n```' });
      this.charge();
      return;
    }
    await this.call('load_skill', 'skill-1', { skill: 'scope-clarify-and-dispatch' });
    await this.call('write_file', 'scratch-1', { scope: 'scratch', path: 'notes.txt', content: '初稿' });
    await this.call('read_file', 'scratch-2', { scope: 'scratch', path: 'notes.txt' });
    await this.call('edit_file', 'scratch-3', { scope: 'scratch', path: 'notes.txt', before: '初稿', after: '终稿' });
    await this.call('write_file', 'output-1', { scope: 'output', artifact_id: 'scope_brief', content: 'Pi 范围说明' });
    if (this.scenario === 'malformed_then_fix') {
      await assert.rejects(this.call('submit_questions', 'bad-questions', { questions: [{ id: 'q1' }] }), /CLARIFY_QUESTION_INVALID/);
    }
    if (this.scenario === 'malformed_question_write_then_fix') {
      await assert.rejects(this.call('write_file', 'bad-question-write', { scope: 'output',
        artifact_id: 'clarify_questions', content: '{"not":"an array"}' }), /PI_QUESTIONS_USE_SUBMIT_TOOL/);
    }
    await this.call('submit_questions', 'questions-1', { questions: [] });
    this.charge();
  }
}

async function setup(scenario = 'success', nodeId = 'clarify_scope') {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-pi-test-'));
  const packDir = path.join(root, 'crews/mvp-brief-spec-crew');
  await cp(path.join(process.cwd(), 'crews/mvp-brief-spec-crew'), packDir, { recursive: true });
  const manifestFile = path.join(packDir, 'crew.yaml');
  await writeFile(manifestFile, (await readFile(manifestFile, 'utf8')).replaceAll('runtime: messages-tool-use', 'runtime: pi'));
  const pack = await loadCrewPack(packDir);
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const project = db.createProject({ title: 'Pi 测试', demand: '写范围说明和空问题数组',
    chatId: 'test-chat', rootId: 'test-root', ownerId: 'owner', packId: pack.manifest.id,
    packVersion: pack.manifest.version, packHash: await hashPack(pack.dir), entryNodeId: nodeId,
    budgetLimitUsd: 2.5, stepLimitUsd: .45 });
  const node = pack.workflow.nodes.find((item) => item.id === nodeId)!;
  const workspace = await prepareRoleWorkspace(root, pack.manifest.id, project.id, node.role!, pack.dir);
  if (nodeId === 'design_contract') {
    await mkdir(path.join(workspace.artifactsDir, 'brief'), { recursive: true });
    await writeFile(path.join(workspace.artifactsDir, 'brief/scope-brief.md'), '合成范围基线');
    await writeFile(path.join(workspace.artifactsDir, 'brief/questions.json'), '[]');
  }
  const sessions: FakePiSession[] = [];
  const executor = new PiAgentExecutor(db, { providerId: 'opencode-go', modelId: 'gpt-6-luna', apiKey: 'fixture',
    createSession: async ({ tools }) => {
      const read = tools.find((tool) => tool.name === 'read_file');
      if (nodeId === 'clarify_scope') assert.doesNotMatch(JSON.stringify(read?.parameters), /"const":"input"/);
      else assert.match(read?.description ?? '', /scope_brief, clarify_questions/);
      const session = new FakePiSession(tools, scenario);
      sessions.push(session);
      return session as unknown as AgentSession;
    } });
  const controller = new AbortController();
  const execute = () => executor.execute({ project, node, workspace, pack,
    idempotencyKey: `${project.id}:${node.id}`, signal: controller.signal });
  return { root, db, pack, project, node, workspace, sessions, controller, executor, execute };
}

async function setupFullstack(scenario: 'builder_fix' | 'builder_no_retest' | 'builder_many_retests'
  | 'builder_repair_exhaustion' | 'builder_infra'
  | 'builder_invalid_exit' | 'builder_docker_cli_exit' | 'builder_timeout' | 'audit_receipt') {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-pi-fullstack-test-'));
  const packDir = path.join(root, 'crews/mvp-fullstack-crew');
  await cp(path.join(process.cwd(), 'crews/mvp-fullstack-crew'), packDir, { recursive: true });
  const manifestFile = path.join(packDir, 'crew.yaml');
  await writeFile(manifestFile, (await readFile(manifestFile, 'utf8')).replaceAll('runtime: messages-tool-use', 'runtime: pi'));
  const pack = await loadCrewPack(packDir);
  const nodeId = scenario === 'audit_receipt' ? 'independent_audit' : 'implement_app';
  const node = pack.workflow.nodes.find((item) => item.id === nodeId)!;
  if (nodeId === 'implement_app') node.next = 'done';
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const project = db.createProject({ title: 'Pi 五角色工具测试', demand: '合成状态页',
    chatId: 'test-chat', rootId: 'test-root', ownerId: 'owner', packId: pack.manifest.id,
    packVersion: pack.manifest.version, packHash: await hashPack(pack.dir), entryNodeId: nodeId,
    budgetLimitUsd: 2.5, stepLimitUsd: .45 });
  const workspace = await prepareRoleWorkspace(root, pack.manifest.id, project.id, node.role!, pack.dir);
  const source = new Map<string, readonly [string, string]>([
    ['scope_brief', ['brief/scope-brief.md', '合成范围基线']],
    ['clarify_questions', ['brief/questions.json', '[]']],
    ['system_spec', ['specs/system-contract.md', 'const Page = z.object({ status: z.number() });']],
    ['app_server', ['app/server.mjs', 'export function status() { return 200; }']],
    ['app_html', ['app/public/index.html', '<!doctype html><title>Pi test</title>']],
    ['app_tests', ['tests/server.test.mjs', "import { test } from 'node:test'; test('status', () => {});"]],
  ] as const);
  for (const [id, [relative, content]] of source) {
    if (nodeId === 'implement_app' && id.startsWith('app_')) continue;
    const file = path.join(workspace.artifactsDir, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  const passOutput = 'ℹ tests 8\nℹ pass 8\nℹ fail 0\n';
  const failureOutput = `${'noise\n'.repeat(900)}✖ status: expected 200 got 503\n`
    + 'MODEL_API_KEY=fixture-api-key-for-pi\nAuthorization: Bearer private-token\n'
    + 'FEISHU_APP_SECRET=another-secret\n/Users/private/.env.local\n';
  if (nodeId === 'independent_audit') {
    const sourceHash = createHash('sha256');
    for (const id of node.validatorConfig!.auditor_verified_real_files!.sourceArtifacts!) {
      sourceHash.update(id).update(source.get(id)![1]);
    }
    db.emitEvent(project.id, 'audit_sandbox_test', { nodeId, sourceHash: sourceHash.digest('hex'),
      exitCode: 0, timedOut: false, output: `${passOutput}MODEL_API_KEY=do-not-prompt`, durationMs: 1 });
  }
  let sandboxCalls = 0;
  const sandbox: NodeSandbox = { runTests: async (): Promise<SandboxResult> => {
    sandboxCalls++;
    if (scenario === 'builder_infra') throw new Error('MODEL_API_KEY=raw-secret /Users/private/.env.local');
    if (scenario === 'builder_invalid_exit' || scenario === 'builder_docker_cli_exit' || scenario === 'builder_timeout') {
      return { exitCode: scenario === 'builder_invalid_exit' ? -1 : scenario === 'builder_docker_cli_exit' ? 125 : 1,
        output: failureOutput, durationMs: 1, image: 'node@sha256:' + 'a'.repeat(64),
        timedOut: scenario === 'builder_timeout' };
    }
    const failingTests = scenario === 'builder_many_retests' ? 5
      : scenario === 'builder_repair_exhaustion' ? 9 : 1;
    return { exitCode: sandboxCalls <= failingTests ? 1 : 0,
      output: sandboxCalls <= failingTests ? failureOutput : passOutput,
      durationMs: 1, image: 'node@sha256:' + 'a'.repeat(64), timedOut: false };
  } };
  const sessions: FakePiSession[] = [];
  const executor = new PiAgentExecutor(db, { providerId: 'opencode-go', modelId: 'gpt-6-luna',
    apiKey: 'fixture-api-key-for-pi', sandbox,
    createSession: async ({ tools }) => {
      const session = new FakePiSession(tools, scenario);
      sessions.push(session);
      return session as unknown as AgentSession;
    } });
  return { root, db, pack, project, node, workspace, sessions, executor,
    sandboxCalls: () => sandboxCalls,
    execute: () => executor.execute({ project, node, workspace, pack,
      idempotencyKey: `${project.id}:${node.id}`, signal: new AbortController().signal }) };
}

test('pinned Pi SDK creates a private session without host tools, skills or context files', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-pi-sdk-'));
  try {
    const agentDir = path.join(root, 'agent');
    await mkdir(agentDir);
    const tool: ToolDefinition = { name: 'declared_only', label: 'declared_only', description: 'Harness tool',
      parameters: Type.Object({}), execute: async () => ({ content: [{ type: 'text', text: 'ok' }], details: undefined }) };
    const session = await createPrivateSession({ cwd: root, agentDir, systemPrompt: 'Isolated harness',
      tools: [tool], providerId: 'opencode-go', modelId: 'gpt-6-luna', apiKey: 'fixture',
      signal: AbortSignal.timeout(5_000) });
    try {
      assert.equal(session.model?.id, 'gpt-6-luna');
      assert.deepEqual(session.state.tools.map((item) => item.name), ['declared_only']);
      assert.equal(session.resourceLoader.getSkills().skills.length, 0);
      assert.equal(session.resourceLoader.getAgentsFiles().agentsFiles.length, 0);
    } finally { session.dispose(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Pi loop reads, edits, writes and submits declared outputs through the workflow gate', async () => {
  const state = await setup();
  try {
    const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor);
    assert.equal((await runner.resume(state.project.id)).status, 'waiting_gate');
    assert.equal(state.db.getProject(state.project.id)?.spent_usd, .004);
    assert.equal(state.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?')
      .get(state.project.id)!.n, 1);
    assert.equal(await readFile(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md'), 'utf8'), 'Pi 范围说明');
    assert.equal(state.sessions[0]?.called.join(','), 'load_skill,write_file,read_file,edit_file,write_file,submit_questions');
  } finally { state.db.close(); }
});

test('Pi returns a recoverable clarification schema error to the same session', async () => {
  for (const scenario of ['malformed_then_fix', 'malformed_question_write_then_fix']) {
    const state = await setup(scenario);
    try {
      const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor);
      assert.equal((await runner.resume(state.project.id)).status, 'waiting_gate');
      assert.ok(state.sessions[0]?.called.includes('submit_questions'));
    } finally { state.db.close(); }
  }
});

test('Pi sends blocked undeclared input back for correction and publishes only declared design output', async () => {
  const state = await setup('design_recover', 'design_contract');
  try {
    const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor);
    assert.equal((await runner.resume(state.project.id)).status, 'done');
    const session = state.sessions[0]!;
    assert.match(session.lastPrompt, /read_file 的 input 仅接受当前节点声明的 artifact_id：scope_brief, clarify_questions/);
    assert.match(session.lastPrompt, /本角色参考 Wiki（wiki\/WIKI\.md）/);
    assert.match(await readFile(path.join(state.workspace.artifactsDir, 'specs/system-contract.md'), 'utf8'), /z\.object/);
    const rejected = state.db.raw.prepare(`SELECT COUNT(*) AS n FROM project_events
      WHERE project_id=? AND kind='agent_tool_call' AND json_extract(payload_json,'$.status')='failed'
      AND json_extract(payload_json,'$.reason')='TOOL_INPUT_NOT_DECLARED'`).get(state.project.id) as { n: number };
    assert.equal(rejected.n, 1);
    const published = state.db.raw.prepare(`SELECT COUNT(*) AS n FROM step_checkpoints
      WHERE project_id=? AND node_id='design_contract' AND status='done'`).get(state.project.id) as { n: number };
    assert.equal(published.n, 1);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('Pi repairs a failed Docker test from a bounded redacted receipt, retests and then publishes', async () => {
  const state = await setupFullstack('builder_fix');
  try {
    const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor, undefined,
      state.executor.options.sandbox);
    assert.equal((await runner.resume(state.project.id)).status, 'done');
    assert.equal(state.sandboxCalls(), 3); // failed tool test, repaired tool test, workflow's independent check
    const session = state.sessions[0]!;
    assert.deepEqual(session.called.filter((name) => name === 'test'), ['test', 'test']);
    assert.match(session.lastTestError, /expected 200 got 503/);
    assert.ok(session.lastTestError.length <= 4_100);
    assert.doesNotMatch(session.lastTestError, /fixture-api-key-for-pi|private-token|another-secret|\/Users\/private/);
    assert.match(session.lastTestError, /\[REDACTED\]|\[HOST_PATH\]/);
    assert.match(await readFile(path.join(state.workspace.artifactsDir, 'app/server.mjs'), 'utf8'), /return 200/);
    const rejected = state.db.raw.prepare(`SELECT payload_json FROM project_events WHERE project_id=?
      AND kind='agent_tool_call' AND json_extract(payload_json,'$.tool')='test'
      AND json_extract(payload_json,'$.status')='failed'`).get(state.project.id) as { payload_json: string };
    assert.match(rejected.payload_json, /TOOL_TEST_FAILED/);
    assert.doesNotMatch(rejected.payload_json, /expected 200|fixture-api-key-for-pi|private-token/);
    const checkpoint = state.db.raw.prepare("SELECT COUNT(*) AS n FROM step_checkpoints WHERE project_id=? AND node_id='implement_app'")
      .get(state.project.id) as { n: number };
    assert.equal(checkpoint.n, 1);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('Pi allows repeated failing Docker tests within the separate repair limit', async () => {
  const state = await setupFullstack('builder_many_retests');
  try {
    const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor, undefined,
      state.executor.options.sandbox);
    assert.equal((await runner.resume(state.project.id)).status, 'done');
    assert.equal(state.sandboxCalls(), 7); // five failed, one repaired, one independent workflow check
    assert.equal((state.db.raw.prepare("SELECT COUNT(*) AS n FROM step_checkpoints WHERE project_id=? AND node_id='implement_app'")
      .get(state.project.id) as { n: number }).n, 1);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('Pi stops after the ninth failing Docker test without publishing source', async () => {
  const state = await setupFullstack('builder_repair_exhaustion');
  try {
    const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor, undefined,
      state.executor.options.sandbox);
    await assert.rejects(runner.resume(state.project.id), /PI_TEST_REPAIR_LIMIT/);
    assert.equal(state.sandboxCalls(), 9);
    assert.equal(state.sessions[0]?.aborted, true);
    assert.equal((state.db.raw.prepare("SELECT COUNT(*) AS n FROM step_checkpoints WHERE project_id=?")
      .get(state.project.id) as { n: number }).n, 0);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('Pi cannot publish code after a failed test without rerunning the fixed files', async () => {
  const state = await setupFullstack('builder_no_retest');
  try {
    const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor, undefined,
      state.executor.options.sandbox);
    await assert.rejects(runner.resume(state.project.id), /PI_REQUIRED_WORK_MISSING/);
    assert.equal(state.sandboxCalls(), 1);
    assert.equal(state.db.getProject(state.project.id)?.status, 'failed');
    assert.equal((state.db.raw.prepare('SELECT COUNT(*) AS n FROM artifact_revisions WHERE project_id=?')
      .get(state.project.id) as { n: number }).n, 0);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('Pi suppresses raw Docker startup exceptions and keeps the test gate closed', async () => {
  const state = await setupFullstack('builder_infra');
  try {
    const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor, undefined,
      state.executor.options.sandbox);
    await assert.rejects(runner.resume(state.project.id), /PI_REQUIRED_WORK_MISSING/);
    assert.equal(state.sandboxCalls(), 1);
    assert.match(state.sessions[0]!.lastTestError, /PI_TEST_SANDBOX_UNAVAILABLE/);
    assert.doesNotMatch(state.sessions[0]!.lastTestError, /raw-secret|\/Users\/private/);
    assert.equal((state.db.raw.prepare('SELECT COUNT(*) AS n FROM step_checkpoints WHERE project_id=?')
      .get(state.project.id) as { n: number }).n, 0);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('Pi hides host output for invalid Docker exits and timeouts', async () => {
  for (const scenario of ['builder_invalid_exit', 'builder_docker_cli_exit', 'builder_timeout'] as const) {
    const state = await setupFullstack(scenario);
    try {
      const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor, undefined,
        state.executor.options.sandbox);
      await assert.rejects(runner.resume(state.project.id), /PI_REQUIRED_WORK_MISSING/);
      assert.equal(state.sandboxCalls(), 1);
      const message = state.sessions[0]!.lastTestError;
      assert.match(message, scenario === 'builder_timeout' ? /PI_TEST_TIMEOUT/ : /PI_TEST_SANDBOX_UNAVAILABLE/);
      assert.doesNotMatch(message, /expected 200|fixture-api-key-for-pi|private-token|another-secret|\/Users\/private/);
      assert.equal((state.db.raw.prepare('SELECT COUNT(*) AS n FROM step_checkpoints WHERE project_id=?')
        .get(state.project.id) as { n: number }).n, 0);
    } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
  }
});

test('Pi audit prompt receives only a hash-checked sandbox summary and approved answers', async () => {
  const state = await setupFullstack('audit_receipt');
  try {
    state.db.emitEvent(state.project.id, 'gate_decision', { nodeId: 'gate_kickoff',
      decision: 'approve', answers: { q1: 'B' } });
    await state.execute();
    const prompt = state.sessions[0]!.lastPrompt;
    assert.match(prompt, /独立无网 Docker 沙箱本次复跑回执：exitCode=0/);
    assert.match(prompt, /tests=8, pass=8, fail=0/);
    assert.match(prompt, /负责人已批准的关口选项：\{"q1":"B"\}/);
    assert.doesNotMatch(prompt, /do-not-prompt/);
    await writeFile(path.join(state.workspace.artifactsDir, 'app/server.mjs'), 'changed after audit');
    await assert.rejects(state.execute(), /PI_AUDIT_EVIDENCE_MISMATCH/);
    assert.equal(state.sessions.length, 1);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('Pi stops after five blocked reads and keeps incurred cost without publishing', async () => {
  const state = await setup('design_limit', 'design_contract');
  try {
    const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor);
    await assert.rejects(runner.resume(state.project.id), /PI_TOOL_REJECTION_LIMIT/);
    assert.equal(state.db.getProject(state.project.id)?.status, 'failed');
    assert.match(state.db.getProject(state.project.id)?.error_message ?? '', /PI_TOOL_REJECTION_LIMIT/);
    assert.equal(state.db.getProject(state.project.id)?.spent_usd, .002);
    assert.equal(state.sessions[0]?.aborted, true);
    const checkpoints = state.db.raw.prepare('SELECT COUNT(*) AS n FROM step_checkpoints WHERE project_id=?')
      .get(state.project.id) as { n: number };
    const revisions = state.db.raw.prepare('SELECT COUNT(*) AS n FROM artifact_revisions WHERE project_id=?')
      .get(state.project.id) as { n: number };
    const rejectedReads = state.db.raw.prepare(`SELECT COUNT(*) AS n FROM project_events
      WHERE project_id=? AND kind='agent_tool_call' AND json_extract(payload_json,'$.tool')='read_file'
      AND json_extract(payload_json,'$.status')='failed'
      AND json_extract(payload_json,'$.reason')='TOOL_INPUT_NOT_DECLARED'`).get(state.project.id) as { n: number };
    assert.equal(checkpoints.n, 0);
    assert.equal(revisions.n, 0);
    assert.equal(rejectedReads.n, 5);
    await assert.rejects(access(path.join(state.workspace.artifactsDir, 'specs/system-contract.md')));
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('Pi rejects absent cost and excess rounds without publishing an artifact', async () => {
  for (const scenario of ['unknown_cost', 'round_limit']) {
    const state = await setup(scenario);
    try {
      await assert.rejects(state.execute(), scenario === 'unknown_cost' ? /PI_COST_UNKNOWN/ : /PI_ROUND_LIMIT/);
      await assert.rejects(access(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md')));
    } finally { state.db.close(); }
  }
});

test('Pi budget crossing retains incurred cost and does not checkpoint', async () => {
  const state = await setup('budget');
  try {
    const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor);
    assert.equal((await runner.resume(state.project.id)).status, 'budget_paused');
    assert.equal(state.db.getProject(state.project.id)?.spent_usd, 1);
    assert.equal(state.db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?')
      .get(state.project.id)!.n, 0);
  } finally { state.db.close(); }
});

test('Pi /stop aborts the SDK session and cannot publish', async () => {
  const state = await setup('stop');
  try {
    setTimeout(() => state.controller.abort(new Error('PROJECT_STOPPED')), 25);
    await assert.rejects(state.execute(), /PI_ABORTED/);
    assert.equal(state.sessions[0]?.aborted, true);
    await assert.rejects(access(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md')));
  } finally { state.db.close(); }
});
