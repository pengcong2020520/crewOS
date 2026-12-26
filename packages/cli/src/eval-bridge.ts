import { isOpenCodeGoEndpoint } from '../../../apps/server/src/gateway/opencode-session.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  configuredRatesFromEnv,
  isAllowedModelBaseUrl,
  isLocalLoopbackOrHostUrl,
  isValidModelName,
  resolveOpenAiEndpoint,
  type ConfiguredModelRates,
} from '../../protocol/src/model-manifest.js';
import { loadCrewPack, type CrewPack, type WorkflowNode } from '../../protocol/src/crew.js';
import { LocalHarnessExecutor } from '../../../apps/server/src/harness-executor.js';
import type { ProjectRow } from '../../../apps/server/src/store/db.js';
import type { RoleWorkspace } from '../../core-guard/src/access.js';
import type { EvalTraceAgentBundle } from './eval-bundle-export.js';

const MAX_STDIN_BYTES = 1024 * 1024;
const MAX_OUTPUT_TEXT_BYTES = 256 * 1024;
const DEFAULT_LIVE_TIMEOUT_MS = 120_000;
const DEFAULT_LIVE_MAX_OUTPUT_TOKENS = 4096;

export type EvalBridgeMode = 'harness' | 'live';

export interface EvalBridgeAttachment {
  path: string;
  content: string;
  sha256?: string;
}

export interface EvalBridgeSkill {
  id: string;
  text: string;
  sha256?: string;
  required?: boolean;
}

export interface EvalBridgeStepConfig {
  id?: string;
  label?: string;
  confirm?: boolean;
  writes?: string[];
  checks?: string[];
}

export interface EvalBridgeRequest {
  prompt: string;
  step: string;
  stepConfig?: EvalBridgeStepConfig;
  revision?: string;
  attachments?: EvalBridgeAttachment[];
  agent?: {
    id?: string;
    version?: string;
    variant?: string;
    hash?: string;
    instructions?: string;
    skills?: EvalBridgeSkill[];
    workflow?: {
      id?: string;
      steps?: EvalBridgeStepConfig[];
    };
  };
  ownerId?: string;
  threadId?: string;
  taskId?: string;
}

export interface EvalBridgeToolEvent {
  name: 'skill_read' | 'write_file';
  status: 'completed';
  skillName?: string;
  path?: string;
  bytes?: number;
  sha256: string;
}

export interface EvalBridgeUsage {
  inputTokens: number;
  outputTokens: number;
  estimatedCost: number;
  currency: 'USD';
  source: 'external-agent';
}

export interface EvalBridgeTelemetry {
  ttftMs: number;
  elapsedMs: number;
  model: string;
}

export interface EvalBridgeResponse {
  text: string;
  tools: EvalBridgeToolEvent[];
  usage: EvalBridgeUsage;
  telemetry: EvalBridgeTelemetry;
}

export interface EvalBridgeOptions {
  packDir?: string;
  mode?: EvalBridgeMode;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

interface LoadedPackContext {
  kind: 'crewpack' | 'eval-bundle';
  pack?: CrewPack;
  bundle?: EvalTraceAgentBundle;
  instructions: string;
  skills: EvalBridgeSkill[];
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function estimateTokens(text: string): number {
  const bytes = Buffer.byteLength(text, 'utf8');
  return Math.max(1, Math.ceil(bytes / 4));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeStepFileStem(step: string): string {
  const cleaned = step.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'step';
}

function truncateToMaxBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let end = Math.min(text.length, maxBytes);
  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > maxBytes) {
    end -= Math.max(1, Math.floor((Buffer.byteLength(text.slice(0, end), 'utf8') - maxBytes) / 2));
  }
  return text.slice(0, end).trimEnd();
}

function redactSecret(text: string, secret: string): string {
  if (!secret || secret === 'local' || secret.length < 6) return text;
  return text.split(secret).join('[REDACTED_API_KEY]');
}

async function readRegularFileUtf8(filePath: string): Promise<string> {
  const stat = await lstat(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('EVAL_BRIDGE_PACK_FILE_UNSAFE');
  }
  return readFile(filePath, 'utf8');
}

async function loadOptionalPackContext(packDir: string | undefined): Promise<LoadedPackContext | null> {
  if (!packDir) return null;
  const resolved = path.resolve(packDir);
  if (existsSync(path.join(resolved, 'agent.json'))) {
    const bundle = JSON.parse(await readRegularFileUtf8(path.join(resolved, 'agent.json'))) as EvalTraceAgentBundle;
    const instructions = await readRegularFileUtf8(path.join(resolved, bundle.role || 'role.md'));
    const skills: EvalBridgeSkill[] = [];
    for (const ref of bundle.skills ?? []) {
      const text = await readRegularFileUtf8(path.join(resolved, ref.path));
      skills.push({ id: ref.id, text, sha256: sha256Hex(text), required: ref.required ?? true });
    }
    return { kind: 'eval-bundle', bundle, instructions, skills };
  }
  if (existsSync(path.join(resolved, 'crew.yaml'))) {
    const pack = await loadCrewPack(resolved);
    const skillList: EvalBridgeSkill[] = [];
    const roleSections: string[] = [];
    const seenSkills = new Set<string>();
    for (const role of pack.manifest.roles) {
      const roleDir = path.join(pack.dir, 'roles', role.id);
      const identity = existsSync(path.join(roleDir, 'IDENTITY.md'))
        ? await readRegularFileUtf8(path.join(roleDir, 'IDENTITY.md'))
        : '';
      const soul = existsSync(path.join(roleDir, 'SOUL.md'))
        ? await readRegularFileUtf8(path.join(roleDir, 'SOUL.md'))
        : '';
      const agents = existsSync(path.join(roleDir, 'AGENTS.md'))
        ? await readRegularFileUtf8(path.join(roleDir, 'AGENTS.md'))
        : existsSync(path.join(roleDir, 'INSTRUCTIONS.md'))
          ? await readRegularFileUtf8(path.join(roleDir, 'INSTRUCTIONS.md'))
          : '';
      roleSections.push(`## Role: ${role.id}\n\n${identity.trim()}\n\n${soul.trim()}\n\n${agents.trim()}`);
      for (const skillId of role.skills ?? []) {
        if (seenSkills.has(skillId)) continue;
        const skillPath = path.join(roleDir, 'skills', skillId, 'SKILL.md');
        if (!existsSync(skillPath)) continue;
        const text = await readRegularFileUtf8(skillPath);
        seenSkills.add(skillId);
        skillList.push({ id: skillId, text, sha256: sha256Hex(text), required: true });
      }
    }
    return {
      kind: 'crewpack',
      pack,
      instructions: roleSections.join('\n\n'),
      skills: skillList,
    };
  }
  throw new Error('EVAL_BRIDGE_PACK_DIR_INVALID');
}

export function validateEvalBridgeRequest(raw: unknown): EvalBridgeRequest {
  if (!isPlainObject(raw)) throw new Error('EVAL_BRIDGE_REQUEST_INVALID');
  if (typeof raw.prompt !== 'string' || !raw.prompt.trim()) {
    throw new Error('EVAL_BRIDGE_PROMPT_REQUIRED');
  }
  if (typeof raw.step !== 'string' || !raw.step.trim()) {
    throw new Error('EVAL_BRIDGE_STEP_REQUIRED');
  }
  if (raw.revision !== undefined && typeof raw.revision !== 'string') {
    throw new Error('EVAL_BRIDGE_REVISION_INVALID');
  }
  if (raw.attachments !== undefined) {
    if (
      !Array.isArray(raw.attachments) ||
      raw.attachments.some(
        (item) => !isPlainObject(item) || typeof item.path !== 'string' || typeof item.content !== 'string',
      )
    ) {
      throw new Error('EVAL_BRIDGE_ATTACHMENTS_INVALID');
    }
  }
  return raw as unknown as EvalBridgeRequest;
}

function resolveSkills(request: EvalBridgeRequest, packCtx: LoadedPackContext | null): EvalBridgeSkill[] {
  const incoming = Array.isArray(request.agent?.skills) ? request.agent!.skills! : [];
  if (incoming.length > 0) {
    return incoming
      .filter((skill) => typeof skill?.id === 'string' && skill.id.trim().length > 0)
      .map((skill) => ({
        id: skill.id,
        text: typeof skill.text === 'string' ? skill.text : '',
        sha256: typeof skill.sha256 === 'string' && skill.sha256 ? skill.sha256 : sha256Hex(String(skill.text ?? '')),
        required: skill.required ?? true,
      }));
  }
  return packCtx?.skills ?? [];
}

function resolveInstructions(request: EvalBridgeRequest, packCtx: LoadedPackContext | null): string {
  if (typeof request.agent?.instructions === 'string' && request.agent.instructions.trim()) {
    return request.agent.instructions.trim();
  }
  return packCtx?.instructions.trim() ?? '';
}

function buildSkillReadTools(skills: EvalBridgeSkill[]): EvalBridgeToolEvent[] {
  return skills.map((skill) => ({
    name: 'skill_read',
    skillName: skill.id,
    status: 'completed',
    sha256: skill.sha256 || sha256Hex(skill.text),
  }));
}

async function writeEphemeralArtifact(
  ephemeralDir: string,
  request: EvalBridgeRequest,
  text: string,
): Promise<EvalBridgeToolEvent> {
  const writes = Array.isArray(request.stepConfig?.writes) && request.stepConfig!.writes!.length > 0
    ? request.stepConfig!.writes!
    : ['outputs'];
  const rootDir = writes.includes('outputs') ? 'outputs' : 'drafts';
  const relPath = `${rootDir}/${sanitizeStepFileStem(request.step)}.md`;
  const fullPath = path.join(ephemeralDir, relPath);
  await mkdir(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, text, 'utf8');
  return {
    name: 'write_file',
    path: relPath,
    status: 'completed',
    bytes: Buffer.byteLength(text, 'utf8'),
    sha256: sha256Hex(text),
  };
}

function makeEphemeralProject(request: EvalBridgeRequest, pack: CrewPack): ProjectRow {
  return {
    id: request.taskId || 'eval-bridge-task',
    title: request.stepConfig?.label || request.step,
    demand_raw: request.prompt,
    feishu_domain: 'feishu',
    feishu_chat_id: request.ownerId || 'eval-owner',
    feishu_root_id: request.threadId || 'eval-thread',
    owner_union_id: request.ownerId || 'eval-owner',
    pack_id: pack.manifest.id,
    pack_version: pack.manifest.version,
    pack_hash: request.agent?.hash || 'eval-bridge',
    current_node_id: 'clarify_scope',
    status: 'running',
    budget_limit_usd: pack.manifest.budget.defaultProjectLimitUsd,
    step_limit_usd: pack.manifest.budget.defaultStepLimitUsd,
    spent_usd: 0,
    budget_warned_80: 0,
    error_message: null,
  };
}

function makeDummyPack(request: EvalBridgeRequest): CrewPack {
  const id = request.agent?.id || 'crewos-eval-pack';
  return {
    dir: os.tmpdir(),
    manifest: {
      schemaVersion: 1,
      id,
      name: id,
      version: request.agent?.version || '0.1.0',
      environmentContract: {},
      budget: { defaultProjectLimitUsd: 1, defaultStepLimitUsd: 0.5, warnThresholdRatio: 0.8 },
      roles: [{ id: 'coordinator', runtime: 'harness', readDirs: ['inputs'], writeDirs: ['brief'] }],
      artifacts: [{ id: 'scope_brief', path: 'brief/scope-brief.md' }],
    },
    workflow: {
      entry: 'clarify_scope',
      coordinator: 'coordinator',
      maxSteps: 10,
      nodes: [{ id: 'clarify_scope', type: 'task', role: 'coordinator', outputs: ['scope_brief'] }],
    },
  };
}

async function runHarnessTurn(
  request: EvalBridgeRequest,
  ephemeralDir: string,
  packCtx: LoadedPackContext | null,
  skills: EvalBridgeSkill[],
  instructions: string,
): Promise<{ text: string; inputTokens: number; outputTokens: number; model: string }> {
  const normalizedStep = request.step.replaceAll('_', '-');
  let baseText: string;

  if (normalizedStep === 'clarify-scope') {
    const executor = new LocalHarnessExecutor();
    const pack = packCtx?.pack ?? makeDummyPack(request);
    const node: WorkflowNode = pack.workflow.nodes.find((item) => item.id === 'clarify_scope') ?? {
      id: 'clarify_scope',
      type: 'task',
      role: pack.workflow.coordinator,
      outputs: ['scope_brief'],
    };
    const workspace: RoleWorkspace = {
      templateDir: path.join(ephemeralDir, 'template'),
      homeDir: path.join(ephemeralDir, 'home'),
      scratchDir: path.join(ephemeralDir, 'scratch'),
      artifactsDir: path.join(ephemeralDir, 'artifacts'),
    };
    const result = await executor.execute({
      project: makeEphemeralProject(request, pack),
      node,
      workspace,
      pack,
      idempotencyKey: `${request.taskId || 'task'}:${request.step}`,
      signal: new AbortController().signal,
    });
    baseText = result.artifacts.scope_brief?.trim() || `# ${request.stepConfig?.label || 'Scope Brief'}\n\n${request.prompt.trim()}`;
  } else {
    const title = request.stepConfig?.label?.trim() || `${request.agent?.id || 'CrewOS'} · ${request.step}`;
    const skillSummary = skills.length ? skills.map((skill) => `- \`${skill.id}\``).join('\n') : '- (none)';
    baseText = [
      `# ${title}`,
      `## Context & Goal\n\n${request.prompt.trim()}`,
      `## Agent & Step Metadata\n\n- Agent: \`${request.agent?.id || packCtx?.pack?.manifest.id || 'crewos-agent'}@${request.agent?.version || packCtx?.pack?.manifest.version || '0.1.0'}\`\n- Step: \`${request.step}\`\n- Execution Mode: CrewOS deterministic offline harness ($0)`,
      `## Applied Skills\n\n${skillSummary}`,
      `## Deliverable Summary\n\nDeterministic offline harness output generated for step \`${request.step}\` without external network or paid LLM calls.`,
    ].join('\n\n');
  }

  const extras: string[] = [];
  if (request.revision?.trim()) {
    extras.push(`## Revision Addressed\n\n${request.revision.trim()}`);
  }
  if (request.attachments && request.attachments.length > 0) {
    const lines = request.attachments.map((att) => {
      const excerpt = att.content.replace(/\s+/g, ' ').trim().slice(0, 240);
      return `- \`${att.path}\`: ${excerpt}`;
    });
    extras.push(`## Referenced Attachments\n\n${lines.join('\n')}`);
  }

  const fullText = truncateToMaxBytes(
    [baseText, ...extras].join('\n\n') + '\n',
    MAX_OUTPUT_TEXT_BYTES,
  );
  const inputSource = [
    instructions,
    ...skills.map((skill) => skill.text),
    request.prompt,
    request.revision ?? '',
    ...(request.attachments ?? []).map((att) => att.content),
  ].join('\n');

  return {
    text: fullText,
    inputTokens: estimateTokens(inputSource),
    outputTokens: estimateTokens(fullText),
    model: 'crewos-local-harness',
  };
}

function resolveLiveCost(
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; listCost?: number; directCost?: number },
  rates?: ConfiguredModelRates,
): number {
  if (typeof usage.listCost === 'number' && Number.isFinite(usage.listCost) && usage.listCost >= 0) {
    return usage.listCost;
  }
  if (typeof usage.directCost === 'number' && Number.isFinite(usage.directCost) && usage.directCost >= 0) {
    return usage.directCost;
  }
  if (rates) {
    const uncached = Math.max(0, usage.inputTokens - usage.cacheReadTokens);
    const cacheRate = rates.cacheReadCostPerMillion ?? rates.inputCostPerMillion;
    const raw =
      (uncached * rates.inputCostPerMillion +
        usage.cacheReadTokens * cacheRate +
        usage.outputTokens * rates.outputCostPerMillion) /
      1_000_000;
    return Math.round(raw * 1e12) / 1e12;
  }
  return 0;
}

function buildLiveMessages(
  request: EvalBridgeRequest,
  instructions: string,
  skills: EvalBridgeSkill[],
): { system: string; user: string } {
  const requiresFormat = !request.stepConfig?.checks || request.stepConfig.checks.includes('format');
  const systemParts: string[] = [
    'You are executing a single declarative evaluation step via CrewOS eval-bridge.',
    `Active step: ${request.step}${request.stepConfig?.label ? ` (${request.stepConfig.label})` : ''}.`,
    requiresFormat
      ? 'Start your Markdown response with a clear top-level H1 heading (`# ...`) and complete every requested section cleanly.'
      : 'Respond directly and completely according to the role instructions and skills.',
    'Never invent URLs not grounded in the input, and never echo API keys or credentials.',
  ];
  if (instructions) {
    systemParts.push(`## Role Instructions\n\n${instructions}`);
  }
  for (const skill of skills) {
    if (skill.text.trim()) {
      systemParts.push(`## Skill: ${skill.id}\n\n${skill.text.trim()}`);
    }
  }

  const userParts: string[] = [request.prompt.trim()];
  if (request.revision?.trim()) {
    userParts.push(`## Revision Instructions\n\n${request.revision.trim()}`);
  }
  if (request.attachments && request.attachments.length > 0) {
    const attText = request.attachments
      .map((att) => `### Attachment: ${att.path}\n\n${att.content}`)
      .join('\n\n');
    userParts.push(`## Read-Only Attachments\n\n${attText}`);
  }

  return {
    system: systemParts.join('\n\n'),
    user: userParts.join('\n\n'),
  };
}

function extractChatContent(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (Array.isArray(raw)) {
    return raw
      .filter((item): item is { type?: string; text?: string } => isPlainObject(item) && item.type === 'text' && typeof item.text === 'string')
      .map((item) => item.text!)
      .join('\n')
      .trim();
  }
  return '';
}

function extractResponsesText(body: Record<string, unknown>): string {
  if (typeof body.output_text === 'string' && body.output_text.trim()) {
    return body.output_text.trim();
  }
  if (!Array.isArray(body.output)) return '';
  const texts: string[] = [];
  for (const item of body.output) {
    if (!isPlainObject(item) || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (isPlainObject(part) && typeof part.text === 'string' && part.text.trim()) {
        texts.push(part.text);
      }
    }
  }
  return texts.join('\n').trim();
}

function safeNonNegativeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

async function runLiveTurn(
  request: EvalBridgeRequest,
  instructions: string,
  skills: EvalBridgeSkill[],
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<{ text: string; inputTokens: number; outputTokens: number; estimatedCost: number; model: string; ttftMs: number }> {
  const baseUrl = env.MODEL_BASE_URL?.trim();
  const modelName = env.MODEL_NAME?.trim();
  if (!isAllowedModelBaseUrl(baseUrl)) {
    throw new Error('EVAL_BRIDGE_MODEL_BASE_URL_INVALID');
  }
  if (!isValidModelName(modelName)) {
    throw new Error('EVAL_BRIDGE_MODEL_NAME_INVALID');
  }
  const rawApiKey = env.MODEL_API_KEY?.trim() ?? '';
  const apiKey = rawApiKey || (isLocalLoopbackOrHostUrl(baseUrl) ? 'local' : '');
  if (!apiKey) {
    throw new Error('EVAL_BRIDGE_MODEL_API_KEY_MISSING');
  }

  const wireApi = env.MODEL_WIRE_API?.trim() || 'chat_completions';
  if (wireApi !== 'chat_completions' && wireApi !== 'responses') {
    throw new Error('EVAL_BRIDGE_WIRE_API_INVALID');
  }
  const rates = configuredRatesFromEnv(env);
  const rawMaxTokens = env.MODEL_MAX_OUTPUT_TOKENS?.trim();
  const maxOutputTokens = rawMaxTokens ? Number(rawMaxTokens) : DEFAULT_LIVE_MAX_OUTPUT_TOKENS;
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 65_536) {
    throw new Error('EVAL_BRIDGE_MAX_OUTPUT_TOKENS_INVALID');
  }

  const { system, user } = buildLiveMessages(request, instructions, skills);
  const timeoutSignal = AbortSignal.timeout(DEFAULT_LIVE_TIMEOUT_MS);
  const effectiveSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  const endpoint = resolveOpenAiEndpoint(
    baseUrl,
    wireApi === 'responses' ? '/v1/responses' : '/v1/chat/completions',
  );
  const payload = wireApi === 'responses'
    ? {
        model: modelName,
        instructions: system,
        input: user,
        max_output_tokens: maxOutputTokens,
        stream: false,
      }
    : {
        model: modelName,
        max_tokens: maxOutputTokens,
        stream: false,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      };

  const startedAt = Date.now();
  const go = isOpenCodeGoEndpoint(endpoint);
  const session = go ? createHash('sha256').update(request.threadId || request.taskId || randomUUID())
    .digest('hex').slice(0, 32) : undefined;
  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST', redirect: 'error',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        ...(session ? { 'x-opencode-session': `crewos-eval-${session}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: effectiveSignal,
    });
  } catch {
    throw new Error('EVAL_BRIDGE_MODEL_HTTP_ERROR');
  }
  const ttftMs = Math.max(0, Date.now() - startedAt);
  if (!response.ok) {
    throw new Error(`EVAL_BRIDGE_MODEL_HTTP_${response.status}`);
  }

  let body: Record<string, unknown>;
  try {
    const parsed = (await response.json()) as unknown;
    if (!isPlainObject(parsed)) throw new Error('not-object');
    body = parsed;
  } catch {
    throw new Error('EVAL_BRIDGE_MODEL_RESPONSE_INVALID');
  }

  let text: string;
  if (wireApi === 'responses') {
    text = extractResponsesText(body);
  } else {
    const choices = Array.isArray(body.choices) ? body.choices : [];
    const first = isPlainObject(choices[0]) ? choices[0] : null;
    const message = first && isPlainObject(first.message) ? first.message : null;
    text = extractChatContent(message?.content);
  }
  text = truncateToMaxBytes(redactSecret(text, rawApiKey), MAX_OUTPUT_TEXT_BYTES);
  if (!text) {
    throw new Error('EVAL_BRIDGE_MODEL_EMPTY_RESPONSE');
  }

  const rawUsage = isPlainObject(body.usage) ? body.usage : {};
  const promptDetails = isPlainObject(rawUsage.prompt_tokens_details)
    ? rawUsage.prompt_tokens_details
    : isPlainObject(rawUsage.input_tokens_details)
      ? rawUsage.input_tokens_details
      : {};
  const opencodeUsage = isPlainObject(rawUsage.opencode) ? rawUsage.opencode : {};

  const inputTokens =
    safeNonNegativeInt(rawUsage.prompt_tokens) ??
    safeNonNegativeInt(rawUsage.input_tokens) ??
    estimateTokens(`${system}\n${user}`);
  const outputTokens =
    safeNonNegativeInt(rawUsage.completion_tokens) ??
    safeNonNegativeInt(rawUsage.output_tokens) ??
    estimateTokens(text);
  const rawCached = safeNonNegativeInt(promptDetails.cached_tokens) ?? 0;
  const cacheReadTokens = rawCached <= inputTokens ? rawCached : 0;

  const estimatedCost = resolveLiveCost(
    {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      listCost: typeof opencodeUsage.list_cost === 'number' ? opencodeUsage.list_cost : undefined,
      directCost: typeof rawUsage.cost === 'number' ? rawUsage.cost : undefined,
    },
    rates,
  );
  const resolvedModel = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : modelName;

  return {
    text,
    inputTokens,
    outputTokens,
    estimatedCost,
    model: resolvedModel,
    ttftMs,
  };
}

/**
 * Executes one eval-trace external-agent step turn inside an isolated ephemeral directory.
 */
export async function executeEvalBridgeTurn(
  rawRequest: unknown,
  options: EvalBridgeOptions = {},
): Promise<EvalBridgeResponse> {
  const mode: EvalBridgeMode = options.mode ?? 'harness';
  if (mode !== 'harness' && mode !== 'live') {
    throw new Error('EVAL_BRIDGE_MODE_INVALID');
  }
  const request = validateEvalBridgeRequest(rawRequest);
  const packCtx = await loadOptionalPackContext(options.packDir);
  const skills = resolveSkills(request, packCtx);
  const instructions = resolveInstructions(request, packCtx);

  const ephemeralDir = await mkdtemp(path.join(os.tmpdir(), 'crewos-eval-bridge-'));
  const startedAt = Date.now();
  try {
    let text: string;
    let inputTokens: number;
    let outputTokens: number;
    let estimatedCost = 0;
    let model: string;
    let ttftMs: number;

    if (mode === 'harness') {
      const turn = await runHarnessTurn(request, ephemeralDir, packCtx, skills, instructions);
      text = turn.text;
      inputTokens = turn.inputTokens;
      outputTokens = turn.outputTokens;
      estimatedCost = 0;
      model = turn.model;
      ttftMs = Math.max(0, Date.now() - startedAt);
    } else {
      const turn = await runLiveTurn(
        request,
        instructions,
        skills,
        options.env ?? process.env,
        options.fetchImpl ?? fetch,
        options.signal,
      );
      text = turn.text;
      inputTokens = turn.inputTokens;
      outputTokens = turn.outputTokens;
      estimatedCost = turn.estimatedCost;
      model = turn.model;
      ttftMs = turn.ttftMs;
    }

    const writeTool = await writeEphemeralArtifact(ephemeralDir, request, text);
    const tools: EvalBridgeToolEvent[] = [...buildSkillReadTools(skills), writeTool];
    const elapsedMs = Math.max(ttftMs, Date.now() - startedAt);

    return {
      text,
      tools,
      usage: {
        inputTokens,
        outputTokens,
        estimatedCost,
        currency: 'USD',
        source: 'external-agent',
      },
      telemetry: {
        ttftMs,
        elapsedMs,
        model,
      },
    };
  } finally {
    await rm(ephemeralDir, { recursive: true, force: true });
  }
}

async function readSingleJsonLine(stream: NodeJS.ReadableStream): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : typeof chunk === 'string'
        ? Buffer.from(chunk, 'utf8')
        : Buffer.from(chunk as Uint8Array);
    totalBytes += buf.length;
    if (totalBytes > MAX_STDIN_BYTES) {
      throw new Error('EVAL_BRIDGE_STDIN_TOO_LARGE');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
  if (!raw.trim() || raw.includes('\n')) {
    throw new Error('EVAL_BRIDGE_STDIN_JSONL_INVALID');
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error('EVAL_BRIDGE_STDIN_JSON_INVALID');
  }
}

/**
 * CLI entrypoint for `crewpack eval-bridge [--pack-dir <dir>] [--mode harness|live]`.
 * Reads exactly one JSON line from stdin and writes exactly one JSON line to stdout.
 */
export async function runEvalBridgeCli(options: {
  packDir?: string;
  mode?: string;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
} = {}): Promise<EvalBridgeResponse> {
  const rawMode = options.mode ?? 'harness';
  if (rawMode !== 'harness' && rawMode !== 'live') {
    throw new Error('EVAL_BRIDGE_MODE_INVALID');
  }
  const payload = await readSingleJsonLine(options.stdin ?? process.stdin);
  const response = await executeEvalBridgeTurn(payload, {
    packDir: options.packDir,
    mode: rawMode,
    env: options.env ?? process.env,
    fetchImpl: options.fetchImpl,
  });
  const out = options.stdout ?? process.stdout;
  out.write(`${JSON.stringify(response)}\n`);
  return response;
}
