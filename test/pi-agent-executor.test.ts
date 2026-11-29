import assert from 'node:assert/strict';
import { test } from 'node:test';
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgentSession, AgentSessionEvent, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { createPrivateSession, PiAgentExecutor } from '../apps/server/src/agents/pi-agent-executor.js';
import { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { CrewDb } from '../apps/server/src/store/db.js';
import { prepareRoleWorkspace } from '../packages/core-guard/src/access.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';

class FakePiSession {
  private listeners = new Set<(event: AgentSessionEvent) => void>();
  readonly state = { messages: [] };
  aborted = false;
  readonly called: string[] = [];
  constructor(readonly tools: ToolDefinition[], readonly scenario: string) {}
  subscribe(listener: (event: AgentSessionEvent) => void): () => void {
    this.listeners.add(listener); return () => { this.listeners.delete(listener); };
  }
  private emit(event: AgentSessionEvent): void { for (const listener of this.listeners) listener(event); }
  async abort(): Promise<void> { this.aborted = true; }
  dispose(): void {}
  private async call(name: string, id: string, args: Record<string, unknown>): Promise<void> {
    this.called.push(name);
    this.emit({ type: 'tool_execution_start', toolName: name, toolCallId: id, args });
    const tool = this.tools.find((item) => item.name === name)!;
    await tool.execute(id, args, undefined, undefined, {} as never);
  }
  private charge(cost = .002, model = 'gpt-6-luna', provider = true): void {
    this.emit({ type: 'message_end', message: { role: 'assistant', model,
      usage: { input: 100, output: 30, cacheRead: 10, cacheWrite: 0,
        cost: { total: cost, totalFromProvider: provider } }, stopReason: 'stop' } as never });
  }
  async prompt(): Promise<void> {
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
    await this.call('load_skill', 'skill-1', { skill: 'scope-clarify-and-dispatch' });
    if (this.scenario === 'denied') {
      await this.call('read_file', 'read-denied', { scope: 'input', artifact_id: 'secret' });
      return;
    }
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

async function setup(scenario = 'success') {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-pi-test-'));
  const packDir = path.join(root, 'crews/mvp-brief-spec-crew');
  await cp(path.join(process.cwd(), 'crews/mvp-brief-spec-crew'), packDir, { recursive: true });
  const manifestFile = path.join(packDir, 'crew.yaml');
  await writeFile(manifestFile, (await readFile(manifestFile, 'utf8')).replace('runtime: messages-tool-use', 'runtime: pi'));
  const pack = await loadCrewPack(packDir);
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const project = db.createProject({ title: 'Pi 测试', demand: '写范围说明和空问题数组',
    chatId: 'test-chat', rootId: 'test-root', ownerId: 'owner', packId: pack.manifest.id,
    packVersion: pack.manifest.version, packHash: await hashPack(pack.dir), entryNodeId: pack.workflow.entry,
    budgetLimitUsd: 2.5, stepLimitUsd: .45 });
  const node = pack.workflow.nodes.find((item) => item.id === 'clarify_scope')!;
  const workspace = await prepareRoleWorkspace(root, pack.manifest.id, project.id, node.role!, pack.dir);
  const sessions: FakePiSession[] = [];
  const executor = new PiAgentExecutor(db, { providerId: 'opencode-go', modelId: 'gpt-6-luna', apiKey: 'fixture',
    createSession: async ({ tools }) => {
      assert.doesNotMatch(JSON.stringify(tools.find((tool) => tool.name === 'read_file')?.parameters), /"const":"input"/);
      const session = new FakePiSession(tools, scenario);
      sessions.push(session);
      return session as unknown as AgentSession;
    } });
  const controller = new AbortController();
  const execute = () => executor.execute({ project, node, workspace, pack,
    idempotencyKey: `${project.id}:${node.id}`, signal: controller.signal });
  return { root, db, pack, project, node, workspace, sessions, controller, executor, execute };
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

test('Pi denies undeclared input, absent cost, excess rounds, and publishes no artifact', async () => {
  for (const scenario of ['denied', 'unknown_cost', 'round_limit']) {
    const state = await setup(scenario);
    try {
      await assert.rejects(state.execute(), scenario === 'denied' ? /TOOL_INPUT_NOT_DECLARED/
        : scenario === 'unknown_cost' ? /PI_COST_UNKNOWN/ : /PI_ROUND_LIMIT/);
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
