import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { client, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import type { RoleExecutor, ExecutionResult } from '../engine/workflow.js';
import type { CrewDb } from '../store/db.js';
import { loadRoleProfile } from './role-profile.js';
import { RoleToolWorkspace } from './role-tool-workspace.js';
import { RuntimeExecutionError } from './runtime-error.js';
import { prepareMacAcpSandbox } from './acp-os-sandbox.js';

const require = createRequire(import.meta.url);
const pinnedCodexAcp = require.resolve('@agentclientprotocol/codex-acp');
const maxInputBytes = 60_000;
const maxOutputBytes = 60_000;

type ExecuteInput = Parameters<RoleExecutor['execute']>[0];

function childEnvironment(stageDir: string, credential?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ['PATH', 'LANG', 'LC_ALL', 'SSL_CERT_FILE']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  env.HOME = path.join(stageDir, 'home');
  env.CODEX_HOME = path.join(stageDir, 'home', '.codex');
  env.TMPDIR = path.join(stageDir, 'tmp');
  env.INITIAL_AGENT_MODE = 'workspace-write';
  env.NO_BROWSER = '1';
  env.CODEX_CONFIG = JSON.stringify({ sandbox_mode: 'workspace-write', approval_policy: 'never' });
  if (credential) env.CODEX_API_KEY = credential;
  return env;
}

function killProcessTree(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32') child.kill('SIGKILL');
    else process.kill(-child.pid, 'SIGKILL');
  } catch { child.kill('SIGKILL'); }
}

function ensureContent(value: string, code: string): string {
  const bytes = Buffer.byteLength(value, 'utf8');
  if (!value.trim() || bytes > maxInputBytes) throw new Error(code);
  return value;
}

export class AcpCodexExecutor implements RoleExecutor {
  constructor(readonly db: CrewDb, readonly options: {
    credential?: string;
    /** Only protocol harnesses inject a fake agent path; production uses the pinned dependency. */
    agentScript?: string;
    agentArgs?: string[];
    /** Explicit offline-only fixture mode; never passed by the Feishu service. */
    testOnlyUnconfinedAgent?: boolean;
    /** No credential or network; for the real macOS sandbox handshake preflight. */
    offlineSandboxPreflight?: boolean;
  } = {}) {}

  async execute(input: ExecuteInput): Promise<ExecutionResult> {
    const { project, node, workspace, pack, signal } = input;
    const role = pack.manifest.roles.find((item) => item.id === node.role);
    if (!role || role.runtime !== 'acp:codex' || !node.outputs?.length) throw new Error('ACP_NODE_UNSUPPORTED');
    signal.throwIfAborted();
    const profile = await loadRoleProfile(pack, role.id);
    const stageParent = path.join(workspace.scratchDir, '.acp-runs');
    await mkdir(stageParent, { recursive: true });
    const stage = await mkdtemp(path.join(stageParent, `${node.id}-`));
    const stageInputs = path.join(stage, 'inputs');
    const stageSkills = path.join(stage, 'skills');
    const stageOutputs = path.join(stage, 'outputs');
    await Promise.all([stageInputs, stageSkills, stageOutputs, path.join(stage, 'home', '.codex'), path.join(stage, 'tmp')]
      .map((dir) => mkdir(dir, { recursive: true })));
    const toolWorkspace = new RoleToolWorkspace(workspace, pack, node);
    await toolWorkspace.prepare();
    let child: ChildProcess | undefined;
    let connection: ReturnType<ReturnType<typeof client>['connect']> | undefined;
    let sessionId: string | undefined;
    let costUsd: number | undefined;
    let violation: string | undefined;
    let budgetExceeded = false;
    const abortBudget = new AbortController();
    const duration = AbortSignal.timeout(node.agentLimits?.maxDurationMs ?? 600_000);
    const runSignal = AbortSignal.any([signal, duration, abortBudget.signal]);
    const cap = Math.min(project.step_limit_usd, project.budget_limit_usd - project.spent_usd,
      node.agentLimits?.maxCostUsd ?? Infinity);
    const fail = (code: string): RuntimeExecutionError => new RuntimeExecutionError(code, costUsd ?? 0, 'acp:codex');
    try {
      const inputFiles: string[] = [];
      for (const id of node.dependsOnArtifacts ?? []) {
        const content = ensureContent(await toolWorkspace.readInput(id), 'ACP_INPUT_INVALID');
        const target = await assertSafePath(stageInputs, `${id}.txt`);
        await writeFile(target, content, { mode: 0o400 });
        inputFiles.push(`inputs/${id}.txt`);
      }
      const skillFiles: string[] = [];
      for (const id of node.skills ?? []) {
        const skill = profile.skills.find((item) => item.id === id);
        if (!skill) throw new Error('ACP_SKILL_UNDECLARED');
        const target = await assertSafePath(stageSkills, `${id}.md`);
        await writeFile(target, ensureContent(skill.content, 'ACP_SKILL_INVALID'), { mode: 0o400 });
        skillFiles.push(`skills/${id}.md`);
      }
      const outputFiles = node.outputs.map((id) => {
        const artifact = pack.manifest.artifacts.find((item) => item.id === id);
        if (!artifact) throw new Error('ACP_OUTPUT_UNDECLARED');
        return { id, relative: `outputs/${artifact.path}`, path: artifact.path };
      });
      for (const output of outputFiles) {
        const target = await assertSafePath(stageOutputs, output.path);
        await mkdir(path.dirname(target), { recursive: true });
      }
      const prompt = [
        `角色：${profile.name} (${role.id})；正式节点：${node.id}。`,
        `身份：\n${profile.identity}\n立场：\n${profile.soul}\n角色规程：\n${profile.instructions}`,
        `项目需求：\n${ensureContent(project.demand_raw, 'ACP_DEMAND_INVALID')}`,
        node.instructions ? `节点说明：\n${node.instructions}` : '',
        `仅阅读本目录列出的输入 ${inputFiles.join(', ') || '无'} 和技能 ${skillFiles.join(', ') || '无'}。`,
        `只写以下声明输出：${outputFiles.map((item) => `${item.id}=${item.relative}`).join(', ')}。每个文件非空，最多 ${maxOutputBytes} 字节。`,
        '不要访问其他目录、启动网络请求、改动技能或输入文件，也不要声称执行了未执行的测试。结束前自行核对输出。',
      ].filter(Boolean).join('\n\n');
      if (Buffer.byteLength(prompt, 'utf8') > 100_000) throw new Error('ACP_PROMPT_TOO_LARGE');
      const agentPath = this.options.agentScript ?? pinnedCodexAcp;
      if ((this.options.testOnlyUnconfinedAgent || this.options.offlineSandboxPreflight)
        && (!this.options.agentScript || this.options.credential)) throw new Error('ACP_TEST_MODE_INVALID');
      if (this.options.testOnlyUnconfinedAgent) {
        const fixturePath = path.join(process.cwd(), 'test/fixtures/fake-acp-agent.mjs');
        if (path.resolve(agentPath) !== fixturePath) throw new Error('ACP_TEST_MODE_INVALID');
        const fixtureInfo = await lstat(fixturePath);
        const repoReal = await realpath(process.cwd());
        if (!fixtureInfo.isFile() || fixtureInfo.isSymbolicLink()
          || await realpath(agentPath) !== path.join(repoReal, 'test/fixtures/fake-acp-agent.mjs')) {
          throw new Error('ACP_TEST_MODE_INVALID');
        }
      }
      const launch = this.options.testOnlyUnconfinedAgent
        ? { command: process.execPath, args: [agentPath], profileKind: 'unconfined-fixture' }
        : await prepareMacAcpSandbox({ stage, agentPath, repoRoot: process.cwd(),
          offlinePreflight: this.options.offlineSandboxPreflight });
      child = spawn(launch.command, [...launch.args, ...(this.options.agentArgs ?? [])], {
        cwd: stage, env: childEnvironment(stage, this.options.credential),
        stdio: ['pipe', 'pipe', 'ignore'], detached: process.platform !== 'win32',
      });
      this.db.emitEvent(project.id, this.options.testOnlyUnconfinedAgent
        ? 'acp_protocol_fixture_started' : 'acp_sandbox_started', { nodeId: node.id, roleId: role.id,
        profileKind: launch.profileKind });
      const acp = client({ name: 'CrewOS' });
      const deny = ({ method }: { method: string }) => {
        violation = `ACP_CLIENT_METHOD_DENIED:${method}`;
        this.db.emitEvent(project.id, 'acp_permission_denied', { nodeId: node.id, roleId: role.id, method });
        throw RequestError.methodNotFound(method);
      };
      acp.onRequest(methods.client.session.requestPermission, () => {
        violation = 'ACP_PERMISSION_REQUESTED';
        this.db.emitEvent(project.id, 'acp_permission_denied', { nodeId: node.id, roleId: role.id, method: methods.client.session.requestPermission });
        return { outcome: { outcome: 'cancelled' } };
      });
      for (const method of [methods.client.fs.readTextFile, methods.client.fs.writeTextFile,
        methods.client.terminal.create, methods.client.terminal.output, methods.client.terminal.release,
        methods.client.terminal.waitForExit, methods.client.terminal.kill] as const) {
        acp.onRequest(method, deny);
      }
      const seenToolIds = new Set<string>();
      acp.onNotification(methods.client.session.update, ({ params }) => {
        if (params.sessionId !== sessionId) {
          violation = 'ACP_SESSION_CROSSING';
          return;
        }
        const update = params.update;
        if (update.sessionUpdate === 'usage_update' && update.cost) {
          if (update.cost.currency !== 'USD' || !Number.isFinite(update.cost.amount)
            || update.cost.amount < 0 || (costUsd !== undefined && update.cost.amount < costUsd)) {
            violation = 'ACP_COST_INVALID';
            return;
          }
          costUsd = update.cost.amount;
          if (costUsd > cap || project.spent_usd + costUsd >= project.budget_limit_usd) {
            budgetExceeded = true;
            abortBudget.abort(new Error('BUDGET_CIRCUIT_OPEN'));
          }
        } else if (update.sessionUpdate === 'tool_call' && update.toolCallId && !seenToolIds.has(update.toolCallId)) {
          seenToolIds.add(update.toolCallId);
          this.db.emitEvent(project.id, 'agent_tool_call', { nodeId: node.id, roleId: role.id,
            tool: 'acp_agent_tool', remoteToolId: update.toolCallId, status: 'observed' },
          `acp:${input.idempotencyKey}:${update.toolCallId}`);
        }
      });
      connection = acp.connect(ndJsonStream(Writable.toWeb(child.stdin!), Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>));
      const requestOptions = { cancellationSignal: runSignal, stopWaitingOnCancel: true };
      const initialized = await connection.agent.request(methods.agent.initialize,
        { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: 'CrewOS', version: '0.2.0' } }, requestOptions);
      if (initialized.protocolVersion !== PROTOCOL_VERSION) throw new Error('ACP_PROTOCOL_MISMATCH');
      runSignal.throwIfAborted();
      const session = await connection.agent.request(methods.agent.session.new,
        { cwd: stage, mcpServers: [], additionalDirectories: [] }, requestOptions);
      sessionId = session.sessionId;
      if (!sessionId || session.modes?.currentModeId !== 'workspace-write') throw new Error('ACP_MODE_UNVERIFIED');
      const cancel = () => {
        if (connection && sessionId) void connection.agent.notify(methods.agent.session.cancel, { sessionId }).catch(() => {});
        setTimeout(() => { if (child) killProcessTree(child); }, 2000).unref();
      };
      runSignal.addEventListener('abort', cancel, { once: true });
      try {
        const response = await connection.agent.request(methods.agent.session.prompt,
          { sessionId, prompt: [{ type: 'text', text: prompt }] }, requestOptions);
        if (response.stopReason !== 'end_turn') throw new Error(`ACP_STOP_${response.stopReason.toUpperCase()}`);
      } finally { runSignal.removeEventListener('abort', cancel); }
      signal.throwIfAborted();
      if (budgetExceeded) throw fail('BUDGET_CIRCUIT_OPEN');
      if (violation) throw fail(violation);
      if (costUsd === undefined) {
        this.db.emitEvent(project.id, 'model_cost_unpriced', { nodeId: node.id, runtime: 'acp:codex' });
        throw fail('ACP_COST_UNKNOWN');
      }
      if (costUsd > cap || project.spent_usd + costUsd >= project.budget_limit_usd) throw fail('BUDGET_CIRCUIT_OPEN');
      const artifacts: Record<string, string> = {};
      for (const output of outputFiles) {
        const target = await assertSafePath(stageOutputs, output.path);
        const content = ensureContent(await readFile(target, 'utf8'), 'ACP_OUTPUT_INVALID');
        if (Buffer.byteLength(content, 'utf8') > maxOutputBytes) throw new Error('ACP_OUTPUT_TOO_LARGE');
        const proof = await toolWorkspace.writeOutput(output.id, content);
        artifacts[output.id] = content;
        this.db.emitEvent(project.id, 'agent_tool_call', { nodeId: node.id, roleId: role.id,
          tool: 'acp_output_collect', artifactId: output.id, sha256: proof.sha256, bytes: proof.bytes, status: 'succeeded' });
      }
      this.db.emitEvent(project.id, 'agent_execution', { nodeId: node.id, roleId: role.id,
        runtime: 'acp:codex', model: 'acp:codex', costUsd, usageSource: 'acp_session_cost', tokenCountsKnown: false });
      return { artifacts, costUsd, modelUsed: 'acp:codex' };
    } catch (error) {
      if (budgetExceeded) throw fail('BUDGET_CIRCUIT_OPEN');
      if (signal.aborted) throw fail('ACP_ABORTED');
      if (duration.aborted) throw fail('ACP_TIME_LIMIT');
      if (error instanceof RuntimeExecutionError) throw error;
      const message = error instanceof Error ? error.message : 'ACP_UNKNOWN_ERROR';
      throw fail(message.match(/^([A-Z][A-Z0-9_]+)(?::|$)/)?.[1] ?? 'ACP_RUNTIME_FAILED');
    } finally {
      connection?.close();
      if (child) killProcessTree(child);
      await rm(stage, { recursive: true, force: true });
    }
  }
}
