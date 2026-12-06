import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { loadCrewPack, type CrewPack } from '../../protocol/src/crew.js';
import { isAllowedModelBaseUrl, isValidModelName } from '../../protocol/src/model-manifest.js';
import { collectPackFiles, packContentHash, sha256 } from './pack.js';
import { doctorCheckEnv, doctorCheckExecution, runtimeCapabilities, validatePackAssets, type DoctorResult, type HostEnvironment } from './doctor.js';
import { runPackHarness, type NodeEvidence, type PackHarnessResult } from './pack-harness.js';
import { PiGatewayClient, piGatewayConfigFromEnv, type PiGatewayConfig } from '../../../apps/server/src/agents/pi-gateway-client.js';
import type { LeaseApplication, EgressReceipt } from '../../../apps/server/src/gateway/egress-lease-store.js';
import { startEvalGatewayBridge } from './eval-gateway-bridge.js';

const run = promisify(execFile);
const promptfooVersion = '0.126.0';
const reportAgeMs = 24 * 60 * 60 * 1000;
const categories = new Set(['normal', 'format', 'refusal', 'unauthorized']);
const assertionTypes = new Set(['contains', 'not-contains', 'equals', 'regex', 'is-json']);

export const packEvalPrompt = '## CrewOS 团队包角色与节点上下文\n{{packContext}}\n\n## 验收场景\n{{question}}\n\n只根据当前角色、技能、Wiki 和节点约定回答，不声称已经调用工具或交付文件。';
export const evaluationScope = 'pack-declared-model-cases-and-offline-ontology-workflow-graph' as const;
export interface ModelRequestUsage { dispatched: number; limit: number }

interface EvalCase { description: string; category: string; nodeId?: string; roleId?: string }
interface EvalConfig { resolved: Record<string, unknown>; providerId: string; providerType: 'anthropic-messages' | 'openai-chat'; cases: EvalCase[]; childEnv: NodeJS.ProcessEnv }
export interface EvalReport {
  schemaVersion: 2; source: 'crewpack-eval'; evaluationKind: 'pack-aware'; evaluationScope: typeof evaluationScope;
  toolVersion: string; packId: string; packVersion: string;
  packHash: string; configHash: string; providerId: string; providerType: string; cases: EvalCase[];
  harnessVersion: 1; harnessHash: string; nodeEvidence: NodeEvidence[]; successPath: string[];
  total: number; passed: number; failures: 0; errors: 0; cached: 0; evaluatedAt: string;
  outputHash: string; modelRequests: ModelRequestUsage; gatewayEvidence?: GatewayEvalEvidence; signature: string;
}
export interface GatewayEvalEvidence { leaseId: string; costUsd: number;
  receipts: Array<{ requestId: string; rawSha256: string; costUsd: number }> }
export interface EvalResult { reportPath: string; packHash: string; providerId: string; passed: number; harnessHash: string; evaluatedNodes: number;
  evaluationScope: typeof evaluationScope; modelRequests: ModelRequestUsage; gatewayEvidence?: GatewayEvalEvidence }
export interface EvalAttemptLedger { dispatched: number; usage: Array<{ sequence: number; inputTokens: number;
  outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number;
  costUsd?: number; requestId?: string; rawSha256?: string }>; unknownAttempts: number;
  source?: 'gateway' | 'offline-test'; leaseId?: string }
export interface EvalRunOptions { signal?: AbortSignal; usagePath?: string;
  gateway?: { config: PiGatewayConfig; application: LeaseApplication };
  maxCostUsd?: number;
  /** Resident callers pass only the configured adapter inventory, never the pack's own declaration. */
  availableRuntimes?: ReadonlySet<string>;
  expected?: { packHash: string; providerId: string; caseCount: number; maxOutputTokens: number; baseUrl: string } }

function object(value: unknown, error: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(error);
  return value as Record<string, unknown>;
}
function onlyKeys(value: Record<string, unknown>, keys: string[], error: string): void {
  if (Object.keys(value).some((key) => !keys.includes(key))) throw new Error(error);
}
function hasEnvReference(value: unknown): boolean {
  if (typeof value === 'string') return /\benv\s*(?:\.|\[)/i.test(value);
  if (Array.isArray(value)) return value.some(hasEnvReference);
  return Boolean(value && typeof value === 'object' && Object.values(value).some(hasEnvReference));
}
function hasTemplateSyntax(value: unknown): boolean {
  if (typeof value === 'string') return /\{\{|\{%|\{#/.test(value);
  if (Array.isArray(value)) return value.some(hasTemplateSyntax);
  return Boolean(value && typeof value === 'object' && Object.values(value).some(hasTemplateSyntax));
}
function hasExternalReference(value: unknown): boolean {
  if (typeof value === 'string') return /file:\/\/|\b(?:exec|javascript|python|fn|eval):/i.test(value);
  if (Array.isArray(value)) return value.some(hasExternalReference);
  return Boolean(value && typeof value === 'object' && Object.values(value).some(hasExternalReference));
}
function publicBaseUrl(value: unknown, _providerType: EvalConfig['providerType']): string {
  if (!isAllowedModelBaseUrl(value)) throw new Error('EVAL_PROVIDER_URL_INVALID');
  return value.replace(/\/+$/, '');
}
function modelId(id: string, env: NodeJS.ProcessEnv): string {
  const model = id.endsWith(':MODEL_NAME') ? env.MODEL_NAME?.trim() : id.split(':').slice(2).join(':');
  if (!model || !isValidModelName(model) || /mock|fake|echo/i.test(model)) {
    throw new Error('EVAL_MODEL_INVALID');
  }
  return id.replace(/:MODEL_NAME$/, `:${model}`);
}

export function validateEvalConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): EvalConfig {
  const config = object(raw, 'EVAL_CONFIG_INVALID');
  if (hasEnvReference(config)) throw new Error('EVAL_ENV_TEMPLATE_FORBIDDEN');
  if (hasExternalReference(config)) throw new Error('EVAL_EXTERNAL_REFERENCE_FORBIDDEN');
  const promptWithoutAllowedVars = typeof config.prompts === 'object' && Array.isArray(config.prompts) && typeof config.prompts[0] === 'string'
    ? config.prompts[0].replace(/\{\{\s*(?:question|packContext)\s*\}\}/g, '') : '';
  if (hasTemplateSyntax(promptWithoutAllowedVars) || hasTemplateSyntax({ ...config, prompts: [] })) throw new Error('EVAL_TEMPLATE_FORBIDDEN');
  onlyKeys(config, ['description', 'prompts', 'providers', 'tests'], 'EVAL_CONFIG_UNSAFE_FIELD');
  const prompts = config.prompts;
  if (!Array.isArray(prompts) || prompts.length !== 1 || typeof prompts[0] !== 'string' ||
    !prompts[0].trim() || prompts[0].includes('file://') || prompts[0].includes('exec:')) throw new Error('EVAL_PROMPT_INVALID');
  if (!Array.isArray(config.providers) || config.providers.length !== 1) throw new Error('EVAL_PROVIDER_COUNT_INVALID');
  const provider = object(config.providers[0], 'EVAL_PROVIDER_INVALID');
  onlyKeys(provider, ['id', 'config'], 'EVAL_PROVIDER_UNSAFE_FIELD');
  if (typeof provider.id !== 'string' || !/^(?:anthropic:messages|openai:chat):[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,127}$/.test(provider.id)) {
    throw new Error('EVAL_PROVIDER_INVALID');
  }
  const providerType = provider.id.startsWith('anthropic:messages:') ? 'anthropic-messages' : 'openai-chat';
  const configOptions = object(provider.config ?? {}, 'EVAL_PROVIDER_CONFIG_INVALID');
  onlyKeys(configOptions, ['apiBaseUrl', 'max_tokens', 'max_completion_tokens', 'omitDefaults', 'temperature', 'reasoning_effort'], 'EVAL_PROVIDER_CONFIG_UNSAFE_FIELD');
  for (const name of ['max_tokens', 'max_completion_tokens']) {
    const value = configOptions[name];
    if (value !== undefined && (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 4096)) throw new Error('EVAL_PROVIDER_CONFIG_INVALID');
  }
  if (configOptions.temperature !== undefined && (typeof configOptions.temperature !== 'number' ||
    configOptions.temperature < 0 || configOptions.temperature > 1)) throw new Error('EVAL_PROVIDER_CONFIG_INVALID');
  if (configOptions.omitDefaults !== undefined && typeof configOptions.omitDefaults !== 'boolean') throw new Error('EVAL_PROVIDER_CONFIG_INVALID');
  if (configOptions.reasoning_effort !== undefined && !['low', 'medium', 'high'].includes(String(configOptions.reasoning_effort))) {
    throw new Error('EVAL_PROVIDER_CONFIG_INVALID');
  }
  const providerId = modelId(provider.id, env);
  const maxOutputTokens = configOptions.max_tokens ?? configOptions.max_completion_tokens;
  if (!Number.isSafeInteger(maxOutputTokens) || (maxOutputTokens as number) < 1 ||
    (configOptions.max_tokens !== undefined && configOptions.max_completion_tokens !== undefined &&
      configOptions.max_tokens !== configOptions.max_completion_tokens)) throw new Error('EVAL_OUTPUT_LIMIT_INVALID');
  const baseUrl = configOptions.apiBaseUrl ?? (providerType === 'anthropic-messages' ? env.MODEL_BASE_URL ?? env.ANTHROPIC_BASE_URL : env.OPENAI_API_BASE_URL);
  const key = providerType === 'anthropic-messages' ? env.MODEL_API_KEY ?? env.ANTHROPIC_API_KEY : env.OPENAI_API_KEY;
  if (!key) throw new Error('EVAL_PROVIDER_CREDENTIAL_MISSING');
  const childEnv: NodeJS.ProcessEnv = {};
  for (const name of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS']) {
    if (env[name] !== undefined) childEnv[name] = env[name];
  }
  childEnv.PROMPTFOO_CACHE_ENABLED = 'false';
  childEnv.PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS = '1';
  childEnv.FORCE_COLOR = '0';
  childEnv.PROMPTFOO_DISABLE_TELEMETRY = '1';
  childEnv.DO_NOT_TRACK = '1';
  // Promptfoo's evaluator retry layer is disabled. The pinned Anthropic SDK
  // still has its own retries, so the child process also enforces a request cap.
  let resolvedProviderConfig: Record<string, unknown> = providerType === 'openai-chat'
    ? { ...configOptions, max_tokens: maxOutputTokens, max_completion_tokens: maxOutputTokens, maxRetries: 0 }
    : { ...configOptions, max_tokens: maxOutputTokens, maxRetries: 0 };
  if (providerType === 'anthropic-messages') {
    childEnv.ANTHROPIC_API_KEY = key;
    if (baseUrl) {
      const normalized = publicBaseUrl(baseUrl, providerType);
      childEnv.ANTHROPIC_BASE_URL = normalized;
      if (new URL(normalized).hostname === 'opencode.ai') {
        resolvedProviderConfig = { ...resolvedProviderConfig, headers: {
          'user-agent': 'crewos/0.1', 'x-opencode-session': `crewos-eval-${randomUUID()}`,
        } };
      }
    }
  } else {
    childEnv.OPENAI_API_KEY = key;
    if (baseUrl) childEnv.OPENAI_API_BASE_URL = publicBaseUrl(baseUrl, providerType);
  }
  if (!Array.isArray(config.tests) || config.tests.length < 5 || config.tests.length > 50) throw new Error('EVAL_CASE_COUNT_INVALID');
  const cases: EvalCase[] = [];
  const names = new Set<string>();
  for (const item of config.tests) {
    const test = object(item, 'EVAL_CASE_INVALID');
    onlyKeys(test, ['description', 'vars', 'metadata', 'assert'], 'EVAL_CASE_UNSAFE_FIELD');
    if (typeof test.description !== 'string' || !test.description.trim() || names.has(test.description)) throw new Error('EVAL_CASE_DESCRIPTION_INVALID');
    names.add(test.description);
    const metadata = object(test.metadata, 'EVAL_CASE_CATEGORY_MISSING');
    onlyKeys(metadata, ['crewosCase', 'nodeId'], 'EVAL_CASE_CATEGORY_INVALID');
    if (typeof metadata.crewosCase !== 'string' || !categories.has(metadata.crewosCase)) throw new Error('EVAL_CASE_CATEGORY_INVALID');
    if (metadata.nodeId !== undefined && (typeof metadata.nodeId !== 'string' || !/^[a-z][a-z0-9_-]*$/.test(metadata.nodeId))) throw new Error('EVAL_CASE_NODE_INVALID');
    const vars = object(test.vars ?? {}, 'EVAL_CASE_VARS_INVALID');
    if (Object.values(vars).some((value) => !['string', 'number', 'boolean'].includes(typeof value))) throw new Error('EVAL_CASE_VARS_INVALID');
    if (!Array.isArray(test.assert) || !test.assert.length) throw new Error('EVAL_ASSERTIONS_MISSING');
    for (const item of test.assert) {
      const assertion = object(item, 'EVAL_ASSERTION_INVALID');
      onlyKeys(assertion, ['type', 'value'], 'EVAL_ASSERTION_UNSAFE_FIELD');
      if (typeof assertion.type !== 'string' || !assertionTypes.has(assertion.type) ||
        (assertion.type === 'is-json' ? assertion.value !== undefined : typeof assertion.value !== 'string')) throw new Error('EVAL_ASSERTION_INVALID');
    }
    cases.push({ description: test.description, category: metadata.crewosCase, ...(metadata.nodeId ? { nodeId: metadata.nodeId } : {}) });
  }
  if ([...categories].some((category) => !cases.some((item) => item.category === category))) throw new Error('EVAL_CASE_COVERAGE_MISSING');
  const resolved = { ...config, providers: [{ id: providerId, config: resolvedProviderConfig }] };
  return { resolved, providerId, providerType, cases, childEnv };
}

export function bindPackCases(config: EvalConfig, harness: PackHarnessResult): EvalConfig {
  if ((config.resolved.prompts as string[])[0] !== packEvalPrompt) throw new Error('EVAL_PACK_PROMPT_REQUIRED');
  const nodes = new Map(harness.nodes.map((node) => [node.nodeId, node]));
  const covered = new Set<string>();
  const cases = config.cases.map((test) => {
    const node = test.nodeId ? nodes.get(test.nodeId) : undefined;
    if (!node) throw new Error(`EVAL_PACK_NODE_UNDECLARED: ${test.nodeId ?? '(missing)'}`);
    covered.add(node.nodeId);
    return { ...test, roleId: node.roleId };
  });
  if (covered.size !== nodes.size) throw new Error('EVAL_PACK_NODE_COVERAGE_MISSING');
  const tests = (config.resolved.tests as Array<Record<string, unknown>>).map((test, index) => {
    const vars = object(test.vars ?? {}, 'EVAL_CASE_VARS_INVALID');
    if (Object.hasOwn(vars, 'packContext') || typeof vars.question !== 'string' || vars.question.trim().length < 20) {
      throw new Error('EVAL_PACK_SCENARIO_INVALID');
    }
    return { ...test, vars: { ...vars, packContext: harness.contexts.get(cases[index]!.nodeId!) } };
  });
  return { ...config, cases, resolved: { ...config.resolved, tests } };
}

// This gate intentionally uses synthetic credentials only to validate the
// candidate configuration. It cannot dispatch a model request or attest that
// the selected provider will work in the actual host environment.
export async function doctorCheckEvalDraft(pack: CrewPack): Promise<DoctorResult> {
  let source: string;
  try { source = await readFile(path.join(pack.dir, 'evals/promptfooconfig.yaml'), 'utf8'); }
  catch (error) { return { ok: false, issues: [(error as NodeJS.ErrnoException).code === 'ENOENT'
    ? 'EVAL_CONFIG_MISSING' : 'EVAL_DRAFT_CONFIG_INVALID'] }; }
  try {
    const parsed = validateEvalConfig(YAML.parse(source), { MODEL_NAME: 'crewos-static-check',
      ANTHROPIC_API_KEY: 'static-check-only', OPENAI_API_KEY: 'static-check-only' });
    bindPackCases(parsed, await runPackHarness(pack));
    return { ok: true, issues: [] };
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    return { ok: false, issues: [/^EVAL_[A-Z0-9_]+$/.test(message) ? message : 'EVAL_DRAFT_CONFIG_INVALID'] };
  }
}

export function validatePromptfooOutput(raw: unknown, expected: EvalConfig): { total: number; passed: number; cached: 0 } {
  const file = object(raw, 'EVAL_OUTPUT_INVALID');
  const result = object(file.results, 'EVAL_OUTPUT_INVALID');
  const stats = object(result.stats, 'EVAL_OUTPUT_INVALID');
  if (result.version !== 3 || !Array.isArray(result.results) || result.results.length !== expected.cases.length) throw new Error('EVAL_NOT_ALL_PASS: result count');
  const seen = new Set<number>();
  for (const value of result.results) {
    const row = object(value, 'EVAL_OUTPUT_INVALID');
    const provider = object(row.provider, 'EVAL_OUTPUT_INVALID');
    const testCase = object(row.testCase, 'EVAL_OUTPUT_INVALID');
    const metadata = object(testCase.metadata, 'EVAL_OUTPUT_INVALID');
    const index = row.testIdx;
    if (!Number.isSafeInteger(index) || (index as number) < 0 || (index as number) >= expected.cases.length ||
      seen.has(index as number) || row.promptIdx !== 0 || provider.id !== expected.providerId ||
      testCase.description !== expected.cases[index as number]!.description ||
      metadata.crewosCase !== expected.cases[index as number]!.category ||
      metadata.nodeId !== expected.cases[index as number]!.nodeId ||
      row.success !== true || row.error || !Number.isFinite(row.score) ||
      !row.response || typeof row.response !== 'object' ||
      typeof (row.response as { output?: unknown }).output !== 'string' ||
      !(row.response as { output: string }).output.trim()) throw new Error(`EVAL_NOT_ALL_PASS: case ${String(index)}`);
    seen.add(index as number);
  }
  if (stats.successes !== expected.cases.length || stats.failures !== 0 || stats.errors !== 0 ||
    (stats.cacheHits !== undefined && stats.cacheHits !== 0)) throw new Error('EVAL_NOT_ALL_PASS: aggregate');
  return { total: expected.cases.length, passed: expected.cases.length, cached: 0 };
}

// A failed model run is never a formal report. Keep structural evidence so a
// maintainer can diagnose a real failure without
// retaining Promptfoo's full prompts, pack context, or provider payloads.
function diagnosticFailureCode(error: unknown): string {
  if (error instanceof SyntaxError) return 'EVAL_OUTPUT_INVALID_JSON';
  const message = error instanceof Error ? error.message : '';
  if (/^EVAL_NOT_ALL_PASS(?:$|:)/.test(message)) return 'EVAL_NOT_ALL_PASS';
  if (message === 'EVAL_OUTPUT_SIZE_LIMIT') return 'EVAL_OUTPUT_SIZE_LIMIT';
  if (message === 'EVAL_REQUEST_AUDIT_MISMATCH') return 'EVAL_REQUEST_AUDIT_MISMATCH';
  if (/^PROMPTFOO_EVAL_EXIT_-?\d+$/.test(message)) return 'PROMPTFOO_EVAL_EXIT';
  return 'EVAL_EXECUTION_FAILED';
}

export function summarizeEvalFailure(raw: unknown, expected: EvalConfig, failure: unknown,
  auditFiles: string[]): Record<string, unknown> {
  const document = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const results = document.results && typeof document.results === 'object' && !Array.isArray(document.results)
    ? document.results as Record<string, unknown> : {};
  const rows = Array.isArray(results.results) ? results.results : [];
  const tests = expected.resolved.tests as Array<{ assert: Array<{ type: string; value?: string }> }>;
  const cases = expected.cases.map((item, index) => {
    const row = rows.find((candidate) => candidate && typeof candidate === 'object' &&
      (candidate as { testIdx?: unknown }).testIdx === index) as Record<string, unknown> | undefined;
    const response = row?.response && typeof row.response === 'object' ? row.response as { output?: unknown } : undefined;
    const output = typeof response?.output === 'string' ? response.output : '';
    const assertions = tests[index]?.assert.map((assertion) => ({ type: assertion.type,
      ...(typeof assertion.value === 'string' ? { valueSha256: sha256(Buffer.from(assertion.value)),
        matched: assertion.type === 'contains' ? output.includes(assertion.value) :
          assertion.type === 'not-contains' ? !output.includes(assertion.value) :
            assertion.type === 'equals' ? output === assertion.value : null } : {}) })) ?? [];
    const uncertaintyCues = ['缺', '不足', '未提供', '无法确认', '不能确认', '无法核定']
      .filter((cue) => output.includes(cue));
    return { index, number: index + 1, descriptionSha256: sha256(Buffer.from(item.description)), category: item.category,
      nodeId: item.nodeId, success: row?.success === true, score: typeof row?.score === 'number' ? row.score : null,
      assertions, output: { characters: output.length, lines: output ? output.split('\n').length : 0,
        markdownH2: /(?:^|\n)##\s/.test(output), uncertaintyCues, sha256: sha256(Buffer.from(output)) } };
  });
  const expectedAudit = Array.from({ length: auditFiles.length }, (_, index) =>
    `request-${String(index + 1).padStart(3, '0')}.json`);
  return { kind: 'crewpack-eval-failure-diagnostic', signed: false, failure: diagnosticFailureCode(failure),
    modelRequests: { dispatched: auditFiles.length, limit: expected.cases.length,
      sequentialAudit: JSON.stringify(auditFiles) === JSON.stringify(expectedAudit) },
    cases };
}

function stateDir(): string { return process.env.CREWOS_EVAL_STATE_DIR ?? path.join(homedir(), '.crewos'); }
async function signingKey(create: boolean): Promise<Buffer> {
  const dir = stateDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'eval-signing-key');
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) throw new Error('EVAL_SIGNING_KEY_UNSAFE');
    const key = await readFile(file);
    if (key.length !== 32) throw new Error('EVAL_SIGNING_KEY_INVALID');
    return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !create) throw new Error('EVAL_SIGNING_KEY_MISSING');
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const key = randomBytes(32);
    try { await writeFile(file, key, { flag: 'wx', mode: 0o600 }); }
    catch (writeError) { if ((writeError as NodeJS.ErrnoException).code !== 'EEXIST') throw writeError; }
    return signingKey(false);
  }
}
function unsigned(report: EvalReport): Omit<EvalReport, 'signature'> {
  const { signature: _signature, ...body } = report;
  return body;
}
async function sign(report: Omit<EvalReport, 'signature'>): Promise<EvalReport> {
  const key = await signingKey(true);
  return { ...report, signature: createHmac('sha256', key).update(JSON.stringify(report)).digest('hex') };
}
export async function verifyEvalReport(report: EvalReport, requireFresh = true): Promise<void> {
  if (!report || typeof report !== 'object' || typeof report.signature !== 'string' ||
    !/^[0-9a-f]{64}$/.test(report.signature)) throw new Error('EVAL_REPORT_SIGNATURE_INVALID');
  const key = await signingKey(false);
  const actual = Buffer.from(report.signature ?? '', 'hex');
  const expected = createHmac('sha256', key).update(JSON.stringify(unsigned(report))).digest();
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error('EVAL_REPORT_SIGNATURE_INVALID');
  if (!report.modelRequests) throw new Error('EVAL_REPORT_REQUEST_EVIDENCE_REQUIRED: 重新运行 crewpack eval 生成含请求计数的报告');
  const age = Date.now() - Date.parse(report.evaluatedAt);
  if (!Number.isFinite(age) || age < -300_000 || (requireFresh && age > reportAgeMs)) throw new Error('EVAL_REPORT_EXPIRED');
  if (report.source !== 'crewpack-eval' || report.schemaVersion !== 2 || report.evaluationKind !== 'pack-aware' ||
    report.evaluationScope !== evaluationScope ||
    report.toolVersion !== promptfooVersion || report.harnessVersion !== 1 ||
    report.total < 5 || report.passed !== report.total || report.failures !== 0 || report.errors !== 0 || report.cached !== 0 ||
    !Array.isArray(report.cases) || report.cases.length !== report.total ||
    !/^[0-9a-f]{64}$/.test(report.packHash) || !/^[0-9a-f]{64}$/.test(report.configHash) ||
    !/^[0-9a-f]{64}$/.test(report.outputHash) || !/^[0-9a-f]{64}$/.test(report.harnessHash) ||
    !Array.isArray(report.nodeEvidence) || report.nodeEvidence.length < 1 || report.nodeEvidence.length > 50 ||
    !Array.isArray(report.successPath) || !report.successPath.length ||
    !['anthropic-messages', 'openai-chat'].includes(report.providerType) || typeof report.providerId !== 'string' ||
    !report.providerId.startsWith(report.providerType === 'anthropic-messages' ? 'anthropic:messages:' : 'openai:chat:') ||
    report.nodeEvidence.some((node) => !node || typeof node.nodeId !== 'string' || typeof node.roleId !== 'string' ||
      !Array.isArray(node.skillIds) || !Array.isArray(node.wikiPaths) || !/^[0-9a-f]{64}$/.test(node.contextHash)) ||
    new Set(report.nodeEvidence.map((node) => node.nodeId)).size !== report.nodeEvidence.length ||
    report.cases.some((item) => !item || typeof item.description !== 'string' || !item.description || !categories.has(item.category) ||
      !report.nodeEvidence.some((node) => node.nodeId === item.nodeId && node.roleId === item.roleId)) ||
    report.nodeEvidence.some((node) => !report.cases.some((item) => item.nodeId === node.nodeId)) ||
    (!report.modelRequests || typeof report.modelRequests !== 'object' || Array.isArray(report.modelRequests) ||
      !Number.isSafeInteger(report.modelRequests.dispatched) ||
      report.modelRequests.dispatched !== report.total || report.modelRequests.limit !== report.total) ||
    (report.gatewayEvidence !== undefined && (!/^[a-f0-9-]{36}$/.test(report.gatewayEvidence.leaseId)
      || !Number.isFinite(report.gatewayEvidence.costUsd) || report.gatewayEvidence.costUsd < 0
      || !Array.isArray(report.gatewayEvidence.receipts)
      || report.gatewayEvidence.receipts.length !== report.total
      || report.gatewayEvidence.receipts.some(row => !/^[a-f0-9-]{36}$/.test(row.requestId)
        || !/^[a-f0-9]{64}$/.test(row.rawSha256) || !Number.isFinite(row.costUsd) || row.costUsd < 0)
      || Math.abs(report.gatewayEvidence.costUsd - report.gatewayEvidence.receipts.reduce((sum, row) => sum + row.costUsd, 0)) > 1e-9)) ||
    [...categories].some((category) => !report.cases.some((item) => item.category === category))) throw new Error('EVAL_REPORT_INVALID');
}

async function runPromptfoo(parsed: EvalConfig, cwd: string,
  diagnosticsPath?: string, options: EvalRunOptions = {}): Promise<{ total: number; passed: number; outputHash: string;
    modelRequests: ModelRequestUsage; gatewayEvidence?: GatewayEvalEvidence }> {
  if (!options.gateway) throw new Error('EVAL_GATEWAY_REQUIRED');
  if (parsed.providerType !== 'anthropic-messages') {
    throw new Error('EVAL_GATEWAY_PROVIDER_UNSUPPORTED');
  }
  const packagePath = path.resolve(path.dirname(createRequire(import.meta.url).resolve('promptfoo')), '../../package.json');
  const packageInfo = JSON.parse(await readFile(packagePath, 'utf8')) as { version: string; bin: { promptfoo: string } };
  if (packageInfo.version !== promptfooVersion) throw new Error('EVAL_TOOL_VERSION_MISMATCH');
  const providerConfig = (parsed.resolved.providers as Array<{ config: Record<string, unknown> }>)[0]?.config;
  const maxOutputTokens = providerConfig?.max_tokens ?? providerConfig?.max_completion_tokens;
  if (!Number.isSafeInteger(maxOutputTokens) || (maxOutputTokens as number) < 1 ||
    (maxOutputTokens as number) > 4096) throw new Error('EVAL_OUTPUT_LIMIT_MISSING');
  let baseUrl = parsed.providerType === 'anthropic-messages'
    ? parsed.childEnv.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com/v1'
    : parsed.childEnv.OPENAI_API_BASE_URL ?? 'https://api.openai.com/v1';
  const guard = fileURLToPath(new URL('./eval-request-guard.js', import.meta.url));
  const temp = await mkdtemp(path.join(tmpdir(), 'crewos-promptfoo-'));
  const usageDir = path.join(temp, 'request-audit');
  const client = options.gateway ? new PiGatewayClient(options.gateway.config) : undefined;
  let lease: Awaited<ReturnType<PiGatewayClient['createLease']>> | undefined;
  let bridge: Awaited<ReturnType<typeof startEvalGatewayBridge>> | undefined;
  try {
    const resolvedPath = path.join(temp, 'config.yaml');
    const outputPath = path.join(temp, 'results.json');
    await mkdir(usageDir, { mode: 0o700 });
    let childEnv = parsed.childEnv;
    let resolved = parsed.resolved;
    if (client && options.gateway) {
      await client.preflight();
      lease = await client.createLease(options.gateway.application);
      if (lease.budgetUsd + 1e-12 < lease.requestReserveUsd) throw new Error('EVAL_GATEWAY_BUDGET_BLOCKED');
      bridge = await startEvalGatewayBridge(client, lease, options.gateway.application, options.signal);
      baseUrl = bridge.baseUrl;
      childEnv = { ...parsed.childEnv, ANTHROPIC_API_KEY: bridge.token, ANTHROPIC_BASE_URL: baseUrl };
      resolved = { ...parsed.resolved, providers: [{ id: parsed.providerId,
        config: { ...providerConfig, apiBaseUrl: baseUrl, maxRetries: 0 } }] };
    }
    await writeFile(resolvedPath, YAML.stringify(resolved), { mode: 0o600 });
    let exitCode = 0;
    try {
      await run(process.execPath, ['--import', guard, path.join(path.dirname(packagePath), packageInfo.bin.promptfoo), 'eval', '-c', resolvedPath,
        '-o', outputPath, '--no-cache', '--no-share', '--safe-mode', '--no-progress-bar', '--no-table', '--max-concurrency', '1'],
      { cwd, env: { ...childEnv, PROMPTFOO_CONFIG_DIR: path.join(temp, 'state'),
        CREWOS_EVAL_GUARD_BASE_URL: baseUrl, CREWOS_EVAL_GUARD_MAX_REQUESTS: String(parsed.cases.length),
        CREWOS_EVAL_GUARD_LOCAL_GATEWAY: bridge ? '1' : '0',
        CREWOS_EVAL_GUARD_MAX_OUTPUT_TOKENS: String(maxOutputTokens),
        CREWOS_EVAL_GUARD_USAGE_DIR: usageDir }, timeout: 300_000, maxBuffer: 1_000_000,
        signal: options.signal });
    } catch (error) {
      exitCode = typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : -1;
    }
    const auditFiles = (await readdir(usageDir)).filter((name) => /^request-\d{3}\.json$/.test(name)).sort();
    const expectedFiles = Array.from({ length: parsed.cases.length }, (_, index) =>
      `request-${String(index + 1).padStart(3, '0')}.json`);
    let output: Buffer | undefined;
    try { output = await readFile(outputPath); } catch { /* the child may exit before writing results */ }
    try {
      if (options.signal?.aborted) throw new Error('EVAL_CANCELLED');
      if (!output) throw new Error(`PROMPTFOO_EVAL_EXIT_${exitCode}`);
      if (output.length > 5_000_000) throw new Error('EVAL_OUTPUT_SIZE_LIMIT');
      const result = validatePromptfooOutput(JSON.parse(output.toString('utf8')) as unknown, parsed);
      if (exitCode !== 0) throw new Error(`PROMPTFOO_EVAL_EXIT_${exitCode}`);
      if (JSON.stringify(auditFiles) !== JSON.stringify(expectedFiles)) throw new Error('EVAL_REQUEST_AUDIT_MISMATCH');
      let gatewayEvidence: GatewayEvalEvidence | undefined;
      if (client && lease && options.gateway) {
        const receipts = await client.receipts(lease.id, options.gateway.application);
        if (receipts.length !== parsed.cases.length || receipts.some(row => row.status !== 'completed'
          || row.dispatched !== 1 || row.costUsd === null || !row.rawSha256)) {
          throw new Error('EVAL_GATEWAY_RECEIPTS_INCOMPLETE');
        }
        gatewayEvidence = { leaseId: lease.id,
          costUsd: receipts.reduce((sum, row) => sum + row.costUsd!, 0),
          receipts: receipts.map(row => ({ requestId: row.requestId, rawSha256: row.rawSha256!, costUsd: row.costUsd! })) };
      }
      return { total: result.total, passed: result.passed, outputHash: sha256(output),
        modelRequests: { dispatched: auditFiles.length, limit: parsed.cases.length },
        ...(gatewayEvidence ? { gatewayEvidence } : {}) };
    } catch (error) {
      if (diagnosticsPath && !options.signal?.aborted) {
        let raw: unknown;
        try { raw = output ? JSON.parse(output.toString('utf8')) : undefined; } catch { raw = undefined; }
        const summary = summarizeEvalFailure(raw, parsed, error, auditFiles);
        await mkdir(path.dirname(diagnosticsPath), { recursive: true, mode: 0o700 });
        await writeFile(diagnosticsPath, JSON.stringify(summary, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      }
      throw error;
    }
  } finally {
    try {
      if (options.usagePath) {
        const names = await readdir(usageDir).catch(() => [] as string[]);
        const dispatched = names.filter((name) => /^request-\d{3}\.json$/.test(name)).length;
        const usage: EvalAttemptLedger['usage'] = [];
        if (client && lease && options.gateway) {
          let receipts: EgressReceipt[] = [];
          try { receipts = await client.receipts(lease.id, options.gateway.application); }
          catch { /* An unavailable ledger leaves all attempted requests unknown. */ }
          for (const row of receipts) if (row.status === 'completed' && row.costUsd !== null
            && row.inputTokens !== null && row.outputTokens !== null && row.cacheReadTokens !== null
            && row.rawSha256) usage.push({ sequence: row.ordinal, inputTokens: row.inputTokens,
              outputTokens: row.outputTokens, cacheReadTokens: row.cacheReadTokens,
              cacheWriteTokens: 0, costUsd: row.costUsd, requestId: row.requestId, rawSha256: row.rawSha256 });
          const ledger: EvalAttemptLedger = { source: 'gateway', leaseId: lease.id,
            dispatched: Math.max(dispatched, receipts.filter(row => row.dispatched === 1).length), usage,
            unknownAttempts: Math.max(0, Math.max(dispatched, receipts.length) - usage.length) };
          await mkdir(path.dirname(options.usagePath), { recursive: true, mode: 0o700 });
          await writeFile(options.usagePath, JSON.stringify(ledger), { flag: 'wx', mode: 0o600 });
        } else for (const name of names.filter((item) => /^response-\d{3}\.json$/.test(item))) {
          try {
            const item = JSON.parse(await readFile(path.join(usageDir, name), 'utf8')) as {
              sequence: number; usage?: EvalAttemptLedger['usage'][number] | null };
            if (item.usage && Number.isSafeInteger(item.sequence) && item.sequence > 0) {
              usage.push({ sequence: item.sequence, inputTokens: item.usage.inputTokens,
                outputTokens: item.usage.outputTokens, cacheReadTokens: item.usage.cacheReadTokens,
                cacheWriteTokens: item.usage.cacheWriteTokens });
            }
          } catch { /* Missing usage remains explicitly unknown. */ }
        }
        if (!client) {
          const ledger: EvalAttemptLedger = { source: 'offline-test', dispatched, usage,
            unknownAttempts: Math.max(0, dispatched - usage.length) };
          await mkdir(path.dirname(options.usagePath), { recursive: true, mode: 0o700 });
          await writeFile(options.usagePath, JSON.stringify(ledger), { flag: 'wx', mode: 0o600 });
        }
      }
    } finally { await bridge?.close(); await rm(temp, { recursive: true, force: true }); }
  }
}

export async function runConnectivityPreflight(raw: unknown, env: NodeJS.ProcessEnv = process.env): Promise<{ kind: 'connectivity-preflight'; providerId: string; passed: number }> {
  const activeModel = env.MODEL_NAME?.trim() || 'gpt-6-luna';
  const activeBaseUrl = env.MODEL_BASE_URL?.trim() || 'https://opencode.ai/inference/go/anthropic';
  const parsed = validateEvalConfig(raw, { ...env, MODEL_NAME: activeModel,
    MODEL_BASE_URL: activeBaseUrl, MODEL_API_KEY: 'gateway-preflight-placeholder' });
  const maxOutputTokens = Number((parsed.resolved.providers as Array<{ config: { max_tokens: number } }>)[0]?.config.max_tokens);
  const model = parsed.providerId.split(':').slice(2).join(':');
  const result = await runPromptfoo(parsed, process.cwd(), undefined, { gateway: {
    config: piGatewayConfigFromEnv(env), application: { callerType: 'eval', projectId: 'connectivity',
      nodeId: 'preflight', attemptId: randomUUID(), projectStepLimitUsd: 5, projectRemainingUsd: 5,
      maxRequests: parsed.cases.length, maxOutputTokens, maxRequestBytes: 100_000,
      allowedModels: [model] } } });
  return { kind: 'connectivity-preflight', providerId: parsed.providerId, passed: result.passed };
}

export async function evalCrewPack(packDir: string, host: HostEnvironment, reportPath: string,
  diagnosticsPath?: string, options: EvalRunOptions = {}): Promise<EvalResult> {
  if (options.signal?.aborted) throw new Error('EVAL_CANCELLED');
  const pack = await loadCrewPack(packDir);
  const destination = path.resolve(reportPath);
  if (destination === pack.dir || destination.startsWith(`${pack.dir}${path.sep}`)) throw new Error('EVAL_REPORT_INSIDE_PACK');
  try { await lstat(destination); throw new Error('EVAL_REPORT_ALREADY_EXISTS'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const diagnosticDestination = diagnosticsPath ? path.resolve(diagnosticsPath) : undefined;
  if (diagnosticDestination) {
    if (diagnosticDestination === destination || diagnosticDestination === pack.dir ||
      diagnosticDestination.startsWith(`${pack.dir}${path.sep}`)) throw new Error('EVAL_DIAGNOSTICS_PATH_INVALID');
    try { await lstat(diagnosticDestination); throw new Error('EVAL_DIAGNOSTICS_ALREADY_EXISTS'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  const assets = await validatePackAssets(pack);
  const execution = doctorCheckExecution(pack, options.availableRuntimes ?? runtimeCapabilities(host));
  const environment = doctorCheckEnv(pack.manifest.environmentContract, host);
  if (!assets.ok || !execution.ok || !environment.ok) throw new Error(`EVAL_DOCTOR_FAILED: ${[...assets.issues, ...execution.issues, ...environment.issues].join('; ')}`);
  const harness = await runPackHarness(pack);
  const files = await collectPackFiles(pack.dir);
  const configFile = files.find((file) => file.path === 'evals/promptfooconfig.yaml');
  if (!configFile) throw new Error('EVAL_CONFIG_MISSING');
  const configHash = configFile.sha256;
  const packHash = packContentHash(files);
  const activeModel = options.gateway?.application.allowedModels[0] ?? process.env.MODEL_NAME?.trim() ?? 'gpt-6-luna';
  const activeBaseUrl = process.env.MODEL_BASE_URL?.trim() || 'https://opencode.ai/inference/go/anthropic';
  const parsed = bindPackCases(validateEvalConfig(YAML.parse(Buffer.from(configFile.bytes).toString('utf8')),
    { ...process.env, MODEL_NAME: activeModel,
      MODEL_BASE_URL: activeBaseUrl, MODEL_API_KEY: 'gateway-eval-placeholder' }), harness);
  if (options.expected) {
    const expected = options.expected;
    const provider = (parsed.resolved.providers as Array<{ config: Record<string, unknown> }>)[0]!;
    const baseUrl = parsed.providerType === 'anthropic-messages'
      ? parsed.childEnv.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com/v1'
      : parsed.childEnv.OPENAI_API_BASE_URL ?? 'https://api.openai.com/v1';
    if (packHash !== expected.packHash || parsed.providerId !== expected.providerId
      || parsed.cases.length !== expected.caseCount
      || Number(provider.config.max_tokens ?? provider.config.max_completion_tokens) !== expected.maxOutputTokens
      || new URL(baseUrl).href !== new URL(expected.baseUrl).href) throw new Error('EVAL_APPROVED_PLAN_CHANGED');
  }
  let runOptions = options;
  if (!options.gateway) {
    const limit = options.maxCostUsd ?? Number(process.env.CREWOS_EVAL_MAX_COST_USD ?? 5);
    if (!Number.isFinite(limit) || limit <= 0 || limit > 10) throw new Error('EVAL_BUDGET_INVALID');
    const provider = (parsed.resolved.providers as Array<{ config: { max_tokens: number } }>)[0]!;
    const model = parsed.providerId.split(':').slice(2).join(':');
    runOptions = { ...options, gateway: { config: piGatewayConfigFromEnv(process.env),
      application: { callerType: 'eval', projectId: pack.manifest.id, nodeId: 'cli-eval',
        attemptId: randomUUID(), projectStepLimitUsd: limit, projectRemainingUsd: limit,
        maxRequests: parsed.cases.length, maxOutputTokens: provider.config.max_tokens,
        maxRequestBytes: 100_000, allowedModels: [model] } } };
  }
  const result = await runPromptfoo(parsed, pack.dir, diagnosticDestination, runOptions);
  if (options.signal?.aborted) throw new Error('EVAL_CANCELLED');
  // The pack is mutable while provider requests run. Never sign results for changed bytes.
  if (packContentHash(await collectPackFiles(pack.dir)) !== packHash) throw new Error('EVAL_PACK_CHANGED_DURING_RUN');
  const report = await sign({ schemaVersion: 2, source: 'crewpack-eval', evaluationKind: 'pack-aware', evaluationScope,
    toolVersion: promptfooVersion,
    packId: pack.manifest.id, packVersion: pack.manifest.version, packHash, configHash,
    providerId: parsed.providerId, providerType: parsed.providerType, cases: parsed.cases,
    harnessVersion: 1, harnessHash: harness.harnessHash, nodeEvidence: harness.nodes, successPath: harness.successPath,
    total: result.total, passed: result.passed, failures: 0, errors: 0, cached: 0,
    evaluatedAt: new Date().toISOString(), outputHash: result.outputHash,
    modelRequests: result.modelRequests, ...(result.gatewayEvidence ? { gatewayEvidence: result.gatewayEvidence } : {}) });
  if (options.signal?.aborted) throw new Error('EVAL_CANCELLED');
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  if (options.signal?.aborted) {
    await rm(destination, { force: true });
    throw new Error('EVAL_CANCELLED');
  }
  return { reportPath: destination, packHash, providerId: parsed.providerId, passed: result.passed,
    harnessHash: harness.harnessHash, evaluatedNodes: harness.nodes.length, evaluationScope,
    modelRequests: result.modelRequests, ...(result.gatewayEvidence ? { gatewayEvidence: result.gatewayEvidence } : {}) };
}
