import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgentSession, AgentSessionEvent, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { createPrivateSession, PiAgentExecutor, safePiTimeoutDiagnostic } from '../apps/server/src/agents/pi-agent-executor.js';
import { RuntimeExecutionError } from '../apps/server/src/agents/runtime-error.js';
import type { NodeSandbox, SandboxResult } from '../apps/server/src/sandbox/docker-node.js';
import { CrewDb } from '../apps/server/src/store/db.js';
import { prepareRoleWorkspace } from '../packages/core-guard/src/access.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';

type Step = (session: FakeSession, prompt: string) => Promise<void>;

class FakeSession {
  private readonly listeners = new Set<(event: AgentSessionEvent) => void>();
  readonly calls: string[] = [];
  readonly prompts: string[] = [];
  aborted = false;
  disposed = false;
  constructor(readonly tools: ToolDefinition[], readonly step: Step) {}
  subscribe(listener: (event: AgentSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(event: AgentSessionEvent): void { for (const listener of this.listeners) listener(event); }
  async call(name: string, id: string, args: Record<string, unknown>) {
    this.calls.push(name);
    this.emit({ type: 'tool_execution_start', toolName: name, toolCallId: id, args } as AgentSessionEvent);
    const tool = this.tools.find((item) => item.name === name);
    assert.ok(tool, `missing ${name}`);
    return tool.execute(id, args, undefined, undefined, {} as never);
  }
  charge(cost = .002, model = 'gpt-6-luna', fromProvider = true): void {
    this.emit({ type: 'message_end', message: { role: 'assistant', model,
      usage: { input: 100, output: 30, cacheRead: 10, cacheWrite: 0,
        cost: { total: cost, totalFromProvider: fromProvider } }, stopReason: 'stop' } } as AgentSessionEvent);
  }
  async prompt(prompt: string): Promise<void> { this.prompts.push(prompt); await this.step(this, prompt); }
  async abort(): Promise<void> { this.aborted = true; }
  dispose(): void { this.disposed = true; }
}

async function fixture(step: Step, options: { pack?: 'mvp-brief-spec-crew' | 'mvp-fullstack-crew';
  nodeId?: 'clarify_scope' | 'design_contract' | 'implement_app'; sandbox?: NodeSandbox } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-pi-port-'));
  const pack = await loadCrewPack(path.join(process.cwd(), 'crews', options.pack ?? 'mvp-brief-spec-crew'));
  const node = pack.workflow.nodes.find((item) => item.id === (options.nodeId ?? 'clarify_scope'))!;
  const role = pack.manifest.roles.find((item) => item.id === node.role)!;
  // PR1 has no runtime admission or router changes. Exercise the executor directly.
  role.runtime = 'pi';
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const project = db.createProject({ title: 'Pi offline harness', demand: '生成合成声明产物',
    chatId: 'test-chat', rootId: 'test-root', ownerId: 'owner', packId: pack.manifest.id,
    packVersion: pack.manifest.version, packHash: await hashPack(pack.dir), entryNodeId: node.id,
    budgetLimitUsd: 2.5, stepLimitUsd: .45 });
  const workspace = await prepareRoleWorkspace(root, pack.manifest.id, project.id, role.id, pack.dir);
  if (node.id !== 'clarify_scope') {
    db.emitEvent(project.id, 'gate_decision', {
      nodeId: 'gate_kickoff', actorId: 'owner', decision: 'approve', answers: {},
    });
    const contents: Record<string, string> = {
      scope_brief: '合成范围基线', clarify_questions: '[]',
      system_spec: 'const Page = z.object({ status: z.number() });',
    };
    for (const id of node.dependsOnArtifacts ?? []) {
      const artifact = pack.manifest.artifacts.find((item) => item.id === id)!;
      const file = path.join(workspace.artifactsDir, artifact.path);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, contents[id] ?? '合成输入');
    }
  }
  const sessions: FakeSession[] = [];
  const factoryInputs: Array<{ cwd: string; agentDir: string; tools: ToolDefinition[]; systemPrompt: string }> = [];
  const executor = new PiAgentExecutor(db, { providerId: 'opencode-go', modelId: 'gpt-6-luna', apiKey: 'fixture',
    sandbox: options.sandbox,
    createSession: async (input) => {
      factoryInputs.push(input);
      const session = new FakeSession(input.tools, step);
      sessions.push(session);
      return session as unknown as AgentSession;
    } });
  const controller = new AbortController();
  return { root, pack, node, db, project, workspace, sessions, factoryInputs, controller, executor,
    execute: () => executor.execute({ project, node, workspace, pack,
      idempotencyKey: `${project.id}:${node.id}`, signal: controller.signal }),
    close: async () => { db.close(); await rm(root, { recursive: true, force: true }); } };
}

async function failed(call: () => Promise<unknown>): Promise<RuntimeExecutionError> {
  try { await call(); assert.fail('expected Pi failure'); }
  catch (error) { assert.ok(error instanceof RuntimeExecutionError); return error; }
}

test('pinned Pi SDK creates an in-memory private session with only declared tools', async () => {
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

test('Pi uses a private directory and declared read, write, edit, and question tools', async () => {
  const state = await fixture(async (session) => {
    await session.call('load_skill', 'skill-1', { skill: 'scope-clarify-and-dispatch' });
    await session.call('write_file', 'scratch-1', { scope: 'scratch', path: 'notes.txt', content: '初稿' });
    const scratch = await session.call('read_file', 'scratch-2', { scope: 'scratch', path: 'notes.txt' });
    assert.match(JSON.stringify(scratch), /初稿/);
    await session.call('edit_file', 'scratch-3', { scope: 'scratch', path: 'notes.txt', before: '初稿', after: '终稿' });
    await session.call('write_file', 'output-1', { scope: 'output', artifact_id: 'scope_brief', content: 'Pi 范围说明' });
    await session.call('submit_questions', 'questions-1', { questions: [] });
    session.charge();
  });
  try {
    const result = await state.execute();
    assert.equal(result.artifacts.scope_brief, 'Pi 范围说明');
    assert.equal(result.artifacts.clarify_questions, '[]');
    assert.equal(result.costUsd, .002);
    assert.equal(await readFile(path.join(state.workspace.scratchDir, 'notes.txt'), 'utf8'), '终稿');
    assert.deepEqual(state.factoryInputs[0]!.tools.map((tool) => tool.name),
      ['load_skill', 'read_file', 'write_file', 'edit_file', 'submit_questions']);
    assert.ok(state.factoryInputs[0]!.cwd.startsWith(state.workspace.scratchDir + path.sep));
    assert.notEqual(state.factoryInputs[0]!.agentDir, state.workspace.homeDir);
    assert.deepEqual((await readdir(state.workspace.scratchDir)).filter((name) => name.startsWith('.pi-')), []);
    assert.equal(state.sessions[0]!.disposed, true);
  } finally { await state.close(); }
});

test('Pi rejects undeclared inputs, outputs, skills, and scratch traversal before completing declared work', async () => {
  const state = await fixture(async (session) => {
    await assert.rejects(session.call('load_skill', 'bad-skill', { skill: 'not-declared' }), /PI_SKILL_NOT_DECLARED/);
    await assert.rejects(session.call('read_file', 'bad-input', { scope: 'input', artifact_id: 'secret' }), /TOOL_INPUT_NOT_DECLARED/);
    await assert.rejects(session.call('write_file', 'bad-output', { scope: 'output', artifact_id: 'system_spec', content: 'secret' }), /TOOL_OUTPUT_NOT_DECLARED/);
    await assert.rejects(session.call('write_file', 'bad-path', { scope: 'scratch', path: '../secret', content: 'secret' }), /TOOL_SCRATCH_PATH_DENIED/);
    await session.call('load_skill', 'skill', { skill: 'scope-clarify-and-dispatch' });
    await session.call('write_file', 'scope', { scope: 'output', artifact_id: 'scope_brief', content: '合法内容' });
    await session.call('submit_questions', 'questions', { questions: [] });
    session.charge();
  });
  try {
    const result = await state.execute();
    assert.deepEqual(Object.keys(result.artifacts).sort(), ['clarify_questions', 'scope_brief']);
    assert.equal(state.sessions[0]!.aborted, true, 'session is closed after completion');
  } finally { await state.close(); }
});

test('Pi fails closed after five rejected tool calls', async () => {
  const state = await fixture(async (session) => {
    for (let n = 0; n < 5; n++) {
      await assert.rejects(session.call('read_file', `blocked-${n}`,
        { scope: 'input', artifact_id: 'secret' }), /TOOL_INPUT_NOT_DECLARED/);
    }
    session.charge();
  });
  try {
    const error = await failed(state.execute);
    assert.equal(error.message, 'PI_TOOL_REJECTION_LIMIT');
    assert.equal(error.incurredCostUsd, .002);
    assert.equal(state.sessions[0]!.aborted, true);
  } finally { await state.close(); }
});

test('Pi repairs a failed fixed test and requires a fresh pass after the final source edit', async () => {
  let testCalls = 0;
  const sandbox: NodeSandbox = { runTests: async (directory, command) => {
    testCalls++;
    assert.deepEqual(command, ['node', '--test', 'tests/server.test.mjs']);
    const server = await readFile(path.join(directory, 'app/server.mjs'), 'utf8');
    const passed = server.includes('return 200');
    return { exitCode: passed ? 0 : 1, timedOut: false, durationMs: 1,
      image: 'node@sha256:' + 'a'.repeat(64),
      output: passed ? 'ℹ tests 8\nℹ pass 8\nℹ fail 0\n' : '✖ status: expected 200 got 503\nℹ tests 1\nℹ pass 0\nℹ fail 1\n' };
  } };
  const state = await fixture(async (session) => {
    const input = await session.call('read_file', 'input', { scope: 'input', artifact_id: 'system_spec' });
    assert.match(JSON.stringify(input), /z.object/);
    await session.call('load_skill', 'skill', { skill: 'tdd-slice-implementation' });
    await session.call('write_file', 'server', { scope: 'output', artifact_id: 'app_server', content: 'export function status() { return 503; }' });
    await session.call('write_file', 'html', { scope: 'output', artifact_id: 'app_html', content: '<!doctype html><title>Pi</title>' });
    await session.call('write_file', 'tests', { scope: 'output', artifact_id: 'app_tests', content: "import { test } from 'node:test'; test('status', () => {});" });
    await assert.rejects(session.call('test', 'red', {}), /TOOL_TEST_FAILED/);
    await session.call('edit_file', 'fix', { scope: 'output', artifact_id: 'app_server', before: 'return 503', after: 'return 200' });
    const green = await session.call('test', 'green', {});
    assert.match(JSON.stringify(green), /tests=8, pass=8, fail=0/);
    session.charge();
  }, { pack: 'mvp-fullstack-crew', nodeId: 'implement_app', sandbox });
  try {
    const result = await state.execute();
    assert.match(result.artifacts.app_server!, /return 200/);
    assert.equal(testCalls, 2);
    assert.equal(result.costUsd, .002);
  } finally { await state.close(); }
});

test('Pi refuses publication after editing tested source without another test', async () => {
  const sandbox: NodeSandbox = { runTests: async () => ({ exitCode: 0, timedOut: false, durationMs: 1,
    image: 'node@sha256:' + 'a'.repeat(64), output: 'ℹ tests 8\nℹ pass 8\nℹ fail 0\n' }) };
  const state = await fixture(async (session) => {
    await session.call('load_skill', 'skill', { skill: 'tdd-slice-implementation' });
    await session.call('write_file', 'server', { scope: 'output', artifact_id: 'app_server', content: 'export function status() { return 200; }' });
    await session.call('write_file', 'html', { scope: 'output', artifact_id: 'app_html', content: '<!doctype html><title>Pi</title>' });
    await session.call('write_file', 'tests', { scope: 'output', artifact_id: 'app_tests', content: "import { test } from 'node:test'; test('status', () => {});" });
    await session.call('test', 'green', {});
    await session.call('edit_file', 'stale', { scope: 'output', artifact_id: 'app_server', before: 'return 200', after: 'return 201' });
    session.charge();
  }, { pack: 'mvp-fullstack-crew', nodeId: 'implement_app', sandbox });
  try {
    assert.equal((await failed(state.execute)).message, 'PI_REQUIRED_WORK_MISSING');
  } finally { await state.close(); }
});

test('Pi does not treat exit zero without the declared minimum test count as a pass', async () => {
  const sandbox: NodeSandbox = { runTests: async () => ({ exitCode: 0, timedOut: false, durationMs: 1,
    image: 'node@sha256:' + 'a'.repeat(64), output: 'ℹ tests 1\nℹ pass 1\nℹ fail 0\n' }) };
  const state = await fixture(async (session) => {
    await session.call('load_skill', 'skill', { skill: 'tdd-slice-implementation' });
    await session.call('write_file', 'server', { scope: 'output', artifact_id: 'app_server', content: 'export function status() { return 200; }' });
    await session.call('write_file', 'html', { scope: 'output', artifact_id: 'app_html', content: '<!doctype html><title>Pi</title>' });
    await session.call('write_file', 'tests', { scope: 'output', artifact_id: 'app_tests', content: "import { test } from 'node:test'; test('status', () => {});" });
    await assert.rejects(session.call('test', 'too-few', {}), /SANDBOX_COVERAGE_INSUFFICIENT/);
    session.charge();
  }, { pack: 'mvp-fullstack-crew', nodeId: 'implement_app', sandbox });
  try {
    assert.equal((await failed(state.execute)).message, 'PI_REQUIRED_WORK_MISSING');
  } finally { await state.close(); }
});

test('Pi refuses a changed pack before opening a model session', async () => {
  const state = await fixture(async () => { assert.fail('model must not start'); });
  try {
    state.project.pack_hash = '0'.repeat(64);
    await assert.rejects(state.execute(), /PI_PACK_PIN_MISMATCH/);
    assert.equal(state.sessions.length, 0);
  } finally { await state.close(); }
});

test('Pi binds an approved workflow gate before exposing upstream input', async () => {
  const state = await fixture(async (session, prompt) => {
    assert.match(prompt, /合成范围基线/);
    assert.match(prompt, /负责人已批准的关口选项/);
    await session.call('load_skill', 'skill', { skill: 'executable-prd-and-contract' });
    await session.call('write_file', 'spec', { scope: 'output', artifact_id: 'system_spec',
      content: '# 契约\nconst Page = z.object({ status: z.number() });\n```mermaid\nflowchart TD\nA-->B\n```' });
    session.charge();
  }, { nodeId: 'design_contract' });
  try {
    state.db.raw.prepare("DELETE FROM project_events WHERE project_id=? AND kind='gate_decision'").run(state.project.id);
    await assert.rejects(state.execute(), /GATE_CONTEXT_MISSING/);
    assert.equal(state.sessions.length, 0);
    state.db.emitEvent(state.project.id, 'gate_decision', {
      nodeId: 'gate_kickoff', actorId: 'owner', decision: 'approve', answers: { choice: 'A' },
    });
    const result = await state.execute();
    assert.match(result.artifacts.system_spec!, /z.object/);
    assert.match(state.factoryInputs[0]!.systemPrompt, /project_events.gate_decision/);
  } finally { await state.close(); }
});

test('Pi keeps owner return feedback in task data and rejects a forged actor', async () => {
  const state = await fixture(async (session, prompt) => {
    assert.match(prompt, /修正范围措辞/);
    await session.call('load_skill', 'skill', { skill: 'scope-clarify-and-dispatch' });
    await session.call('write_file', 'scope', { scope: 'output', artifact_id: 'scope_brief', content: '修订后的范围' });
    await session.call('submit_questions', 'questions', { questions: [] });
    session.charge();
  });
  try {
    state.db.emitEvent(state.project.id, 'gate_decision', {
      nodeId: 'gate_kickoff', actorId: 'intruder', decision: 'reject', answers: { feedback: '修正范围措辞' },
    });
    await assert.rejects(state.execute(), /REPAIR_GATE_CONTEXT_INVALID/);
    assert.equal(state.sessions.length, 0);
    state.db.emitEvent(state.project.id, 'gate_decision', {
      nodeId: 'gate_kickoff', actorId: 'owner', decision: 'reject', answers: { feedback: '修正范围措辞' },
    });
    const result = await state.execute();
    assert.equal(result.artifacts.scope_brief, '修订后的范围');
    assert.doesNotMatch(state.factoryInputs[0]!.systemPrompt, /修正范围措辞/);
  } finally { await state.close(); }
});

test('Pi enforces round, tool, cost, and unknown-price limits with incurred usage', async () => {
  for (const mode of ['rounds', 'tools', 'budget', 'unknown'] as const) {
    const state = await fixture(async (session) => {
      if (mode === 'rounds') { session.charge(); session.charge(); return; }
      if (mode === 'tools') {
        session.emit({ type: 'tool_execution_start', toolName: 'load_skill', toolCallId: 'first', args: {} } as AgentSessionEvent);
        session.emit({ type: 'tool_execution_start', toolName: 'load_skill', toolCallId: 'second', args: {} } as AgentSessionEvent);
        session.charge(); return;
      }
      if (mode === 'budget') { session.charge(.46); return; }
      session.charge(.002, 'unknown-model', false);
    });
    try {
      if (mode === 'rounds') state.node.agentLimits = { maxRounds: 1 };
      if (mode === 'tools') state.node.agentLimits = { maxToolCalls: 1 };
      const error = await failed(state.execute);
      assert.equal(error.message, { rounds: 'PI_ROUND_LIMIT', tools: 'PI_TOOL_CALL_LIMIT',
        budget: 'BUDGET_CIRCUIT_OPEN', unknown: 'PI_COST_UNKNOWN' }[mode]);
      assert.equal(error.incurredCostUsd, mode === 'rounds' ? .004 : mode === 'budget' ? .46 : mode === 'tools' ? .002 : 0);
    } finally { await state.close(); }
  }
});

test('Pi cancellation and timeout abort the private session and keep outputs unpublished', async () => {
  for (const mode of ['stop', 'timeout'] as const) {
    const state = await fixture(async (session) => {
      await session.call('load_skill', 'skill', { skill: 'scope-clarify-and-dispatch' });
      await session.call('write_file', 'scope', { scope: 'output', artifact_id: 'scope_brief', content: '未发布草稿' });
      session.charge();
      await new Promise<void>(() => {});
    });
    try {
      if (mode === 'stop') setTimeout(() => state.controller.abort(new Error('PROJECT_STOPPED')), 15);
      else state.node.agentLimits = { maxDurationMs: 15 };
      const error = await failed(state.execute);
      assert.equal(error.message, mode === 'stop' ? 'PI_ABORTED' : 'PI_TIME_LIMIT');
      assert.equal(error.incurredCostUsd, .002);
      assert.equal(state.sessions[0]!.aborted, true);
      assert.equal(state.sessions[0]!.disposed, true);
      await assert.rejects(readFile(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md')));
    } finally { await state.close(); }
  }
});

test('Pi timeout guidance exposes bounded TAP facts without sandbox secrets', () => {
  const output = 'secret=private\nDiagnostic only (forced test exit; never counts as pass):\n'
    + 'ERR_HTTP_HEADERS_SENT\nat file:///work/app/server.mjs:233:12\n'
    + 'ℹ tests 10\nℹ pass 1\nℹ fail 9\n';
  const result: SandboxResult = { exitCode: -1, timedOut: true, output, durationMs: 20_000,
    image: 'node@sha256:' + 'a'.repeat(64) };
  const summary = safePiTimeoutDiagnostic(result);
  assert.match(summary ?? '', /tests=10, pass=1, fail=9/);
  assert.match(summary ?? '', /ERR_HTTP_HEADERS_SENT/);
  assert.doesNotMatch(summary ?? '', /secret=private/);
  assert.equal(safePiTimeoutDiagnostic({ ...result, output: 'no trusted diagnostic' }), undefined);
});
