import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import { contentValidationFailure, docDeliveryClaimFailure,
  type DraftContentValidator } from '../../../../packages/protocol/src/content-validator.js';
import type { ArtifactDefinition } from '../../../../packages/protocol/src/crew.js';
import { hashPackSync } from '../../../../packages/protocol/src/hash.js';
import { validateClarifyQuestions } from '../../../../packages/protocol/src/questions.js';
import { selectModelForRole, type ModelManifest } from '../../../../packages/protocol/src/model-manifest.js';
import type { ExecutionResult, RoleExecutor } from '../engine/workflow.js';
import { redactSandboxFailureExcerpt, type NodeSandbox } from '../sandbox/docker-node.js';
import type { CrewDb } from '../store/db.js';
import { CodexAttemptMeter, codexRequestReserveUsd, readCodexAttemptKnownUsage } from './codex-attempt-meter.js';
import { CodexJsonRpcClient, resolveCodexBinary } from './codex-jsonrpc-client.js';
import { assertExternalReturnChanges, buildExternalRoleContext,
  type ExternalRoleWikiContextProvider } from './external-role-context.js';
import { createExternalRoleWiki } from './external-role-wiki.js';
import { safePiTimeoutDiagnostic } from './pi-agent-executor.js';
import type { PiGatewayConfig } from './pi-gateway-client.js';
import { loadRoleProfile } from './role-profile.js';
import { RoleToolWorkspace } from './role-tool-workspace.js';
import { RuntimeExecutionError, type RuntimeUsageProof } from './runtime-error.js';

type ExecuteInput = Parameters<RoleExecutor['execute']>[0];

const maxOutputFileBytes = 60_000;
const maxDiagnosticChars = 4_000;
const maxRepairTurns = 2;

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function safeDiagnostic(output: string, secrets: readonly string[]): string {
  let safe = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  for (const secret of secrets) {
    if (secret && secret.length >= 6) safe = safe.replaceAll(secret, '[REDACTED]');
  }
  safe = safe.replace(/\bAuthorization[ \t]*:[ \t]*[^\r\n]+/gi, 'Authorization: [REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b([A-Za-z0-9_-]*(?:api[_-]?key|secret|token|password))[ \t]*([=:])[ \t]*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1$2[REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[REDACTED]@')
    .replace(/\/(?:Users|home|root)\/[^\s:'"()]+/g, '[HOST_PATH]')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  return safe.slice(-maxDiagnosticChars).trim() || '(no sandbox stdout/stderr)';
}

async function makeTreeReadOnly(dir: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      await makeTreeReadOnly(full);
      await chmod(full, 0o555);
    } else if (entry.isFile()) {
      await chmod(full, 0o444);
    }
  }
  await chmod(dir, 0o555);
}

async function makeTreeWritableForCleanup(dir: string): Promise<void> {
  const info = await lstat(dir).catch(() => undefined);
  if (!info || info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    await chmod(dir, 0o700).catch(() => {});
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      await makeTreeWritableForCleanup(path.join(dir, entry.name));
    }
  } else if (info.isFile()) {
    await chmod(dir, 0o600).catch(() => {});
  }
}

async function readSafeOutputFile(file: string): Promise<string> {
  if (typeof constants.O_NOFOLLOW !== 'number' || typeof constants.O_NONBLOCK !== 'number') {
    throw new Error('CODEX_OUTPUT_UNSAFE');
  }
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('CODEX_OUTPUT_UNSAFE');
    if (stat.size === 0 || stat.size > maxOutputFileBytes) throw new Error('CODEX_OUTPUT_INVALID');
    const buffer = Buffer.allocUnsafe(stat.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const read = await handle.read(buffer, size, buffer.length - size, size);
      if (!read.bytesRead) break;
      size += read.bytesRead;
    }
    if (size !== stat.size) throw new Error('CODEX_OUTPUT_INVALID');
    const raw = buffer.subarray(0, size);
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
    } catch {
      throw new Error('CODEX_OUTPUT_INVALID');
    }
    if (!text.trim() || !Buffer.from(text, 'utf8').equals(raw)) throw new Error('CODEX_OUTPUT_INVALID');
    return text;
  } finally {
    await handle.close();
  }
}

async function collectCodexOutputs(outputsDir: string, declaredOutputs: readonly ArtifactDefinition[]): Promise<{
  artifacts: Record<string, string>;
  missing: string[];
}> {
  const byRel = new Map<string, ArtifactDefinition>();
  for (const artifact of declaredOutputs) {
    const normalized = artifact.path.replaceAll('\\', '/');
    if (!normalized || path.isAbsolute(normalized)
      || normalized.split('/').some((part) => !part || part === '.' || part === '..')) {
      throw new Error('CODEX_OUTPUT_UNSAFE');
    }
    byRel.set(normalized, artifact);
  }
  const rootStat = await lstat(outputsDir);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('CODEX_OUTPUT_UNSAFE');
  const artifacts: Record<string, string> = {};
  const visit = async (dir: string, relPrefix = ''): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      const stat = await lstat(full);
      if (entry.isSymbolicLink() || stat.isSymbolicLink()) throw new Error('CODEX_OUTPUT_UNSAFE');
      if (stat.isDirectory()) {
        if (![...byRel.keys()].some((allowed) => allowed.startsWith(`${rel}/`))) {
          throw new Error(`CODEX_UNDECLARED_OUTPUT: ${rel}`);
        }
        await visit(full, rel);
        continue;
      }
      if (!stat.isFile()) throw new Error('CODEX_OUTPUT_UNSAFE');
      const declared = byRel.get(rel);
      if (!declared) throw new Error(`CODEX_UNDECLARED_OUTPUT: ${rel}`);
      const safeFull = await assertSafePath(outputsDir, rel);
      artifacts[declared.id] = await readSafeOutputFile(safeFull);
    }
  };
  await visit(outputsDir);
  const missing = declaredOutputs.map((item) => item.id).filter((id) => typeof artifacts[id] !== 'string');
  return { artifacts, missing };
}

export function buildCodexChildEnv(options: {
  homeDir: string;
  tmpDir: string;
  gatewayBaseUrl: string;
  attemptApiKey: string;
  pathEnv?: string;
}): NodeJS.ProcessEnv {
  return {
    PATH: options.pathEnv ?? process.env.PATH ?? '/usr/bin:/bin',
    LANG: 'C.UTF-8',
    HOME: options.homeDir,
    CODEX_HOME: options.homeDir,
    CODEX_SQLITE_HOME: options.homeDir,
    TMPDIR: options.tmpDir,
    OPENAI_BASE_URL: options.gatewayBaseUrl,
    OPENAI_API_KEY: options.attemptApiKey,
    CODEX_API_KEY: options.attemptApiKey,
  };
}

export function buildCodexServerArgs(modelId: string, gatewayBaseUrl: string): string[] {
  return [
    'app-server',
    '--listen', 'stdio://',
    '-c', 'model_provider="crewos_gateway"',
    '-c', `model=${JSON.stringify(modelId)}`,
    '-c', 'model_providers.crewos_gateway.name="CrewOS Unified Gateway"',
    '-c', `model_providers.crewos_gateway.base_url=${JSON.stringify(gatewayBaseUrl)}`,
    '-c', 'model_providers.crewos_gateway.env_key="OPENAI_API_KEY"',
    '-c', 'model_providers.crewos_gateway.wire_api="responses"',
    '-c', 'model_providers.crewos_gateway.requires_openai_auth=false',
    '-c', 'approval_policy="never"',
    '-c', 'sandbox_mode="workspace-write"',
    '-c', 'web_search="disabled"',
    '-c', 'project_doc_max_bytes=0',
    '-c', 'analytics.enabled=false',
    '-c', 'features.multi_agent=false',
    '-c', 'features.apps=false',
    '-c', 'features.plugins=false',
    '-c', 'features.hooks=false',
    '-c', 'features.memories=false',
  ];
}

export interface CodexAppServerExecutorOptions {
  gateway?: PiGatewayConfig;
  providerId?: string;
  modelId?: string;
  manifest?: ModelManifest;
  sandbox?: NodeSandbox;
  /** Offline harness override only; production defaults to the pinned @openai/codex binary. */
  command?: string;
  /** Offline harness override only; production passes locked app-server flags. */
  args?: string[];
  /** Offline harness override only; production uses AbortSignal.timeout(maxDurationMs). */
  deadlineSignal?: AbortSignal;
  /** Optional custom Wiki retriever; defaults to createExternalRoleWiki(db). */
  wikiContext?: ExternalRoleWikiContextProvider;
}

/** Heavy-lane direct `@openai/codex` App Server JSON-RPC 2.0 executor wired to Bifrost + Egress Ledger. */
export class CodexAppServerExecutor implements RoleExecutor {
  private readonly defaultProviderId: string;
  private readonly defaultModelId: string;

  constructor(readonly db: CrewDb, readonly options: CodexAppServerExecutorOptions = {}) {
    this.defaultProviderId = options.providerId ?? options.gateway?.providerId ?? 'opencode-go';
    this.defaultModelId = options.modelId ?? 'gpt-6-luna';
  }

  recoverKnownUsage(input: ExecuteInput, attemptId: string) {
    return readCodexAttemptKnownUsage(input.workspace.scratchDir, attemptId, this.options.gateway,
      { projectId: input.project.id, nodeId: input.node.id });
  }

  async execute(input: ExecuteInput): Promise<ExecutionResult> {
    const { project, node, pack, workspace, signal } = input;
    const role = pack.manifest.roles.find((item) => item.id === node.role);
    if (!role || role.runtime !== 'codex' || !node.outputs?.length) {
      throw new Error('CODEX_NODE_UNSUPPORTED');
    }
    signal.throwIfAborted();
    if (project.pack_id !== pack.manifest.id || project.pack_version !== pack.manifest.version
      || hashPackSync(pack.dir) !== project.pack_hash) {
      throw new Error('CODEX_PACK_PIN_MISMATCH');
    }
    if (node.agentLimits?.maxToolCalls !== undefined) {
      throw new Error('CODEX_TOOL_CALL_LIMIT_UNSUPPORTED');
    }
    if (!input.runtimeAttempt) {
      throw new Error('CODEX_RUNTIME_ATTEMPT_REQUIRED');
    }
    if (!this.options.gateway) {
      throw new Error('PI_GATEWAY_CONFIG_MISSING');
    }
    const testConfig = node.validatorConfig?.sandbox_unit_tests_exit_zero;
    const needsTest = node.validators?.includes('sandbox_unit_tests_exit_zero') ?? false;
    if (needsTest && (!testConfig?.testCommand || !this.options.sandbox)) {
      throw new Error('CODEX_TEST_SANDBOX_NOT_CONFIGURED');
    }
    const command = this.options.command ?? resolveCodexBinary();
    const profile = await loadRoleProfile(pack, role.id);
    if (hashPackSync(pack.dir) !== project.pack_hash) {
      throw new Error('CODEX_PACK_PIN_MISMATCH');
    }

    const duration = this.options.deadlineSignal ?? AbortSignal.timeout(node.agentLimits?.maxDurationMs ?? 600_000);
    const runSignal = AbortSignal.any([signal, duration]);
    const maxRounds = node.agentLimits?.maxRounds ?? 24;
    const cap = Math.min(project.step_limit_usd, node.agentLimits?.maxCostUsd ?? Infinity);
    const remainingUsd = project.budget_limit_usd - project.spent_usd;
    const budgetUsd = Math.min(cap, remainingUsd);
    if (budgetUsd + 1e-12 < codexRequestReserveUsd) {
      throw new Error('BUDGET_CIRCUIT_OPEN');
    }

    const selected = this.options.manifest
      ? selectModelForRole(this.options.manifest, {
        roleId: role.id,
        nodeType: node.type,
        visionAccess: role.visionAccess === true,
      })
      : undefined;
    const resolvedProviderId = selected?.providerId ?? this.defaultProviderId;
    const resolvedModelId = selected?.modelId ?? this.defaultModelId;

    const context = await buildExternalRoleContext(this.db, input, {
      wikiContext: this.options.wikiContext ?? createExternalRoleWiki(this.db),
      runtimeInstructions: '当前为 CrewOS 重型 Codex 工作区：只读目录为 inputs/、skills/、wiki/，仅可将声明产物写入 outputs/<声明路径>，临时文件写入 scratch/。不得越出当前工作区、创建符号链接、写入未声明输出或联网。',
      outputPathForArtifact: (artifact) => `outputs/${artifact.path}`,
      maxOutputTokens: 8192,
    });
    const toolWorkspace = new RoleToolWorkspace(workspace, pack, node);
    const executionNonce = randomUUID();

    let stageDir: string | undefined;
    let meter: CodexAttemptMeter | undefined;
    let client: CodexJsonRpcClient | undefined;
    let threadId: string | undefined;
    let activeTurnId: string | undefined;
    let reconciledUsage: Awaited<ReturnType<CodexAppServerExecutor['recoverKnownUsage']>>;
    let rounds = 0;
    let fatal: string | undefined;
    let secrets: string[] = [];

    const fail = (code: string, proof?: RuntimeUsageProof) => {
      const totals = meter?.totals();
      const snap = meter?.snapshot();
      const costUsd = Math.max(totals?.costUsd ?? 0, reconciledUsage?.costUsd ?? 0);
      const inputTokens = Math.max(totals?.inputTokens ?? 0, reconciledUsage?.inputTokens ?? 0);
      const outputTokens = Math.max(totals?.outputTokens ?? 0, reconciledUsage?.outputTokens ?? 0);
      const cacheReadTokens = Math.max(totals?.cacheReadTokens ?? 0, reconciledUsage?.cacheReadTokens ?? 0);
      const outcome = proof ? 'settled' : snap?.attempted ? 'unknown' : 'not_started';
      return new RuntimeExecutionError(code, costUsd, resolvedModelId, inputTokens, outputTokens, cacheReadTokens, {
        outcome,
        ...(proof ? { usageProof: proof } : {}),
      });
    };

    try {
      stageDir = await mkdtemp(path.join(workspace.scratchDir, `.codex-${node.id}-`));
      await chmod(stageDir, 0o700);
      const homeDir = path.join(stageDir, 'home');
      const tmpDir = path.join(stageDir, 'tmp');
      const workDir = path.join(stageDir, 'work');
      const inputsDir = path.join(workDir, 'inputs');
      const skillsDir = path.join(workDir, 'skills');
      const wikiDir = path.join(workDir, 'wiki');
      const outputsDir = path.join(workDir, 'outputs');
      const scratchDir = path.join(workDir, 'scratch');
      await Promise.all([homeDir, tmpDir, inputsDir, skillsDir, wikiDir, outputsDir, scratchDir]
        .map((dir) => mkdir(dir, { recursive: true, mode: 0o700 })));

      await writeFile(path.join(homeDir, 'config.toml'), [
        `sqlite_home = ${JSON.stringify(homeDir)}`,
        '[analytics]',
        'enabled = false',
        '[features]',
        'memories = false',
        '',
      ].join('\n'), { mode: 0o600 });

      for (const id of node.dependsOnArtifacts ?? []) {
        const artifact = pack.manifest.artifacts.find((item) => item.id === id);
        if (!artifact) throw new Error(`CODEX_INPUT_NOT_DECLARED: ${id}`);
        const content = await toolWorkspace.readInput(id);
        const dest = await assertSafePath(inputsDir, artifact.path);
        await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
        await writeFile(dest, content, 'utf8');
      }
      for (const skillId of node.skills ?? []) {
        const skill = profile.skills.find((item) => item.id === skillId);
        if (!skill) throw new Error(`CODEX_SKILL_UNDECLARED: ${skillId}`);
        const dest = await assertSafePath(skillsDir, path.join(skillId, 'SKILL.md'));
        await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
        await writeFile(dest, skill.content, 'utf8');
      }
      for (const page of profile.wiki) {
        const wikiRel = page.path.replace(/^wiki\//, '');
        const dest = await assertSafePath(wikiDir, wikiRel);
        await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
        await writeFile(dest, page.content, 'utf8');
      }
      await Promise.all([makeTreeReadOnly(inputsDir), makeTreeReadOnly(skillsDir), makeTreeReadOnly(wikiDir)]);

      for (const output of context.outputs) {
        const dest = await assertSafePath(outputsDir, output.path);
        await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
      }

      if (needsTest) {
        try {
          await this.options.sandbox!.preflight?.(outputsDir, runSignal);
        } catch (error) {
          if (runSignal.aborted) throw error;
          throw new Error('CODEX_TEST_SANDBOX_UNAVAILABLE');
        }
      }

      meter = await CodexAttemptMeter.start({
        scratchDir: workspace.scratchDir,
        attemptId: input.runtimeAttempt.attemptId,
        requestKey: input.idempotencyKey,
        gateway: this.options.gateway,
        providerId: resolvedProviderId,
        modelId: resolvedModelId,
        projectId: project.id,
        nodeId: node.id,
        projectStepLimitUsd: project.step_limit_usd,
        projectRemainingUsd: remainingUsd,
        nodeLimitUsd: node.agentLimits?.maxCostUsd,
        budgetUsd,
        maxRounds,
        markDispatched: input.runtimeAttempt.markDispatched,
      });
      secrets = [meter.capability, this.options.gateway.gatewayToken, this.options.gateway.ledgerAdminToken];

      const env = buildCodexChildEnv({
        homeDir,
        tmpDir,
        gatewayBaseUrl: meter.baseUrl,
        attemptApiKey: meter.capability,
      });
      const args = this.options.args ?? buildCodexServerArgs(resolvedModelId, meter.baseUrl);

      let resolveTurn: ((turn: Record<string, unknown>) => void) | undefined;
      let rejectTurn: ((error: Error) => void) | undefined;

      client = new CodexJsonRpcClient({
        command,
        args,
        cwd: workDir,
        env,
        secrets,
        onNotification: (method, params) => {
          if (method === 'turn/started') {
            const turn = isRecord(params.turn) ? params.turn : undefined;
            if (typeof turn?.id === 'string') activeTurnId = turn.id;
            return;
          }
          if (method === 'item/completed') {
            const item = isRecord(params.item) ? params.item : undefined;
            if (item && (item.type === 'commandExecution' || item.type === 'fileChange')) {
              const itemId = typeof item.id === 'string' && item.id ? item.id : randomUUID();
              this.db.emitEvent(project.id, 'agent_tool_call', {
                nodeId: node.id,
                roleId: role.id,
                tool: `codex_${item.type}`,
                toolId: itemId,
                inputHash: digest(JSON.stringify({
                  type: item.type,
                  ...(typeof item.command === 'string' ? { command: item.command } : {}),
                  ...(Array.isArray(item.changes) ? { changes: item.changes.length } : {}),
                })),
                status: item.status === 'failed' || item.status === 'declined' ? 'failed' : 'succeeded',
              }, `codex:${digest(input.idempotencyKey)}:${executionNonce}:${digest(itemId)}`);
            }
            return;
          }
          if (method === 'turn/completed') {
            const turn = isRecord(params.turn) ? params.turn : undefined;
            const completedId = typeof turn?.id === 'string' ? turn.id : undefined;
            if (turn && (!activeTurnId || !completedId || completedId === activeTurnId)) {
              const done = resolveTurn;
              resolveTurn = undefined;
              rejectTurn = undefined;
              activeTurnId = undefined;
              done?.(turn);
            }
          }
        },
        onFatal: (error) => {
          const failTurn = rejectTurn;
          resolveTurn = undefined;
          rejectTurn = undefined;
          failTurn?.(error);
        },
      });

      const onAbort = () => {
        const code = signal.aborted ? 'CODEX_ABORTED' : 'CODEX_TIME_LIMIT';
        fatal ??= code;
        const failTurn = rejectTurn;
        resolveTurn = undefined;
        rejectTurn = undefined;
        failTurn?.(new Error(code));
        if (threadId && activeTurnId) {
          void client?.interruptTurn(threadId, activeTurnId);
        }
        void meter?.cancelLease();
      };
      runSignal.addEventListener('abort', onAbort, { once: true });

      let artifacts: Record<string, string> = {};
      try {
        if (runSignal.aborted) throw new Error(signal.aborted ? 'CODEX_ABORTED' : 'CODEX_TIME_LIMIT');
        await client.open();
        const startedThread = await client.request<Record<string, unknown>>('thread/start', {
          cwd: workDir,
          model: resolvedModelId,
          modelProvider: 'crewos_gateway',
          approvalPolicy: 'never',
          sandbox: 'workspace-write',
          ephemeral: true,
          baseInstructions: `You are an isolated CrewOS role (${role.id}) running inside Codex App Server. Read-only inputs are under inputs/, skills/, wiki/. Write only declared outputs under outputs/. Do not access files outside the workspace or the network.`,
        });
        const threadObj = isRecord(startedThread.thread) ? startedThread.thread : undefined;
        if (typeof threadObj?.id !== 'string' || !threadObj.id) {
          throw new Error('CODEX_PROTOCOL_ERROR: missing thread.id');
        }
        threadId = threadObj.id;

        const runTurn = async (promptText: string): Promise<void> => {
          if (runSignal.aborted) throw new Error(signal.aborted ? 'CODEX_ABORTED' : 'CODEX_TIME_LIMIT');
          if (++rounds > maxRounds) throw new Error('CODEX_ROUND_LIMIT');
          activeTurnId = undefined;
          const turnDone = new Promise<Record<string, unknown>>((resolve, reject) => {
            resolveTurn = resolve;
            rejectTurn = reject;
          });
          // Prevent unhandled rejection if turn/start itself fails before awaiting turnDone.
          turnDone.catch(() => {});
          const started = await client!.request<Record<string, unknown>>('turn/start', {
            threadId: threadId!,
            model: resolvedModelId,
            cwd: workDir,
            approvalPolicy: 'never',
            clientUserMessageId: `${project.id}:${node.id}:${rounds}`,
            input: [{ type: 'text', text: promptText, text_elements: [] }],
          });
          const startedTurnObj = isRecord(started.turn) ? started.turn : undefined;
          if (!activeTurnId && typeof startedTurnObj?.id === 'string') {
            activeTurnId = startedTurnObj.id;
          }
          const completed = await turnDone;
          if (runSignal.aborted) throw new Error(signal.aborted ? 'CODEX_ABORTED' : 'CODEX_TIME_LIMIT');
          const snap = meter!.snapshot();
          if (snap.lastRejection === 'CODEX_ROUND_LIMIT') throw new Error('CODEX_ROUND_LIMIT');
          if (snap.lastRejection === 'BUDGET_CIRCUIT_OPEN') throw new Error('BUDGET_CIRCUIT_OPEN');
          if (snap.unknown > 0) throw new Error('CODEX_COST_UNKNOWN');
          if (completed.status !== 'completed') {
            throw new Error(completed.status === 'interrupted' ? 'CODEX_ABORTED' : 'CODEX_TURN_FAILED');
          }
        };

        let nextPrompt = context.prompt;
        let repairAttempts = 0;
        const questionId = node.validatorConfig?.max_three_clarify_questions?.artifactId;

        while (true) {
          await runTurn(nextPrompt);
          const collected = await collectCodexOutputs(outputsDir, context.outputs);
          if (collected.missing.length > 0) {
            if (++repairAttempts > maxRepairTurns) throw new Error('CODEX_REQUIRED_WORK_MISSING');
            nextPrompt = `以下声明产物尚未写入 outputs/：${collected.missing.join(', ')}。请补齐全部声明输出（有效非空 UTF-8，且不得写入未声明文件或符号链接）后结束本轮。`;
            continue;
          }
          artifacts = collected.artifacts;

          if (questionId && artifacts[questionId] !== undefined) {
            try {
              validateClarifyQuestions(JSON.parse(artifacts[questionId]!) as unknown);
            } catch {
              if (++repairAttempts > maxRepairTurns) throw new Error('CODEX_DRAFT_VALIDATION_LIMIT');
              nextPrompt = `声明产物 ${questionId} 未通过澄清题 JSON 校验，请按契约修正 outputs/${pack.manifest.artifacts.find((a) => a.id === questionId)!.path}。`;
              continue;
            }
          }

          const declaredIssue = node.outputs.flatMap((id) => (node.validators ?? [])
            .filter((name): name is DraftContentValidator => name === 'contains_zod_or_json_schema'
              || name === 'contains_mermaid_block')
            .map((name) => ({ validator: name, artifactId: id,
              code: contentValidationFailure(name, id, artifacts[id]!) })))
            .find((item) => item.code);
          const deliveryIssue = node.outputs.filter((id) => {
            const output = pack.manifest.artifacts.find((artifact) => artifact.id === id);
            return output?.syncFeishuDoc && output.path.endsWith('.md');
          }).map((id) => ({ validator: 'doc_delivery_claim', artifactId: id,
            code: docDeliveryClaimFailure(id, artifacts[id]!) })).find((item) => item.code);
          const contentIssue = declaredIssue ?? deliveryIssue;
          if (contentIssue) {
            this.db.emitEvent(project.id, 'agent_draft_rejected', {
              nodeId: node.id, roleId: role.id, validator: contentIssue.validator,
              artifactId: contentIssue.artifactId, code: contentIssue.code,
            });
            if (++repairAttempts > maxRepairTurns) throw new Error(`CODEX_DRAFT_VALIDATION_LIMIT: ${contentIssue.code}`);
            nextPrompt = `outputs 中产物 ${contentIssue.artifactId} 未通过 ${contentIssue.validator}（${contentIssue.code}），请修正后结束本轮。`;
            continue;
          }

          if (needsTest) {
            let tested;
            try {
              tested = await this.options.sandbox!.runTests(outputsDir, testConfig!.testCommand, runSignal);
            } catch (error) {
              if (runSignal.aborted) throw error;
              throw new Error('CODEX_TEST_SANDBOX_UNAVAILABLE');
            }
            if (tested.timedOut) {
              const failureExcerpt = redactSandboxFailureExcerpt(tested.output, secrets);
              this.db.emitEvent(project.id, 'agent_tool_call', {
                nodeId: node.id, roleId: role.id, tool: 'codex_sandbox_test',
                status: 'failed', exitCode: tested.exitCode, timedOut: true, failureExcerpt,
              });
              const diag = safePiTimeoutDiagnostic(tested);
              if (!diag) throw new Error('CODEX_TEST_TIMEOUT_UNDIAGNOSED');
              if (++repairAttempts > maxRepairTurns) throw new Error('CODEX_TEST_TIMEOUT');
              nextPrompt = `独立无网沙箱测试超时（未通过）：${diag}。请定位并修复 outputs/ 中的源码或测试后重试。`;
              continue;
            }
            if (!Number.isSafeInteger(tested.exitCode) || tested.exitCode < 0 || tested.exitCode > 124) {
              throw new Error('CODEX_TEST_SANDBOX_UNAVAILABLE');
            }
            let passed = tested.exitCode === 0;
            let failureReason = safeDiagnostic(tested.output, secrets);
            if (passed && testConfig?.minTests) {
              const total = Number(tested.output.match(/(?:^|\n)ℹ tests (\d+)/)?.[1]);
              const okCount = Number(tested.output.match(/(?:^|\n)ℹ pass (\d+)/)?.[1]);
              const failCount = Number(tested.output.match(/(?:^|\n)ℹ fail (\d+)/)?.[1]);
              if (!Number.isSafeInteger(total) || total < testConfig.minTests || okCount !== total || failCount !== 0) {
                passed = false;
                failureReason = `SANDBOX_COVERAGE_INSUFFICIENT (need >= ${testConfig.minTests} passing tests)`;
              }
            }
            if (!passed) {
              const failureExcerpt = redactSandboxFailureExcerpt(tested.output, secrets);
              this.db.emitEvent(project.id, 'agent_tool_call', {
                nodeId: node.id, roleId: role.id, tool: 'codex_sandbox_test',
                status: 'failed', exitCode: tested.exitCode, timedOut: false, failureExcerpt,
              });
              if (++repairAttempts > maxRepairTurns) {
                throw new Error(`CODEX_SANDBOX_TEST_FAILED: ${failureReason}`);
              }
              nextPrompt = `独立无网 Docker 沙箱复跑测试未通过（exitCode=${tested.exitCode}）：\n${failureReason}\n请仅修改 outputs/ 中声明产物以修复上述问题。`;
              continue;
            }
          }

          try {
            assertExternalReturnChanges(context, artifacts);
          } catch (error) {
            if (error instanceof Error && error.message === 'EXTERNAL_RETURN_OUTPUT_UNCHANGED') {
              throw new Error('CODEX_RETURN_OUTPUT_UNCHANGED');
            }
            throw error;
          }
          break;
        }
      } finally {
        runSignal.removeEventListener('abort', onAbort);
        if (runSignal.aborted && threadId && activeTurnId) {
          await client.interruptTurn(threadId, activeTurnId);
        }
        await client.close();
      }

      await meter.close();
      if (signal.aborted) throw fail('CODEX_ABORTED');
      if (duration.aborted) throw fail('CODEX_TIME_LIMIT');
      if (fatal) throw fail(fatal);

      const proof = await meter.settledProof();
      if (!proof) throw fail('CODEX_COST_UNKNOWN');
      const totals = meter.totals();
      if (totals.costUsd > cap + 1e-12 || project.spent_usd + totals.costUsd >= project.budget_limit_usd) {
        throw fail('BUDGET_CIRCUIT_OPEN', proof);
      }

      for (const id of node.outputs) {
        const content = artifacts[id]!;
        this.db.emitEvent(project.id, 'agent_tool_call', {
          nodeId: node.id, roleId: role.id, tool: 'codex_output_collect',
          artifactId: id, sha256: digest(content),
          bytes: Buffer.byteLength(content, 'utf8'), status: 'succeeded',
        });
      }
      this.db.emitEvent(project.id, 'agent_execution', {
        nodeId: node.id, roleId: role.id, runtime: 'codex', model: resolvedModelId,
        inputTokens: totals.inputTokens, outputTokens: totals.outputTokens,
        cacheReadTokens: totals.cacheReadTokens, costUsd: totals.costUsd,
        rounds, usageSource: meter.lastCostSource() ?? 'vendor_receipt',
      });
      return {
        artifacts,
        costUsd: totals.costUsd,
        modelUsed: resolvedModelId,
        inputTokens: totals.inputTokens,
        outputTokens: totals.outputTokens,
        cacheReadTokens: totals.cacheReadTokens,
        usageProof: proof,
      };
    } catch (error) {
      if (threadId && activeTurnId && client) {
        await client.interruptTurn(threadId, activeTurnId);
      }
      await client?.close().catch(() => {});
      await meter?.cancelLease().catch(() => {});
      await meter?.close().catch(() => {});
      if (meter && input.runtimeAttempt && this.options.gateway) {
        reconciledUsage = await this.recoverKnownUsage(input, input.runtimeAttempt.attemptId).catch(() => undefined);
      }
      const proof = await meter?.settledProof().catch(() => undefined);
      if (signal.aborted) throw fail('CODEX_ABORTED', proof);
      if (duration.aborted) throw fail('CODEX_TIME_LIMIT', proof);
      if (fatal) throw fail(fatal, proof);
      if (meter) {
        const snap = meter.snapshot();
        if (snap.lastRejection === 'BUDGET_CIRCUIT_OPEN'
          || (snap.costUsd > budgetUsd && snap.unknown === 0)) {
          throw fail('BUDGET_CIRCUIT_OPEN', proof);
        }
        if (snap.lastRejection === 'CODEX_ROUND_LIMIT') {
          throw fail('CODEX_ROUND_LIMIT', proof);
        }
      }
      if (error instanceof RuntimeExecutionError) throw fail(error.message, proof);
      const code = error instanceof Error ? error.message.match(/^([A-Z][A-Z0-9_]+)/)?.[1] : undefined;
      throw fail(code ?? 'CODEX_RUNTIME_FAILED', proof);
    } finally {
      await client?.close().catch(() => {});
      await meter?.close().catch(() => {});
      if (stageDir) {
        await makeTreeWritableForCleanup(stageDir).catch(() => {});
        await rm(stageDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
}
