import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgentSession, AgentSessionEvent, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { createPrivateSession, PiAgentExecutor } from '../apps/server/src/agents/pi-agent-executor.js';
import { RuntimeExecutorRouter } from '../apps/server/src/agents/runtime-executor-router.js';
import { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import type { NodeSandbox, SandboxResult } from '../apps/server/src/sandbox/docker-node.js';
import { CrewDb } from '../apps/server/src/store/db.js';
import { prepareRoleWorkspace } from '../packages/core-guard/src/access.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { hashSourceArtifacts } from '../packages/protocol/src/source-hash.js';
import { workflowGateContext } from '../apps/server/src/agents/workflow-gate-context.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';

class FakePiSession {
  private listeners = new Set<(event: AgentSessionEvent) => void>();
  readonly state = { messages: [] };
  aborted = false;
  readonly called: string[] = [];
  readonly prompts: string[] = [];
  systemPrompt = '';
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
    this.prompts.push(prompt);
    if (this.scenario === 'stop') {
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => { if (this.aborted) { clearInterval(timer); resolve(); } }, 5);
      });
      return;
    }
    if (this.scenario === 'unknown_cost') { this.charge(.002, 'unknown-model', false); return; }
    if (this.scenario === 'budget') { this.charge(1); return; }
    if (this.scenario === 'budget_pause') {
      await this.call('load_skill', 'budget-skill', { skill: 'scope-clarify-and-dispatch' });
      await this.call('write_file', 'budget-draft', { scope: 'output', artifact_id: 'scope_brief',
        content: 'Pi 范围说明' });
      await this.call('submit_questions', 'budget-questions', { questions: [] });
      this.charge(.46);
      return;
    }
    if (this.scenario === 'budget_restart_success') {
      assert.match(prompt, /负责人已提高预算并要求重新执行本节点/);
      assert.match(prompt, /Pi 范围说明/);
      await this.call('load_skill', 'restart-skill', { skill: 'scope-clarify-and-dispatch' });
      await this.call('write_file', 'restart-output', { scope: 'output', artifact_id: 'scope_brief',
        content: 'Pi 范围说明（重启后重新提交）' });
      await this.call('submit_questions', 'restart-questions', { questions: [] });
      this.charge();
      return;
    }
    if (this.scenario === 'uncertain_provider') throw new Error('PROVIDER_OUTCOME_UNCERTAIN');
    if (this.scenario === 'round_limit') { for (let n = 0; n < 25; n++) this.charge(.000001); return; }
    if (this.scenario === 'audit_block') {
      await this.call('load_skill', 'audit-block-skill', { skill: 'adversarial-verify-and-audit' });
      await this.call('write_file', 'audit-block-report', { scope: 'output', artifact_id: 'audit_report',
        content: 'VERDICT: BLOCK\nAUDIT_FIXTURE: change status to 201.\n已读取 app/server.mjs、app/public/index.html、tests/server.test.mjs。' });
      this.charge();
      return;
    }
    if (this.scenario === 'builder_audit_repair') {
      assert.match(prompt, /VERDICT: BLOCK[\s\S]*AUDIT_FIXTURE: change status to 201/);
      assert.match(prompt, /先用 read_file\(scope=output\)/);
      assert.match(prompt, /每条有契约依据、可复现的阻塞项，先在声明测试产物补一条会在旧实现失败的反例/);
      await this.call('load_skill', 'audit-rework-skill', { skill: 'tdd-slice-implementation' });
      const prior = await this.call('read_file', 'audit-rework-read', { scope: 'output', artifact_id: 'app_server' });
      assert.match(JSON.stringify(prior), /return 200/);
      const tests = await this.call('read_file', 'audit-rework-tests', { scope: 'output', artifact_id: 'app_tests' });
      const body = (value: unknown) => (value as { content: Array<{ text: string }> }).content[0]!.text;
      await this.call('write_file', 'audit-rework-red-test', { scope: 'output', artifact_id: 'app_tests',
        content: "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n"
          + "import { status } from '../app/server.mjs';\n"
          + "test('status 201', () => { assert.equal(status(), 201); });\n" });
      assert.match(body(tests), /test\('status'/);
      await assert.rejects(this.call('test', 'audit-rework-red', {}), /TOOL_TEST_FAILED/);
      await this.call('edit_file', 'audit-rework-edit', { scope: 'output', artifact_id: 'app_server',
        before: 'return 200', after: 'return 201' });
      const html = await this.call('read_file', 'audit-rework-html', { scope: 'output', artifact_id: 'app_html' });
      await this.call('write_file', 'audit-rework-html-keep', { scope: 'output', artifact_id: 'app_html', content: body(html) });
      await this.call('test', 'audit-rework-green', {});
      this.charge();
      return;
    }
    if (this.scenario === 'builder_missing_then_submit') {
      if (this.prompts.length === 1) {
        await this.call('load_skill', 'missing-skill', { skill: 'tdd-slice-implementation' });
        await this.call('write_file', 'missing-server', { scope: 'output', artifact_id: 'app_server',
          content: 'export function status() { return 200; }' });
        await this.call('write_file', 'missing-tests', { scope: 'output', artifact_id: 'app_tests',
          content: "import { test } from 'node:test'; test('status', () => {});" });
        await this.call('test', 'missing-green', {});
      } else {
        assert.match(prompt, /仍缺少声明输出：app_html/);
        await this.call('write_file', 'missing-html', { scope: 'output', artifact_id: 'app_html',
          content: '<!doctype html><title>retained HTML</title>' });
        await this.call('test', 'missing-final-green', {});
      }
      this.charge();
      return;
    }
    this.charge();
    if (this.scenario.startsWith('builder_')) {
      await this.call('load_skill', 'builder-skill', { skill: 'tdd-slice-implementation' });
      await this.call('write_file', 'builder-server', { scope: 'output', artifact_id: 'app_server',
        content: 'export function status() { return 503; }\n' });
      const writeHtml = this.call('write_file', 'builder-html', { scope: 'output', artifact_id: 'app_html',
        content: this.scenario === 'builder_asset_repair'
          ? '<!doctype html><title>Pi test</title><script src="/unlisted.js"></script>\n'
          : '<!doctype html><title>Pi test</title>\n' });
      if (this.scenario === 'builder_asset_repair') {
        await assert.rejects(writeHtml, /STATIC_ASSET_UNDECLARED/);
        await this.call('edit_file', 'builder-inline-asset', { scope: 'output', artifact_id: 'app_html',
          before: '<script src="/unlisted.js"></script>', after: '<script>document.body.dataset.ready="1"</script>' });
      } else await writeHtml;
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
      if (this.scenario === 'builder_timeout_exhaustion') {
        for (let n = 2; n <= 9; n++) {
          await assert.rejects(this.call('test', `builder-timeout-${n}`, {}), /PI_TEST_TIMEOUT/);
          assert.equal(this.aborted, n === 9);
        }
        this.charge();
        return;
      }
      if (this.scenario === 'builder_timeout_then_fix') {
        assert.match(this.lastTestError, /PI_TEST_TIMEOUT:.*ERR_HTTP_HEADERS_SENT/);
        assert.equal(this.aborted, false);
        await this.call('edit_file', 'builder-timeout-fix', { scope: 'output', artifact_id: 'app_server',
          before: 'return 503', after: 'return 200' });
        await this.call('test', 'builder-timeout-green', {});
        this.charge();
        return;
      }
      if (['builder_infra', 'builder_invalid_exit', 'builder_docker_cli_exit',
        'builder_timeout', 'builder_timeout_no_tap']
        .includes(this.scenario)) {
        assert.match(this.lastTestError, this.scenario === 'builder_timeout'
          ? /PI_TEST_TIMEOUT/ : this.scenario === 'builder_timeout_no_tap'
            ? /PI_TEST_TIMEOUT_UNDIAGNOSED/ : /PI_TEST_SANDBOX_UNAVAILABLE/);
        if (this.scenario === 'builder_timeout') {
          assert.match(this.lastTestError, /tests=10, pass=1, fail=9/);
          assert.match(this.lastTestError, /ERR_HTTP_HEADERS_SENT/);
          assert.match(this.lastTestError, /\/work\/app\/server\.mjs:233:12/);
          assert.doesNotMatch(this.lastTestError, /private-token|fixture-api-key-for-pi|Users\/private|app\/\.\.\/secret/);
          assert.equal(this.aborted, false);
        } else assert.equal(this.aborted, true);
        this.charge();
        return;
      }
      assert.match(this.lastTestError, /TOOL_TEST_FAILED:.*expected 200 got 503/s);
      await this.call('edit_file', 'builder-fix', { scope: 'output', artifact_id: 'app_server',
        before: 'return 503', after: 'return 200' });
      if (this.scenario === 'builder_fix' || this.scenario === 'builder_asset_repair') {
        const passed = await this.call('test', 'builder-passed-test', {});
        assert.match(JSON.stringify(passed), /tests=8, pass=8, fail=0/);
        assert.match(JSON.stringify(passed), /测试已通过/);
      }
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
      if (this.scenario === 'design_invalid_then_fix' && this.prompts.length === 2) {
        assert.match(prompt, /SCHEMA_REQUIRED/);
        await this.call('edit_file', 'design-schema-fix', { scope: 'output', artifact_id: 'system_spec',
          before: 'interface Signup', after: 'const Signup = z.object({ name: z.string() });\ninterface Signup' });
        this.charge();
        return;
      }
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
        content: this.scenario === 'design_invalid_then_fix'
          ? '# 系统契约\n\ninterface Signup { name: string }\n\n```mermaid\nflowchart TD\nA-->B\n```'
          : '# 系统契约\n\nconst Signup = z.object({ name: z.string() });\n\n```mermaid\nflowchart TD\nA-->B\n```' });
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

async function setup(scenario: string | string[] = 'success', nodeId = 'clarify_scope') {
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
    db.emitEvent(project.id, 'gate_decision', {
      nodeId: 'gate_kickoff', decision: 'approve', actorId: 'owner', answers: {},
    });
    await mkdir(path.join(workspace.artifactsDir, 'brief'), { recursive: true });
    await writeFile(path.join(workspace.artifactsDir, 'brief/scope-brief.md'), '合成范围基线');
    await writeFile(path.join(workspace.artifactsDir, 'brief/questions.json'), '[]');
  }
  const sessions: FakePiSession[] = [];
  const executor = new PiAgentExecutor(db, { providerId: 'opencode-go', modelId: 'gpt-6-luna', apiKey: 'fixture',
    createSession: async ({ tools, systemPrompt }) => {
      const read = tools.find((tool) => tool.name === 'read_file');
      if (nodeId === 'clarify_scope') assert.doesNotMatch(JSON.stringify(read?.parameters), /"const":"input"/);
      else assert.match(read?.description ?? '', /scope_brief, clarify_questions/);
      const session = new FakePiSession(tools, Array.isArray(scenario) ? scenario[sessions.length]! : scenario);
      session.systemPrompt = systemPrompt;
      sessions.push(session);
      return session as unknown as AgentSession;
    } });
  const controller = new AbortController();
  const execute = () => executor.execute({ project, node, workspace, pack,
    idempotencyKey: `${project.id}:${node.id}`, signal: controller.signal });
  return { root, db, pack, project, node, workspace, sessions, controller, executor, execute };
}

async function setupFullstack(scenario: 'builder_fix' | 'builder_asset_repair' | 'builder_no_retest' | 'builder_many_retests'
  | 'builder_repair_exhaustion' | 'builder_infra' | 'builder_missing_then_submit'
  | 'builder_invalid_exit' | 'builder_docker_cli_exit' | 'builder_timeout'
  | 'builder_timeout_then_fix' | 'builder_timeout_exhaustion' | 'builder_timeout_no_tap' | 'audit_receipt'
  | 'audit_block_then_builder_repair', options: { maxAutoRetries?: number } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-pi-fullstack-test-'));
  const packDir = path.join(root, 'crews/mvp-fullstack-crew');
  await cp(path.join(process.cwd(), 'crews/mvp-fullstack-crew'), packDir, { recursive: true });
  const manifestFile = path.join(packDir, 'crew.yaml');
  await writeFile(manifestFile, (await readFile(manifestFile, 'utf8')).replaceAll('runtime: messages-tool-use', 'runtime: pi'));
  if (options.maxAutoRetries !== undefined) {
    const workflowFile = path.join(packDir, 'workflow.yaml');
    await writeFile(workflowFile, (await readFile(workflowFile, 'utf8'))
      .replace('maxAutoRetries: 2', `maxAutoRetries: ${options.maxAutoRetries}`));
  }
  const pack = await loadCrewPack(packDir);
  const nodeId = scenario === 'audit_receipt' || scenario === 'audit_block_then_builder_repair'
    ? 'independent_audit' : 'implement_app';
  const node = pack.workflow.nodes.find((item) => item.id === nodeId)!;
  if (nodeId === 'implement_app') node.next = 'done';
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const project = db.createProject({ title: 'Pi 五角色工具测试', demand: '合成状态页',
    chatId: 'test-chat', rootId: 'test-root', ownerId: 'owner', packId: pack.manifest.id,
    packVersion: pack.manifest.version, packHash: await hashPack(pack.dir), entryNodeId: nodeId,
    budgetLimitUsd: 2.5, stepLimitUsd: .45 });
  db.emitEvent(project.id, 'gate_decision', {
    nodeId: 'gate_kickoff', decision: 'approve', actorId: 'owner', answers: {},
  });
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
    const sourceHash = hashSourceArtifacts(node.validatorConfig!.auditor_verified_real_files!.sourceArtifacts!
      .map((id) => ({ id, bytes: Buffer.from(source.get(id)![1], 'utf8') })));
    db.emitEvent(project.id, 'audit_sandbox_test', { nodeId, sourceHash,
      exitCode: 0, timedOut: false, output: `${passOutput}MODEL_API_KEY=do-not-prompt`, durationMs: 1 });
  }
  let sandboxCalls = 0;
  const sandbox: NodeSandbox = { runTests: async (sourceDir): Promise<SandboxResult> => {
    sandboxCalls++;
    if (scenario === 'audit_block_then_builder_repair') {
      const tests = await readFile(path.join(sourceDir, 'tests/server.test.mjs'), 'utf8');
      const server = await readFile(path.join(sourceDir, 'app/server.mjs'), 'utf8');
      const red = tests.includes("test('status 201'") && server.includes('return 200');
      return { exitCode: red ? 1 : 0,
        output: red ? '✖ status 201: expected 201 got 200\nℹ tests 1\nℹ pass 0\nℹ fail 1\n' : passOutput,
        durationMs: 1, image: 'node@sha256:' + 'a'.repeat(64), timedOut: false };
    }
    if (scenario === 'builder_infra') throw new Error('MODEL_API_KEY=raw-secret /Users/private/.env.local');
    if (scenario === 'builder_invalid_exit' || scenario === 'builder_docker_cli_exit'
      || scenario === 'builder_timeout' || scenario === 'builder_timeout_then_fix'
      || scenario === 'builder_timeout_exhaustion' || scenario === 'builder_timeout_no_tap') {
      const timedOut = scenario.startsWith('builder_timeout')
        && !(scenario === 'builder_timeout_then_fix' && sandboxCalls > 1);
      return { exitCode: scenario === 'builder_invalid_exit' ? -1
        : scenario === 'builder_docker_cli_exit' ? 125 : timedOut ? -1 : 0,
        output: timedOut
          ? `${failureOutput}\nDiagnostic only (forced exit; not a pass):\nERR_HTTP_HEADERS_SENT\n`
            + 'at file:///work/app/server.mjs:233:12\nat /work/app/../secret.mjs:10:1\n'
            + 'ℹ tests 10\nℹ pass 1\nℹ fail 9\n'
          : passOutput, durationMs: 1, image: 'node@sha256:' + 'a'.repeat(64),
        timedOut,
        ...(timedOut ? { timeoutDiagnostic: { exitCode: 1,
          output: scenario === 'builder_timeout_no_tap'
            ? `Docker CLI failed\n${failureOutput}`
            : 'ERR_HTTP_HEADERS_SENT\nat file:///work/app/server.mjs:233:12\n'
              + 'at /work/app/../secret.mjs:10:1\nℹ tests 10\nℹ pass 1\nℹ fail 9\n' } } : {}) };
    }
    const failingTests = scenario === 'builder_missing_then_submit' ? 0 : scenario === 'builder_many_retests' ? 5
      : scenario === 'builder_repair_exhaustion' ? 9 : 1;
    return { exitCode: sandboxCalls <= failingTests ? 1 : 0,
      output: sandboxCalls <= failingTests ? failureOutput : passOutput,
      durationMs: 1, image: 'node@sha256:' + 'a'.repeat(64), timedOut: false };
  } };
  const sessions: FakePiSession[] = [];
  const executor = new PiAgentExecutor(db, { providerId: 'opencode-go', modelId: 'gpt-6-luna',
    apiKey: 'fixture-api-key-for-pi', sandbox,
    createSession: async ({ tools, systemPrompt }) => {
      const phase = scenario === 'audit_block_then_builder_repair'
        ? sessions.length === 0 ? 'audit_block' : 'builder_audit_repair' : scenario;
      const session = new FakePiSession(tools, phase);
      session.systemPrompt = systemPrompt;
      sessions.push(session);
      return session as unknown as AgentSession;
    } });
  return { root, db, pack, project, node, workspace, sessions, executor,
    sandboxCalls: () => sandboxCalls,
    execute: () => executor.execute({ project, node, workspace, pack,
      idempotencyKey: `${project.id}:${node.id}`, signal: new AbortController().signal }) };
}

async function seedBlockedReport(state: Awaited<ReturnType<typeof setupFullstack>>, content: string): Promise<string> {
  const relative = 'audit/audit-verdict.md';
  const file = path.join(state.workspace.artifactsDir, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  state.db.raw.prepare(`INSERT INTO artifact_revisions
    (project_id,artifact_id,version,rel_path,content_sha256,snapshot_path,upstream_hashes,created_by_agent,trigger_reason,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(state.project.id, 'audit_report', 1, relative,
      createHash('sha256').update(content).digest('hex'), 'fixture', '{}',
      'qa-security-auditor', 'fixture', new Date().toISOString());
  state.db.emitEvent(state.project.id, 'audit_blocked', {
    nodeId: 'independent_audit', retryNode: 'implement_app', attempt: 1 });
  state.db.emitEvent(state.project.id, 'step_completed', {
    nodeId: 'independent_audit', next: 'implement_app' });
  return file;
}

async function retainBuilderDraft(state: Awaited<ReturnType<typeof setupFullstack>>): Promise<void> {
  const builder = state.pack.workflow.nodes.find((item) => item.id === 'implement_app')!;
  const stage = path.join(state.root, 'workspace', state.project.id,
    'roles/fullstack-builder/scratch/.agent-tools/implement_app');
  for (const id of builder.outputs ?? []) {
    const relative = state.pack.manifest.artifacts.find((item) => item.id === id)!.path;
    const target = path.join(stage, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await cp(path.join(state.workspace.artifactsDir, relative), target);
  }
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
    assert.equal((state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_attempt_started'")
      .get(state.project.id) as { n: number }).n, 1);
    assert.equal((state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_attempt_closed'")
      .get(state.project.id) as { n: number }).n, 1);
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

test('Pi budget restart uses the routed adapter, verified old draft and a newly billed attempt', async () => {
  const state = await setup(['budget_pause', 'budget_restart_success']);
  try {
    const router = new RuntimeExecutorRouter({ messages: { execute: async () => { throw new Error('WRONG_RUNTIME'); },
      budgetRestartMode: 'new-attempt-with-draft' }, pi: state.executor });
    assert.equal(router.supportsBudgetRestart('pi'), true);
    assert.equal(router.supportsBudgetRestart('acp:codex'), false);
    const runner = new WorkflowRunner(state.db, state.root, state.pack, router);
    assert.equal((await runner.resume(state.project.id)).status, 'budget_paused');
    assert.ok(Math.abs(state.db.getProject(state.project.id)!.spent_usd - .46) < 1e-9);
    const restarted = runner.restartBudgetPaused(state.project.id, 'owner', 80, 250, 'owner-budget-command');
    assert.equal(restarted.duplicate, false);
    assert.equal(restarted.project.step_limit_usd, .8);
    assert.equal((await runner.resume(state.project.id)).status, 'waiting_gate');
    assert.match(await readFile(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md'), 'utf8'), /重启后重新提交/);
    assert.ok(Math.abs(state.db.getProject(state.project.id)!.spent_usd - .462) < 1e-9);
    assert.equal((state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_attempt_started'")
      .get(state.project.id) as { n: number }).n, 2);
    assert.equal((state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_attempt_closed'")
      .get(state.project.id) as { n: number }).n, 2);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('Pi budget restart rejects a changed draft before another remote attempt', async () => {
  const state = await setup(['budget_pause', 'budget_restart_success']);
  try {
    const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor);
    assert.equal((await runner.resume(state.project.id)).status, 'budget_paused');
    runner.restartBudgetPaused(state.project.id, 'owner', 80, 250, 'owner-budget-command');
    const draft = path.join(state.workspace.scratchDir, '.agent-tools/clarify_scope/brief/scope-brief.md');
    await writeFile(draft, 'tampered draft');
    await assert.rejects(runner.resume(state.project.id), /BUDGET_RESTART_DRAFT_CHANGED/);
    assert.equal(state.sessions.length, 1);
    assert.ok(Math.abs(state.db.getProject(state.project.id)!.spent_usd - .46) < 1e-9);
    assert.equal((state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_attempt_started'")
      .get(state.project.id) as { n: number }).n, 1);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('Pi provider exception remains reconcilable after runner restart and cannot replay before owner retry', async () => {
  const state = await setup('uncertain_provider');
  let restartedDb: CrewDb | undefined;
  let originalClosed = false;
  try {
    const running = new WorkflowRunner(state.db, state.root, state.pack, state.executor);
    await assert.rejects(running.resume(state.project.id), /PROVIDER_OUTCOME_UNCERTAIN/);
    assert.equal(state.db.getProject(state.project.id)?.status, 'failed');
    assert.equal(state.db.getProject(state.project.id)?.error_message, 'MODEL_ATTEMPT_UNKNOWN_OUTCOME');
    assert.equal((state.db.raw.prepare(`SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='step_failed'
      AND json_extract(payload_json,'$.message') LIKE '%PROVIDER_OUTCOME_UNCERTAIN%'`)
      .get(state.project.id) as { n: number }).n, 1);
    const started = state.db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='agent_attempt_started'")
      .get(state.project.id) as { payload_json: string };
    const attemptId = (JSON.parse(started.payload_json) as { attemptId: string }).attemptId;
    assert.ok(attemptId);
    let replayCalls = 0;
    const replay = { execute: async () => { replayCalls++; throw new Error('MUST_NOT_REPLAY'); } };
    state.db.close();
    originalClosed = true;
    restartedDb = new CrewDb(path.join(state.root, 'data/crewos.sqlite'));
    const recovered = new WorkflowRunner(restartedDb, state.root, state.pack, replay);
    assert.equal((await recovered.resume(state.project.id)).status, 'failed');
    assert.equal(restartedDb.getProject(state.project.id)?.error_message, 'MODEL_ATTEMPT_UNKNOWN_OUTCOME');
    assert.equal(replayCalls, 0);
    assert.equal((restartedDb.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?')
      .get(state.project.id) as { n: number }).n, 0);
    assert.throws(() => recovered.retryFailed(state.project.id, 'owner'), /RETRY_UNKNOWN_OUTCOME_REQUIRES_RECONCILIATION/);
    assert.throws(() => recovered.reconcileUnknownAttempt(state.project.id, 'intruder', attemptId, .002, 'invoice-test-1'),
      /ATTEMPT_RECONCILIATION_FORBIDDEN/);
    const reconciled = recovered.reconcileUnknownAttempt(state.project.id, 'owner', attemptId, .002, 'invoice-test-1');
    assert.equal(reconciled.status, 'failed');
    assert.equal(reconciled.error_message, 'MODEL_ATTEMPT_RECONCILED_RETRY_REQUIRED');
    assert.equal(reconciled.spent_usd, .002);
    assert.equal(recovered.reconcileUnknownAttempt(state.project.id, 'owner', attemptId, .002, 'invoice-test-1').spent_usd, .002);
    assert.throws(() => recovered.reconcileUnknownAttempt(state.project.id, 'owner', attemptId, .003, 'invoice-test-1'),
      /ATTEMPT_RECONCILIATION_CONFLICT/);
    assert.equal((restartedDb.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_attempt_closed'")
      .get(state.project.id) as { n: number }).n, 1);
    assert.equal(replayCalls, 0);
    assert.equal(recovered.retryFailed(state.project.id, 'owner').status, 'queued');
  } finally { restartedDb?.close(); if (!originalClosed) state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('Pi result and charged usage without a committed checkpoint remain unknown after restart', async () => {
  const state = await setup();
  let restartedDb: CrewDb | undefined;
  try {
    const attemptId = '11111111-2222-4333-8444-555555555555';
    state.db.emitEvent(state.project.id, 'agent_attempt_started', { attemptId, attemptNo: 1,
      nodeId: 'clarify_scope', runtime: 'pi', idempotencyKey: 'synthetic-lineage' });
    state.db.addCost(state.project.id, .03);
    state.db.emitEvent(state.project.id, 'telemetry_span', { nodeId: 'clarify_scope', costUsd: .03 });
    restartedDb = new CrewDb(path.join(state.root, 'data/crewos.sqlite'));
    let calls = 0;
    const recovered = new WorkflowRunner(restartedDb, state.root, state.pack, { execute: async () => {
      calls++; throw new Error('MUST_NOT_REPLAY');
    } });
    assert.equal((await recovered.resume(state.project.id)).status, 'failed');
    assert.equal(calls, 0);
    assert.equal(restartedDb.getProject(state.project.id)?.spent_usd, .03);
    assert.equal((restartedDb.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=?')
      .get(state.project.id) as { n: number }).n, 0);
    assert.throws(() => recovered.retryFailed(state.project.id, 'owner'), /RETRY_UNKNOWN_OUTCOME_REQUIRES_RECONCILIATION/);
  } finally { restartedDb?.close(); state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('reconciling an unknown Pi charge at the project limit pauses before another attempt', async () => {
  const state = await setup();
  try {
    const attemptId = '22222222-3333-4444-8555-666666666666';
    state.db.emitEvent(state.project.id, 'agent_attempt_started', { attemptId, attemptNo: 1,
      nodeId: 'clarify_scope', runtime: 'pi', idempotencyKey: 'synthetic-lineage' });
    state.db.addCost(state.project.id, 2.49);
    let calls = 0;
    const runner = new WorkflowRunner(state.db, state.root, state.pack, { execute: async () => {
      calls++; throw new Error('MUST_NOT_REPLAY');
    } });
    assert.equal((await runner.resume(state.project.id)).status, 'failed');
    const reconciled = runner.reconcileUnknownAttempt(state.project.id, 'owner', attemptId, .02, 'invoice-test-2');
    assert.equal(reconciled.status, 'budget_paused');
    assert.ok(Math.abs(reconciled.spent_usd - 2.51) < 1e-9);
    assert.equal(calls, 0);
    assert.equal((await runner.resume(state.project.id)).status, 'budget_paused');
    assert.equal(calls, 0);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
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

test('Pi repairs a declared schema draft in the same bounded session before workflow publication', async () => {
  const state = await setup('design_invalid_then_fix', 'design_contract');
  try {
    const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor);
    assert.equal((await runner.resume(state.project.id)).status, 'done');
    assert.equal(state.sessions.length, 1);
    assert.equal(state.sessions[0]?.prompts.length, 2);
    assert.match(await readFile(path.join(state.workspace.artifactsDir, 'specs/system-contract.md'), 'utf8'), /z\.object/);
    assert.equal((state.db.raw.prepare(`SELECT count(*) AS n FROM project_events WHERE project_id=?
      AND kind='agent_draft_rejected' AND json_extract(payload_json,'$.code') LIKE 'SCHEMA_REQUIRED%'`)
      .get(state.project.id) as { n: number }).n, 1);
    assert.equal((state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_attempt_started'")
      .get(state.project.id) as { n: number }).n, 1);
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
    assert.match(session.lastPrompt, /app_server → app\/server\.mjs/);
    assert.match(session.lastPrompt, /app_tests → tests\/server\.test\.mjs/);
    assert.match(session.lastPrompt, /system_spec → specs\/system-contract\.md/);
    assert.match(session.lastPrompt, /按这些路径计算相对 import/);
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

test('Pi rejects an undeclared static script during write and accepts an inline repair before Docker', async () => {
  const state = await setupFullstack('builder_asset_repair');
  try {
    const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor, undefined,
      state.executor.options.sandbox);
    assert.equal((await runner.resume(state.project.id)).status, 'done');
    assert.equal(state.sandboxCalls(), 3);
    assert.match(state.sessions[0]!.lastPrompt, /单页脚本与样式可直接内联 HTML/);
    assert.equal((state.db.raw.prepare(`SELECT count(*) AS n FROM project_events WHERE project_id=?
      AND kind='agent_tool_call' AND json_extract(payload_json,'$.reason')='STATIC_ASSET_UNDECLARED'`)
      .get(state.project.id) as { n: number }).n, 1);
    assert.match(await readFile(path.join(state.workspace.artifactsDir, 'app/public/index.html'), 'utf8'),
      /<script>document\.body/);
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
    await assert.rejects(runner.resume(state.project.id), /PI_TEST_SANDBOX_UNAVAILABLE/);
    assert.equal(state.sandboxCalls(), 1);
    assert.equal(state.sessions[0]!.aborted, true);
    assert.match(state.sessions[0]!.lastTestError, /PI_TEST_SANDBOX_UNAVAILABLE/);
    assert.doesNotMatch(state.sessions[0]!.lastTestError, /raw-secret|\/Users\/private/);
    assert.equal((state.db.raw.prepare('SELECT COUNT(*) AS n FROM step_checkpoints WHERE project_id=?')
      .get(state.project.id) as { n: number }).n, 0);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('Pi fails closed on Docker CLI exits and timeouts without trusted TAP evidence', async () => {
  for (const scenario of ['builder_invalid_exit', 'builder_docker_cli_exit', 'builder_timeout_no_tap'] as const) {
    const state = await setupFullstack(scenario);
    try {
      const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor, undefined,
        state.executor.options.sandbox);
      await assert.rejects(runner.resume(state.project.id), scenario === 'builder_timeout_no_tap'
        ? /PI_TEST_TIMEOUT_UNDIAGNOSED/ : /PI_TEST_SANDBOX_UNAVAILABLE/);
      assert.equal(state.sandboxCalls(), 1);
      assert.equal(state.sessions[0]!.aborted, true);
      const message = state.sessions[0]!.lastTestError;
      assert.match(message, scenario === 'builder_timeout_no_tap'
        ? /PI_TEST_TIMEOUT_UNDIAGNOSED/ : /PI_TEST_SANDBOX_UNAVAILABLE/);
      assert.doesNotMatch(message, /expected 200|fixture-api-key-for-pi|private-token|another-secret|\/Users\/private/);
      assert.equal((state.db.raw.prepare('SELECT COUNT(*) AS n FROM step_checkpoints WHERE project_id=?')
        .get(state.project.id) as { n: number }).n, 0);
      assert.equal((state.db.raw.prepare('SELECT COUNT(*) AS n FROM artifact_revisions WHERE project_id=?')
        .get(state.project.id) as { n: number }).n, 0);
    } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
  }
});

test('Pi returns bounded timeout evidence but keeps an un-retested draft unpublished', async () => {
  const state = await setupFullstack('builder_timeout');
  try {
    const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor, undefined,
      state.executor.options.sandbox);
    await assert.rejects(runner.resume(state.project.id), /PI_REQUIRED_WORK_MISSING/);
    assert.equal(state.sandboxCalls(), 1);
    assert.equal((state.db.raw.prepare('SELECT COUNT(*) AS n FROM artifact_revisions WHERE project_id=?')
      .get(state.project.id) as { n: number }).n, 0);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('Pi can repair one diagnostic-backed timeout and publish only after a fresh green test', async () => {
  const state = await setupFullstack('builder_timeout_then_fix');
  try {
    const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor, undefined,
      state.executor.options.sandbox);
    assert.equal((await runner.resume(state.project.id)).status, 'done');
    assert.equal(state.sandboxCalls(), 3); // model timeout, model retest, independent workflow test
    assert.match(await readFile(path.join(state.workspace.artifactsDir, 'app/server.mjs'), 'utf8'), /return 200/);
    assert.equal((state.db.raw.prepare('SELECT COUNT(*) AS n FROM artifact_revisions WHERE project_id=?')
      .get(state.project.id) as { n: number }).n, 3);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('Pi caps repeated diagnostic-backed timeouts at the ninth failed test', async () => {
  const state = await setupFullstack('builder_timeout_exhaustion');
  try {
    const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor, undefined,
      state.executor.options.sandbox);
    await assert.rejects(runner.resume(state.project.id), /PI_TEST_REPAIR_LIMIT/);
    assert.equal(state.sandboxCalls(), 9);
    assert.equal(state.sessions[0]!.aborted, true);
    assert.equal((state.db.raw.prepare('SELECT COUNT(*) AS n FROM artifact_revisions WHERE project_id=?')
      .get(state.project.id) as { n: number }).n, 0);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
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

test('a published BLOCK report reaches the matching Pi builder for a targeted edit and retest', async () => {
  const state = await setupFullstack('audit_block_then_builder_repair');
  try {
    const builder = state.pack.workflow.nodes.find((item) => item.id === 'implement_app')!;
    builder.next = 'done'; // End this harness after the audited rework checkpoint.
    await retainBuilderDraft(state);
    const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor, undefined,
      state.executor.options.sandbox);
    assert.equal((await runner.resume(state.project.id)).status, 'done');
    assert.equal(state.sessions.length, 2);
    assert.equal((state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='audit_blocked'")
      .get(state.project.id) as { n: number }).n, 1);
    assert.equal((state.db.raw.prepare("SELECT count(*) AS n FROM step_checkpoints WHERE project_id=? AND node_id='implement_app'")
      .get(state.project.id) as { n: number }).n, 1);
    assert.match(state.sessions[1]!.lastPrompt, /AUDIT_FIXTURE: change status to 201/);
    assert.deepEqual(state.sessions[1]!.called.filter((name) => ['read_file', 'edit_file', 'test'].includes(name)),
      ['read_file', 'read_file', 'test', 'edit_file', 'read_file', 'test']);
    assert.match(await readFile(path.join(state.workspace.artifactsDir, 'app/server.mjs'), 'utf8'), /return 201/);
    assert.match(await readFile(path.join(state.workspace.artifactsDir, 'tests/server.test.mjs'), 'utf8'), /status 201/);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('zero automatic audit retries still deliver the formal BLOCK report after owner manual repair', async () => {
  const state = await setupFullstack('audit_block_then_builder_repair', { maxAutoRetries: 0 });
  try {
    const builder = state.pack.workflow.nodes.find((item) => item.id === 'implement_app')!;
    builder.next = 'done';
    await retainBuilderDraft(state);
    const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor, undefined,
      state.executor.options.sandbox);
    const exhausted = await runner.resume(state.project.id);
    assert.equal(exhausted.status, 'failed');
    assert.equal(exhausted.error_message, 'AUDIT_RETRY_EXHAUSTED');
    assert.equal((state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='audit_blocked'")
      .get(state.project.id) as { n: number }).n, 0);
    assert.equal((state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='audit_retry_exhausted'")
      .get(state.project.id) as { n: number }).n, 1);
    assert.throws(() => runner.retryFailed(state.project.id, 'intruder'), /RETRY_FORBIDDEN/);
    assert.equal(runner.retryFailed(state.project.id, 'owner').current_node_id, 'implement_app');
    assert.equal((await runner.resume(state.project.id)).status, 'done');
    assert.equal(state.sessions.length, 2);
    assert.match(state.sessions[1]!.lastPrompt, /AUDIT_FIXTURE: change status to 201/);
    assert.deepEqual(state.sessions[1]!.called.filter((name) => ['read_file', 'edit_file', 'test'].includes(name)),
      ['read_file', 'read_file', 'test', 'edit_file', 'read_file', 'test']);
    assert.match(await readFile(path.join(state.workspace.artifactsDir, 'app/server.mjs'), 'utf8'), /return 201/);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('a later non-audit route does not reuse an old BLOCK report in the Pi prompt', async () => {
  const state = await setupFullstack('builder_fix');
  try {
    await seedBlockedReport(state, 'VERDICT: BLOCK\nSTALE_AUDIT_FIXTURE');
    state.db.emitEvent(state.project.id, 'step_completed', {
      nodeId: 'design_contract', next: 'implement_app' });
    await state.execute();
    assert.equal(state.sessions.length, 1);
    assert.doesNotMatch(state.sessions[0]!.lastPrompt, /STALE_AUDIT_FIXTURE|上次独立审计的已发布 BLOCK/);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('Pi rejects a changed or oversized BLOCK report before creating a model session', async () => {
  for (const mode of ['tampered', 'oversized']) {
    const state = await setupFullstack('builder_fix');
    try {
      const report = `VERDICT: BLOCK\nAUDIT_FIXTURE: ${mode}`;
      const file = await seedBlockedReport(state, mode === 'oversized'
        ? `${report}${'x'.repeat(17_000)}` : report);
      if (mode === 'tampered') await writeFile(file, `${report}\nchanged`);
      await assert.rejects(state.execute(), mode === 'tampered'
        ? /PI_AUDIT_FEEDBACK_TAMPERED/ : /PI_AUDIT_FEEDBACK_TOO_LARGE/);
      assert.equal(state.sessions.length, 0);
    } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
  }
});

test('Pi stops after five blocked reads and keeps incurred cost without publishing', async () => {
  const state = await setup('design_limit', 'design_contract');
  try {
    const runner = new WorkflowRunner(state.db, state.root, state.pack, state.executor);
    await assert.rejects(runner.resume(state.project.id), /PI_TOOL_REJECTION_LIMIT/);
    assert.equal(state.db.getProject(state.project.id)?.status, 'failed');
    assert.equal(state.db.getProject(state.project.id)?.error_message, 'MODEL_ATTEMPT_UNKNOWN_OUTCOME');
    assert.equal((state.db.raw.prepare(`SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='step_failed'
      AND json_extract(payload_json,'$.message') LIKE '%PI_TOOL_REJECTION_LIMIT%'`)
      .get(state.project.id) as { n: number }).n, 1);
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

test('Pi uses the approved workflow gate in system context and rejects a missing decision before model creation', async () => {
  const state = await setup('design_repair', 'design_contract');
  try {
    await state.execute();
    assert.match(state.sessions[0]!.systemPrompt, /系统账本 project_events.gate_decision/);
    assert.match(state.sessions[0]!.systemPrompt, /gate_kickoff.*批准继续执行/);
    const calls = state.sessions.length;
    state.db.raw.prepare("DELETE FROM project_events WHERE project_id=? AND kind='gate_decision'").run(state.project.id);
    await assert.rejects(state.execute(), /GATE_CONTEXT_MISSING/);
    assert.equal(state.sessions.length, calls, 'missing gate context cannot start another model session');
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('Pi rejects legacy or changed audit hashes before creating a model session', async () => {
  for (const sourceHash of ['a'.repeat(64), 'v2:' + 'a'.repeat(64)]) {
    const state = await setupFullstack('audit_receipt');
    try {
      state.db.raw.prepare("UPDATE project_events SET payload_json=json_set(payload_json,'$.sourceHash',?) WHERE project_id=? AND kind='audit_sandbox_test'")
        .run(sourceHash, state.project.id);
      await assert.rejects(state.execute(), sourceHash.startsWith('v2:')
        ? /PI_AUDIT_EVIDENCE_MISMATCH/ : /PI_AUDIT_EVIDENCE_MISSING/);
      assert.equal(state.sessions.length, 0);
    } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
  }
});

test('five-role releaseEvidence gate supplies owner document rejection to the shared runtime context', async () => {
  const state = await setupFullstack('builder_fix');
  try {
    const node = state.pack.workflow.nodes.find((item) => item.id === 'compose_delivery_doc')!;
    const feedback = '补充HOST、PORT、CREWOS_DATA_DIR运行说明，保持12人上限';
    state.db.emitEvent(state.project.id, 'gate_decision', {
      nodeId: 'gate_release_accept', actorId: 'owner', decision: 'reject', answers: { feedback },
    });
    const context = workflowGateContext(state.db, {
      project: state.project, node, workspace: state.workspace, pack: state.pack,
      idempotencyKey: 'five-role-rejection', signal: new AbortController().signal,
    });
    assert.equal(context.returnFeedback, feedback);
    assert.match(context.trustedReturnContext, /gate_release_accept/);
    assert.doesNotMatch(context.trustedReturnContext, /保持12人上限/);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('Pi first-node rework receives owner kickoff rejection and expires it after approval', async () => {
  const state = await setup();
  try {
    const feedback = 'Pi是角色SDK，删除树莓派硬件假设';
    state.db.emitEvent(state.project.id, 'gate_decision', {
      nodeId: 'gate_kickoff', actorId: 'owner', decision: 'reject', answers: { feedback },
    });
    await state.execute();
    assert.match(state.sessions[0]!.lastPrompt, /Pi是角色SDK，删除树莓派硬件假设/);
    assert.match(state.sessions[0]!.systemPrompt, /gate_kickoff.*打回本节点/);
    assert.doesNotMatch(state.sessions[0]!.systemPrompt, /删除树莓派硬件假设/);
    state.db.emitEvent(state.project.id, 'gate_decision', {
      nodeId: 'gate_kickoff', actorId: 'owner', decision: 'approve', answers: {},
    });
    const context = workflowGateContext(state.db, { project: state.project, node: state.node,
      workspace: state.workspace, pack: state.pack, idempotencyKey: 'expire-kickoff',
      signal: new AbortController().signal });
    assert.equal(context.repairFeedback, undefined);
    state.db.emitEvent(state.project.id, 'gate_decision', {
      nodeId: 'gate_kickoff', actorId: 'intruder', decision: 'reject', answers: { feedback },
    });
    const sessions = state.sessions.length;
    await assert.rejects(state.execute(), /REPAIR_GATE_CONTEXT_INVALID/);
    assert.equal(state.sessions.length, sessions);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});

test('Pi names a missing retained output and accepts its explicit resubmission in the same bounded session', async () => {
  const state = await setupFullstack('builder_missing_then_submit');
  try {
    const result = await state.execute();
    assert.equal(state.sessions.length, 1);
    assert.equal(state.sessions[0]!.prompts.length, 2);
    assert.match(result.artifacts.app_html!, /retained HTML/);
    assert.equal(state.sandboxCalls(), 2);
    assert.equal(result.costUsd, .004);
  } finally { state.db.close(); await rm(state.root, { recursive: true, force: true }); }
});
