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
import { inspectBudgetRestartDraft } from './budget-restart-draft.js';
import { acceptanceDraftIssue, acceptanceRepairHint, assertExternalReturnChanges,
  buildExternalRoleContext, readGatewayBaseline, type ExternalRoleWikiContextProvider } from './external-role-context.js';
import { createExternalRoleWiki } from './external-role-wiki.js';
import { safePiTimeoutDiagnostic } from './pi-agent-executor.js';
import type { PiGatewayConfig } from './pi-gateway-client.js';
import { listSkillReferences, loadRoleProfile, readSkillReferenceBytes } from './role-profile.js';
import { RoleToolWorkspace } from './role-tool-workspace.js';
import { RuntimeExecutionError, type RuntimeUsageProof } from './runtime-error.js';

type ExecuteInput = Parameters<RoleExecutor['execute']>[0];

const maxOutputFileBytes = 60_000;
const maxDiagnosticChars = 4_000;
const defaultMaxRepairTurns = 4;
const reservedWorkDirs = new Set(['inputs', 'skills', 'wiki', 'context', 'scratch']);

export function resolveCodexMaxRepairTurns(
  option?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (option !== undefined) {
    if (!Number.isSafeInteger(option) || option < 0 || option > 20) {
      throw new Error('CODEX_MAX_REPAIR_TURNS_INVALID');
    }
    return option;
  }
  const raw = env.CREWOS_CODEX_MAX_REPAIR_TURNS?.trim();
  if (!raw) return defaultMaxRepairTurns;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 20) {
    throw new Error('CODEX_MAX_REPAIR_TURNS_INVALID');
  }
  return parsed;
}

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

async function collectCodexOutputs(workDir: string, declaredOutputs: readonly ArtifactDefinition[]): Promise<{
  artifacts: Record<string, string>;
  missing: string[];
}> {
  const byRel = new Map<string, ArtifactDefinition>();
  for (const artifact of declaredOutputs) {
    const normalized = artifact.path.replaceAll('\\', '/');
    const parts = normalized.split('/');
    if (!normalized || path.isAbsolute(normalized)
      || parts.some((part) => !part || part === '.' || part === '..')
      || reservedWorkDirs.has(parts[0]!)) {
      throw new Error('CODEX_OUTPUT_UNSAFE');
    }
    byRel.set(normalized, artifact);
  }
  const rootStat = await lstat(workDir);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('CODEX_OUTPUT_UNSAFE');
  const artifacts: Record<string, string> = {};
  const visit = async (dir: string, relPrefix = ''): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      const stat = await lstat(full);
      if (entry.isSymbolicLink() || stat.isSymbolicLink()) throw new Error('CODEX_OUTPUT_UNSAFE');
      if (!relPrefix && reservedWorkDirs.has(entry.name)) {
        if (!stat.isDirectory()) throw new Error('CODEX_OUTPUT_UNSAFE');
        continue;
      }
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
      const safeFull = await assertSafePath(workDir, rel);
      artifacts[declared.id] = await readSafeOutputFile(safeFull);
    }
  };
  await visit(workDir);
  const missing = declaredOutputs.map((item) => item.id).filter((id) => typeof artifacts[id] !== 'string');
  return { artifacts, missing };
}

/** Best-effort snapshot of valid declared outputs into RoleToolWorkspace (.agent-tools/<nodeId>) for draft inheritance & budget restarts. */
async function persistCodexDraftSnapshot(
  workDir: string,
  declaredOutputs: readonly ArtifactDefinition[],
  toolWorkspace: RoleToolWorkspace,
): Promise<void> {
  await toolWorkspace.prepare();
  for (const artifact of declaredOutputs) {
    const normalized = artifact.path.replaceAll('\\', '/');
    const parts = normalized.split('/');
    if (!normalized || path.isAbsolute(normalized)
      || parts.some((part) => !part || part === '.' || part === '..')
      || reservedWorkDirs.has(parts[0]!)) continue;
    try {
      const safeFull = await assertSafePath(workDir, normalized);
      const content = await readSafeOutputFile(safeFull);
      await toolWorkspace.writeOutput(artifact.id, content);
    } catch {
      // Ignore missing, invalid, or unsafe files during best-effort draft capture.
    }
  }
}

export async function populateSandboxStage(
  sandboxStageDir: string,
  declaredOutputs: readonly ArtifactDefinition[],
  artifacts: Readonly<Record<string, string>>,
): Promise<void> {
  await rm(sandboxStageDir, { recursive: true, force: true });
  // DockerNodeSandbox runs `--user=65534:65534` against this readonly bind mount,
  // while the parent `stageDir` remains `0o700` on the host. Explicitly set
  // world-readable modes on staged dirs/files so rootless Linux Docker never
  // hits EACCES even under restrictive process umasks.
  await mkdir(sandboxStageDir, { recursive: true, mode: 0o755 });
  await chmod(sandboxStageDir, 0o755);
  for (const artifact of declaredOutputs) {
    const content = artifacts[artifact.id];
    if (typeof content !== 'string') continue;
    const target = await assertSafePath(sandboxStageDir, artifact.path);
    const relDir = path.dirname(artifact.path.replaceAll('\\', '/'));
    if (relDir && relDir !== '.') {
      let current = sandboxStageDir;
      for (const segment of relDir.split('/')) {
        if (!segment || segment === '.') continue;
        current = path.join(current, segment);
        await mkdir(current, { recursive: true, mode: 0o755 });
        await chmod(current, 0o755);
      }
    }
    await writeFile(target, content, { encoding: 'utf8', mode: 0o644 });
    await chmod(target, 0o644);
  }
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
    '-c', 'tool_output_token_limit=2048',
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
  /** Maximum follow-up repair turns for missing/invalid outputs or failed tests (default 4, or CREWOS_CODEX_MAX_REPAIR_TURNS). */
  maxRepairTurns?: number;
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
  readonly budgetRestartMode = 'new-attempt-with-draft' as const;
  private readonly defaultProviderId: string;
  private readonly defaultModelId: string;
  private readonly maxRepairTurns: number;

  constructor(readonly db: CrewDb, readonly options: CodexAppServerExecutorOptions = {}) {
    this.defaultProviderId = options.providerId ?? options.gateway?.providerId ?? 'opencode-go';
    this.defaultModelId = options.modelId ?? 'gpt-6-luna';
    this.maxRepairTurns = resolveCodexMaxRepairTurns(options.maxRepairTurns);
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

    const handoff = needsTest ? [
      '研发交接：编辑环境只用于读写文件和静态检查。不要在编辑环境启动服务、监听端口或运行测试命令。',
      '实际测试由执行器在独立无网 Docker 中运行并提供 CREWOS_TEST_TMP。两处仅相对路径一致。不得为绕过环境限制改成模拟测试或放宽断言。',
      '调度器已提供声明输入和技能。只查需要的片段，避免反复打印全文。分文件写入，成功后不要回显源码或补丁；只用简短命令核对路径与大小。写齐声明源码和真实测试后立即结束当前回合，等待执行器验证。',
      '若执行器返回正式失败回执，按回执修复后再次结束回合。取得回执前不得声称测试通过。',
    ].join('') : '';
    const context = await buildExternalRoleContext(this.db, input, {
      wikiContext: this.options.wikiContext ?? createExternalRoleWiki(this.db),
      runtimeInstructions: '当前为 CrewOS Codex 编辑工作区（文件相对路径与独立测试沙箱 /work 对齐）：只读目录为 inputs/、skills/、wiki/、context/（含共享事实板 context/board.json），请直接将声明产物写入工作区根目录下的对应相对路径（如 app/server.mjs、tests/server.test.mjs），临时文件写入 scratch/。不得越出当前工作区、创建符号链接、写入未声明输出或联网。',
      outputPathForArtifact: (artifact) => artifact.path,
      maxOutputTokens: 8192,
    });
    const toolWorkspace = new RoleToolWorkspace(workspace, pack, node);
    await toolWorkspace.prepare();
    const repoRoot = path.resolve(workspace.scratchDir, '../../../../..');
    const restartRow = this.db.raw.prepare(`SELECT payload_json FROM project_events WHERE project_id=?
      AND kind='budget_attempt_restarted' AND json_extract(payload_json,'$.nodeId')=?
      AND seq > coalesce((SELECT max(seq) FROM project_events WHERE project_id=?
        AND kind IN ('step_completed','project_retry_requested')
        AND json_extract(payload_json,'$.nodeId')=?),0) ORDER BY seq DESC LIMIT 1`)
      .get(project.id, node.id, project.id, node.id) as { payload_json: string } | undefined;
    const restart = restartRow ? JSON.parse(restartRow.payload_json) as {
      draftSha256: string; draftBytes: number; priorAttemptCostUsd: number;
    } : undefined;
    const pausedDraft = restart ? inspectBudgetRestartDraft(repoRoot, project.id, node, pack) : undefined;
    if (restart && (!pausedDraft || pausedDraft.sha256 !== restart.draftSha256 || pausedDraft.bytes !== restart.draftBytes)) {
      throw new Error('BUDGET_RESTART_DRAFT_CHANGED');
    }
    let priorBuilderDraft: ReturnType<typeof inspectBudgetRestartDraft> | undefined;
    if (!restart) {
      try {
        const candidate = inspectBudgetRestartDraft(repoRoot, project.id, node, pack);
        if (candidate.files.length > 0) priorBuilderDraft = candidate;
      } catch {
        // Ignore stale or unreadable scratch drafts when not in an audited budget restart.
      }
    }
    const hydratedFiles = new Map<string, { artifactId: string; path: string; content: string; bytes: number; source: 'budget_restart' | 'prior_draft' | 'published_baseline' }>();
    const seedFromDraft = (
      draft: ReturnType<typeof inspectBudgetRestartDraft>,
      source: 'budget_restart' | 'prior_draft',
    ) => {
      for (const file of draft.files) {
        const decl = context.outputs.find((item) => item.id === file.artifactId);
        if (!decl) continue;
        hydratedFiles.set(file.artifactId, {
          artifactId: file.artifactId,
          path: decl.path,
          content: file.content,
          bytes: file.bytes,
          source,
        });
      }
    };
    if (pausedDraft?.files.length) seedFromDraft(pausedDraft, 'budget_restart');
    else if (priorBuilderDraft?.files.length) seedFromDraft(priorBuilderDraft, 'prior_draft');

    if (context.priorAudit || context.returnFeedback) {
      for (const output of context.outputs) {
        if (hydratedFiles.has(output.id)) continue;
        const baselineBytes = await readGatewayBaseline(workspace.artifactsDir, output.path).catch(() => undefined);
        if (!baselineBytes || !baselineBytes.length) continue;
        try {
          const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(baselineBytes);
          if (text.trim()) {
            hydratedFiles.set(output.id, {
              artifactId: output.id,
              path: output.path,
              content: text,
              bytes: baselineBytes.length,
              source: 'published_baseline',
            });
          }
        } catch { /* ignore non-UTF-8 baseline */ }
      }
    }

    const executionNonce = randomUUID();

    let stageDir: string | undefined;
    let workDirPath: string | undefined;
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
      workDirPath = workDir;
      const sandboxStageDir = path.join(stageDir, 'sandbox-work');
      const inputsDir = path.join(workDir, 'inputs');
      const skillsDir = path.join(workDir, 'skills');
      const wikiDir = path.join(workDir, 'wiki');
      const contextDir = path.join(workDir, 'context');
      const scratchDir = path.join(workDir, 'scratch');
      await Promise.all([homeDir, tmpDir, inputsDir, skillsDir, wikiDir, contextDir, scratchDir]
        .map((dir) => mkdir(dir, { recursive: true, mode: 0o700 })));
      // Keep `stageDir` 0o700 on host, while making the bind-mounted sandbox stage
      // readable by DockerNodeSandbox's unprivileged `--user=65534:65534` user.
      await mkdir(sandboxStageDir, { recursive: true, mode: 0o755 });
      await chmod(sandboxStageDir, 0o755);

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
        for (const name of await listSkillReferences(pack, role.id, skillId)) {
          const target = await assertSafePath(skillsDir, path.join(skillId, 'references', name));
          await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
          await writeFile(target, await readSkillReferenceBytes(pack, role.id, skillId, name));
        }
      }
      if (hashPackSync(pack.dir) !== project.pack_hash) throw new Error('CODEX_PACK_PIN_MISMATCH');
      for (const page of profile.wiki) {
        const wikiRel = page.path.replace(/^wiki\//, '');
        const dest = await assertSafePath(wikiDir, wikiRel);
        await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
        await writeFile(dest, page.content, 'utf8');
      }
      await writeFile(
        await assertSafePath(contextDir, 'board.json'),
        `${JSON.stringify(context.scopedFactBoard, null, 2)}\n`,
        'utf8',
      );
      await Promise.all([
        makeTreeReadOnly(inputsDir),
        makeTreeReadOnly(skillsDir),
        makeTreeReadOnly(wikiDir),
        makeTreeReadOnly(contextDir),
      ]);

      for (const output of context.outputs) {
        const normalized = output.path.replaceAll('\\', '/');
        if (reservedWorkDirs.has(normalized.split('/')[0]!)) {
          throw new Error('CODEX_OUTPUT_UNSAFE');
        }
        const dest = await assertSafePath(workDir, normalized);
        await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
        const hydrated = hydratedFiles.get(output.id);
        if (hydrated) {
          await writeFile(dest, hydrated.content, 'utf8');
        }
      }

      if (needsTest) {
        try {
          await this.options.sandbox!.preflight?.(sandboxStageDir, runSignal);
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
          baseInstructions: `You are an isolated CrewOS role (${role.id}) running inside Codex App Server. Read-only context is under inputs/, skills/, wiki/, context/ (including context/board.json). Write only declared outputs directly at their workspace-relative paths (matching the /work sandbox root, e.g. app/server.mjs, tests/server.test.mjs). Put temporary files in scratch/. Do not access files outside the workspace or the network.`
            + (needsTest ? ' End the turn after writing the requested code and tests. CrewOS runs them in isolated Docker, not in this editor.' : ''),
        });
        const threadObj = isRecord(startedThread.thread) ? startedThread.thread : undefined;
        if (typeof threadObj?.id !== 'string' || !threadObj.id) {
          throw new Error('CODEX_PROTOCOL_ERROR: missing thread.id');
        }
        threadId = threadObj.id;

        const runTurn = async (promptText: string): Promise<'completed' | 'truncated'> => {
          if (runSignal.aborted) throw new Error(signal.aborted ? 'CODEX_ABORTED' : 'CODEX_TIME_LIMIT');
          if (++rounds > maxRounds) throw new Error('CODEX_ROUND_LIMIT');
          const beforeTurn = meter!.snapshot();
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
          if (completed.status === 'interrupted') throw new Error('CODEX_ABORTED');
          // A previous turn or an earlier response in this turn cannot justify a continuation.
          const last = meter!.receipts.at(-1);
          if ((completed.status === 'failed' || completed.status === 'completed')
            && !snap.lastRejection && snap.attempted > beforeTurn.attempted && snap.attempted === snap.completed
            && last?.ordinal === snap.attempted && last.status === 'completed' && last.usageComplete
            && last.ledgerRequestId && last.ledgerRawSha256 && !last.errorCode
            && last.incompleteReason === 'max_output_tokens') return 'truncated';
          if (completed.status !== 'completed') {
            if (snap.lastRejection === 'CODEX_RELAY_BODY_TOO_LARGE' && snap.lastOversizedRequest !== undefined
              && snap.lastOversizedRequest !== beforeTurn.lastOversizedRequest) {
              throw new Error('CODEX_RELAY_BODY_TOO_LARGE');
            }
            throw new Error('CODEX_TURN_FAILED');
          }
          return 'completed';
        };

        const hydrationNotice = hydratedFiles.size > 0
          ? [
            restart
              ? `负责人已提高预算并重启本节点（上一轮已计费 $${restart.priorAttemptCostUsd.toFixed(4)}）。`
              : '已将本节点上一轮草稿/已发布产物挂载回当前工作区：',
            `已挂载的既有声明文件：${[...hydratedFiles.values()].map((f) => `${f.path}（${f.bytes} 字节）`).join('；')}。请先检查现有文件内容，在其基础上定点修复缺陷并保留未受影响的既有行为，不要无故推倒重写。`,
            needsTest && !restart && !context.priorAudit && !context.returnFeedback
              && context.outputs.every(({ id }) => hydratedFiles.get(id)?.source === 'prior_draft')
              ? '本轮已挂载全部草稿。核对已有实现与测试，若满足契约可保留原文件直接交给执行器验证。' : '',
            needsTest ? '' : '完成后重新运行验证。',
          ].join('')
          : '';
        let nextPrompt = hydrationNotice ? `${context.prompt}\n\n${hydrationNotice}` : context.prompt;
        let repairAttempts = 0;
        const questionId = node.validatorConfig?.max_three_clarify_questions?.artifactId;
        const acceptanceOutput = context.outputs.find((artifact) => artifact.path === 'specs/acceptance.json');

        while (true) {
          const outcome = await runTurn(handoff ? nextPrompt + '\n\n' + handoff : nextPrompt);
          await persistCodexDraftSnapshot(workDir, context.outputs, toolWorkspace);
          if (outcome === 'truncated') {
            this.db.emitEvent(project.id, 'agent_output_truncated', {
              nodeId: node.id, roleId: role.id, runtime: 'codex', round: rounds,
            });
            if (++repairAttempts > this.maxRepairTurns) throw new Error('CODEX_OUTPUT_TRUNCATED_LIMIT');
            nextPrompt = '上一轮输出已达到单次上限。检查工作区中的文件，保留已完成部分，分文件、分块补齐声明产物后再结束。';
            continue;
          }
          const collected = await collectCodexOutputs(workDir, context.outputs);
          if (collected.missing.length > 0) {
            if (++repairAttempts > this.maxRepairTurns) throw new Error('CODEX_REQUIRED_WORK_MISSING');
            nextPrompt = `以下声明产物尚未写入工作区对应相对路径：${collected.missing.map((id) => `${id} (${pack.manifest.artifacts.find((a) => a.id === id)!.path})`).join(', ')}。请补齐全部声明输出（有效非空 UTF-8，且不得写入未声明文件或符号链接）后结束本轮。`;
            continue;
          }
          artifacts = collected.artifacts;

          if (questionId && artifacts[questionId] !== undefined) {
            try {
              validateClarifyQuestions(JSON.parse(artifacts[questionId]!) as unknown);
            } catch {
              if (++repairAttempts > this.maxRepairTurns) throw new Error('CODEX_DRAFT_VALIDATION_LIMIT');
              nextPrompt = `声明产物 ${questionId} 未通过澄清题 JSON 校验，请按契约修正 ${pack.manifest.artifacts.find((a) => a.id === questionId)!.path}。`;
              continue;
            }
          }

          const declaredIssue = (node.validators ?? [])
            .filter((name): name is DraftContentValidator => name === 'contains_zod_or_json_schema'
              || name === 'contains_mermaid_block')
            .flatMap((name) => {
              const targetId = node.validatorConfig?.[name]?.artifactId;
              const targetIds = targetId ? [targetId] : node.outputs!;
              return targetIds.map((id) => ({
                validator: name,
                artifactId: id,
                code: contentValidationFailure(name, id, artifacts[id]!),
              }));
            })
            .find((item) => item.code);
          const acceptanceIssue = acceptanceOutput
            ? acceptanceDraftIssue(acceptanceOutput.id, artifacts[acceptanceOutput.id]!, input.acceptancePolicy)
            : undefined;
          const deliveryIssue = node.outputs.filter((id) => {
            const output = pack.manifest.artifacts.find((artifact) => artifact.id === id);
            return output?.syncFeishuDoc && output.path.endsWith('.md');
          }).map((id) => ({ validator: 'doc_delivery_claim', artifactId: id,
            code: docDeliveryClaimFailure(id, artifacts[id]!) })).find((item) => item.code);
          const contentIssue = declaredIssue ?? acceptanceIssue ?? deliveryIssue;
          if (contentIssue) {
            this.db.emitEvent(project.id, 'agent_draft_rejected', {
              nodeId: node.id, roleId: role.id, validator: contentIssue.validator,
              artifactId: contentIssue.artifactId, code: contentIssue.code,
            });
            if (++repairAttempts > this.maxRepairTurns) throw new Error(`CODEX_DRAFT_VALIDATION_LIMIT: ${contentIssue.code}`);
            const hint = contentIssue.validator === 'acceptance_spec_json'
              ? acceptanceRepairHint(input.acceptancePolicy) : '请修正后结束本轮';
            nextPrompt = `声明产物 ${contentIssue.artifactId} 未通过 ${contentIssue.validator}（${contentIssue.code}）。${hint}。`;
            continue;
          }

          if (needsTest) {
            await populateSandboxStage(sandboxStageDir, context.outputs, artifacts);
            let tested;
            try {
              tested = await this.options.sandbox!.runTests(sandboxStageDir, testConfig!.testCommand, runSignal);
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
              if (++repairAttempts > this.maxRepairTurns) throw new Error('CODEX_TEST_TIMEOUT');
              nextPrompt = `独立无网沙箱测试超时（未通过）：${diag}。请定位并修复声明路径下的源码或测试后重试。`;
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
              if (++repairAttempts > this.maxRepairTurns) {
                throw new Error(`CODEX_SANDBOX_TEST_FAILED: ${failureReason}`);
              }
              nextPrompt = `独立无网 Docker 沙箱复跑测试未通过（exitCode=${tested.exitCode}）：\n${failureReason}\n请仅修改声明路径下的产物以修复上述问题。`;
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
      if (workDirPath) {
        await persistCodexDraftSnapshot(workDirPath, context.outputs, toolWorkspace).catch(() => {});
      }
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
