import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { loadCrewPack } from '../../protocol/src/crew.js';
import { collectPackFiles, packContentHash, sha256 } from './pack.js';
import { doctorCheckEnv, doctorCheckExecution, validatePackAssets, type HostEnvironment } from './doctor.js';

const run = promisify(execFile);
const promptfooVersion = '0.126.0';
const reportAgeMs = 24 * 60 * 60 * 1000;
const categories = new Set(['normal', 'format', 'refusal', 'unauthorized']);
const assertionTypes = new Set(['contains', 'not-contains', 'equals', 'regex', 'is-json']);

interface EvalCase { description: string; category: string }
interface EvalConfig { resolved: Record<string, unknown>; providerId: string; providerType: 'anthropic-messages' | 'openai-chat'; cases: EvalCase[]; childEnv: NodeJS.ProcessEnv }
export interface EvalReport {
  schemaVersion: 1; source: 'crewpack-eval'; toolVersion: string; packId: string; packVersion: string;
  packHash: string; configHash: string; providerId: string; providerType: string; cases: EvalCase[];
  total: number; passed: number; failures: 0; errors: 0; cached: 0; evaluatedAt: string;
  outputHash: string; signature: string;
}
export interface EvalResult { reportPath: string; packHash: string; providerId: string; passed: number }

function object(value: unknown, error: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(error);
  return value as Record<string, unknown>;
}
function onlyKeys(value: Record<string, unknown>, keys: string[], error: string): void {
  if (Object.keys(value).some((key) => !keys.includes(key))) throw new Error(error);
}
function publicBaseUrl(value: unknown, providerType: EvalConfig['providerType']): string {
  if (typeof value !== 'string') throw new Error('EVAL_PROVIDER_URL_INVALID');
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('EVAL_PROVIDER_URL_INVALID'); }
  const allowed = providerType === 'anthropic-messages' ? ['api.anthropic.com', 'opencode.ai'] : ['api.openai.com'];
  if (url.protocol !== 'https:' || url.username || url.password || !allowed.includes(url.hostname) || url.port || url.search || url.hash) {
    throw new Error('EVAL_PROVIDER_URL_INVALID');
  }
  return value.replace(/\/+$/, '');
}
function modelId(id: string, env: NodeJS.ProcessEnv): string {
  const model = id.endsWith(':MODEL_NAME') ? env.MODEL_NAME : id.split(':').slice(2).join(':');
  if (!model || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,100}$/.test(model) || /mock|fake|echo/i.test(model)) {
    throw new Error('EVAL_MODEL_INVALID');
  }
  return id.replace(/:MODEL_NAME$/, `:${model}`);
}

export function validateEvalConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): EvalConfig {
  const config = object(raw, 'EVAL_CONFIG_INVALID');
  onlyKeys(config, ['description', 'prompts', 'providers', 'tests'], 'EVAL_CONFIG_UNSAFE_FIELD');
  const prompts = config.prompts;
  if (!Array.isArray(prompts) || prompts.length !== 1 || typeof prompts[0] !== 'string' ||
    !prompts[0].trim() || prompts[0].includes('file://') || prompts[0].includes('exec:')) throw new Error('EVAL_PROMPT_INVALID');
  if (!Array.isArray(config.providers) || config.providers.length !== 1) throw new Error('EVAL_PROVIDER_COUNT_INVALID');
  const provider = object(config.providers[0], 'EVAL_PROVIDER_INVALID');
  onlyKeys(provider, ['id', 'config'], 'EVAL_PROVIDER_UNSAFE_FIELD');
  if (typeof provider.id !== 'string' || !/^(?:anthropic:messages|openai:chat):[a-zA-Z0-9][a-zA-Z0-9._/-]{0,100}$/.test(provider.id)) {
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
  const baseUrl = configOptions.apiBaseUrl ?? (providerType === 'anthropic-messages' ? env.MODEL_BASE_URL ?? env.ANTHROPIC_BASE_URL : env.OPENAI_API_BASE_URL);
  const key = providerType === 'anthropic-messages' ? env.MODEL_API_KEY ?? env.ANTHROPIC_API_KEY : env.OPENAI_API_KEY;
  if (!key) throw new Error('EVAL_PROVIDER_CREDENTIAL_MISSING');
  const childEnv: NodeJS.ProcessEnv = { ...env, PROMPTFOO_CACHE_ENABLED: 'false', FORCE_COLOR: '0' };
  childEnv.PROMPTFOO_DISABLE_TELEMETRY = '1';
  childEnv.DO_NOT_TRACK = '1';
  let resolvedProviderConfig = { ...configOptions };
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
    onlyKeys(metadata, ['crewosCase'], 'EVAL_CASE_CATEGORY_INVALID');
    if (typeof metadata.crewosCase !== 'string' || !categories.has(metadata.crewosCase)) throw new Error('EVAL_CASE_CATEGORY_INVALID');
    const vars = object(test.vars ?? {}, 'EVAL_CASE_VARS_INVALID');
    if (Object.values(vars).some((value) => !['string', 'number', 'boolean'].includes(typeof value))) throw new Error('EVAL_CASE_VARS_INVALID');
    if (!Array.isArray(test.assert) || !test.assert.length) throw new Error('EVAL_ASSERTIONS_MISSING');
    for (const item of test.assert) {
      const assertion = object(item, 'EVAL_ASSERTION_INVALID');
      onlyKeys(assertion, ['type', 'value'], 'EVAL_ASSERTION_UNSAFE_FIELD');
      if (typeof assertion.type !== 'string' || !assertionTypes.has(assertion.type) ||
        (assertion.type !== 'is-json' && typeof assertion.value !== 'string')) throw new Error('EVAL_ASSERTION_INVALID');
    }
    cases.push({ description: test.description, category: metadata.crewosCase });
  }
  if ([...categories].some((category) => !cases.some((item) => item.category === category))) throw new Error('EVAL_CASE_COVERAGE_MISSING');
  const resolved = { ...config, providers: [{ id: providerId, config: resolvedProviderConfig }] };
  return { resolved, providerId, providerType, cases, childEnv };
}

export function validatePromptfooOutput(raw: unknown, expected: EvalConfig): { total: number; passed: number; cached: 0 } {
  const file = object(raw, 'EVAL_OUTPUT_INVALID');
  const result = object(file.results, 'EVAL_OUTPUT_INVALID');
  const stats = object(result.stats, 'EVAL_OUTPUT_INVALID');
  if (result.version !== 3 || !Array.isArray(result.results) || result.results.length !== expected.cases.length ||
    stats.successes !== expected.cases.length || stats.failures !== 0 || stats.errors !== 0 ||
    (stats.cacheHits !== undefined && stats.cacheHits !== 0)) throw new Error('EVAL_NOT_ALL_PASS');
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
      row.success !== true || row.error || !Number.isFinite(row.score) ||
      !row.response || typeof row.response !== 'object' ||
      typeof (row.response as { output?: unknown }).output !== 'string' ||
      !(row.response as { output: string }).output.trim()) throw new Error('EVAL_NOT_ALL_PASS');
    seen.add(index as number);
  }
  return { total: expected.cases.length, passed: expected.cases.length, cached: 0 };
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
  const age = Date.now() - Date.parse(report.evaluatedAt);
  if (!Number.isFinite(age) || age < -300_000 || (requireFresh && age > reportAgeMs)) throw new Error('EVAL_REPORT_EXPIRED');
  if (report.source !== 'crewpack-eval' || report.schemaVersion !== 1 || report.toolVersion !== promptfooVersion ||
    report.total < 5 || report.passed !== report.total || report.failures !== 0 || report.errors !== 0 || report.cached !== 0 ||
    !Array.isArray(report.cases) || report.cases.length !== report.total ||
    !/^[0-9a-f]{64}$/.test(report.packHash) || !/^[0-9a-f]{64}$/.test(report.configHash) ||
    !/^[0-9a-f]{64}$/.test(report.outputHash) ||
    !['anthropic-messages', 'openai-chat'].includes(report.providerType) || typeof report.providerId !== 'string' ||
    !report.providerId.startsWith(report.providerType === 'anthropic-messages' ? 'anthropic:messages:' : 'openai:chat:') ||
    report.cases.some((item) => !item || typeof item.description !== 'string' || !item.description || !categories.has(item.category)) ||
    [...categories].some((category) => !report.cases.some((item) => item.category === category))) throw new Error('EVAL_REPORT_INVALID');
}

export async function evalCrewPack(packDir: string, host: HostEnvironment, reportPath: string): Promise<EvalResult> {
  const pack = await loadCrewPack(packDir);
  const destination = path.resolve(reportPath);
  if (destination === pack.dir || destination.startsWith(`${pack.dir}${path.sep}`)) throw new Error('EVAL_REPORT_INSIDE_PACK');
  try { await lstat(destination); throw new Error('EVAL_REPORT_ALREADY_EXISTS'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const assets = await validatePackAssets(pack);
  const execution = doctorCheckExecution(pack);
  const environment = doctorCheckEnv(pack.manifest.environmentContract, host);
  if (!assets.ok || !execution.ok || !environment.ok) throw new Error(`EVAL_DOCTOR_FAILED: ${[...assets.issues, ...execution.issues, ...environment.issues].join('; ')}`);
  const files = await collectPackFiles(pack.dir);
  const configFile = files.find((file) => file.path === 'evals/promptfooconfig.yaml');
  if (!configFile) throw new Error('EVAL_CONFIG_MISSING');
  const configHash = configFile.sha256;
  const packHash = packContentHash(files);
  const parsed = validateEvalConfig(YAML.parse(Buffer.from(configFile.bytes).toString('utf8')));
  const packagePath = path.resolve(path.dirname(createRequire(import.meta.url).resolve('promptfoo')), '../../package.json');
  const packageInfo = JSON.parse(await readFile(packagePath, 'utf8')) as { version: string; bin: { promptfoo: string } };
  if (packageInfo.version !== promptfooVersion) throw new Error('EVAL_TOOL_VERSION_MISMATCH');
  const temp = await mkdtemp(path.join(tmpdir(), 'crewos-promptfoo-'));
  try {
    const resolvedPath = path.join(temp, 'config.yaml');
    const outputPath = path.join(temp, 'results.json');
    await writeFile(resolvedPath, YAML.stringify(parsed.resolved), { mode: 0o600 });
    let exitCode = 0;
    try {
      await run(process.execPath, [path.join(path.dirname(packagePath), packageInfo.bin.promptfoo), 'eval', '-c', resolvedPath,
        '-o', outputPath, '--no-cache', '--no-share', '--safe-mode', '--no-progress-bar', '--no-table', '--max-concurrency', '1'],
      { cwd: pack.dir, env: { ...parsed.childEnv, PROMPTFOO_CONFIG_DIR: path.join(temp, 'state') }, timeout: 300_000, maxBuffer: 1_000_000 });
    } catch (error) {
      exitCode = typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : -1;
    }
    let output: Buffer;
    try { output = await readFile(outputPath); } catch { throw new Error(`PROMPTFOO_EVAL_EXIT_${exitCode}`); }
    if (output.length > 5_000_000) throw new Error('EVAL_OUTPUT_SIZE_LIMIT');
    const result = validatePromptfooOutput(JSON.parse(output.toString('utf8')) as unknown, parsed);
    if (exitCode !== 0) throw new Error(`PROMPTFOO_EVAL_EXIT_${exitCode}`);
    const report = await sign({ schemaVersion: 1, source: 'crewpack-eval', toolVersion: promptfooVersion,
      packId: pack.manifest.id, packVersion: pack.manifest.version, packHash, configHash,
      providerId: parsed.providerId, providerType: parsed.providerType, cases: parsed.cases,
      total: result.total, passed: result.passed, failures: 0, errors: 0, cached: 0,
      evaluatedAt: new Date().toISOString(), outputHash: sha256(output) });
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    return { reportPath: destination, packHash, providerId: parsed.providerId, passed: result.passed };
  } finally { await rm(temp, { recursive: true, force: true }); }
}
