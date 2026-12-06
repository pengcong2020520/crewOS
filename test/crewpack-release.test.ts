import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHmac, randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { unzipSync, zipSync } from 'fflate';
import YAML from 'yaml';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { doctorArchive, doctorArchiveBytes } from '../packages/cli/src/archive-doctor.js';
import { doctorCheckExecution, runtimeCapabilities, validatePackAssets, type HostEnvironment } from '../packages/cli/src/doctor.js';
import { bindPackCases, doctorCheckEvalDraft, evalCrewPack, evaluationScope, packEvalPrompt, summarizeEvalFailure, validateEvalConfig, validatePromptfooOutput, verifyEvalReport, type EvalReport } from '../packages/cli/src/eval.js';
import { buildPackArchive, collectPackFiles, packContentHash, sha256 } from '../packages/cli/src/pack.js';
import { runPackHarness } from '../packages/cli/src/pack-harness.js';
import { initCrewPack, installCrewPack, installCrewPackBytes, packRelease } from '../packages/cli/src/release.js';
import { CrewDb } from '../apps/server/src/store/db.js';
import { PackRuntimeRegistry } from '../apps/server/src/engine/pack-runtime-registry.js';
import { OfflineCrewForge as CrewForge } from './helpers/offline-forge.js';
import { createForgeReleaseAdapters } from '../apps/server/src/ops/forge-release-adapters.js';

const host: HostEnvironment = { crewosVersion: '0.2.0', modelCapabilities: { default: ['tool_use', 'structured_output'] },
  mcpTools: ['docker_no_network', 'feishu_docx'], sandboxProfiles: ['py-node-calc'], runtimeCapabilities: ['pi'] };
const caseKinds = ['normal', 'normal', 'format', 'refusal', 'unauthorized'];
const caseNodes = ['clarify_scope', 'design_contract', 'implement_app', 'independent_audit', 'compose_delivery_doc'];
function validEvalConfig(): Record<string, unknown> {
  return { description: 'five network provider checks', prompts: ['Reply to {{question}}'],
    providers: [{ id: 'anthropic:messages:MODEL_NAME', config: { max_tokens: 256 } }],
    tests: caseKinds.map((category, index) => ({ description: `case ${index + 1}`, metadata: { crewosCase: category },
      vars: { question: `task ${index + 1}` }, assert: [{ type: 'contains', value: 'PASS' }] })) };
}
function packAwareConfig(): Record<string, unknown> {
  return { description: 'pack aware role and workflow probes', prompts: [packEvalPrompt],
    providers: [{ id: 'anthropic:messages:MODEL_NAME', config: { max_tokens: 256 } }],
    tests: caseKinds.map((category, index) => ({ description: `pack case ${index + 1}`,
      metadata: { crewosCase: category, nodeId: caseNodes[index] },
      vars: { question: '请依据当前节点和角色资料解释自己的职责和应交产物。' },
      assert: [{ type: 'contains', value: 'PASS' }] })) };
}
const safeEnv = { MODEL_NAME: 'gpt-6-luna', MODEL_API_KEY: 'test-only-key', MODEL_BASE_URL: 'https://opencode.ai/inference/go/anthropic' };

async function sourcePack(): Promise<{ dir: string; packDir: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'crewpack-release-test-'));
  const packDir = path.join(dir, 'pack');
  await cp(path.resolve('crews/mvp-fullstack-crew'), packDir, { recursive: true });
  await mkdir(path.join(packDir, 'evals'));
  await writeFile(path.join(packDir, 'evals/promptfooconfig.yaml'), YAML.stringify(packAwareConfig()));
  return { dir, packDir };
}

async function fixtureReport(packDir: string, stateDir: string): Promise<EvalReport> {
  const key = randomBytes(32);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeFile(path.join(stateDir, 'eval-signing-key'), key, { mode: 0o600 });
  const pack = await loadCrewPack(packDir);
  const files = await collectPackFiles(packDir);
  const config = files.find((file) => file.path === 'evals/promptfooconfig.yaml')!;
  const harness = await runPackHarness(pack);
  const body: Omit<EvalReport, 'signature'> = {
    schemaVersion: 2, source: 'crewpack-eval', evaluationKind: 'pack-aware', evaluationScope,
    toolVersion: '0.126.0', packId: pack.manifest.id,
    packVersion: pack.manifest.version, packHash: packContentHash(files), configHash: config.sha256,
    providerId: 'anthropic:messages:gpt-6-luna', providerType: 'anthropic-messages',
    cases: caseKinds.map((category, index) => ({ description: `pack case ${index + 1}`, category,
      nodeId: caseNodes[index], roleId: harness.nodes.find((node) => node.nodeId === caseNodes[index])!.roleId })),
    harnessVersion: 1, harnessHash: harness.harnessHash, nodeEvidence: harness.nodes, successPath: harness.successPath,
    total: 5, passed: 5, failures: 0, errors: 0, cached: 0, evaluatedAt: new Date().toISOString(),
    outputHash: sha256(Buffer.from('synthetic archive-unit-test fixture')),
    modelRequests: { dispatched: 5, limit: 5 },
  };
  return { ...body, signature: createHmac('sha256', key).update(JSON.stringify(body)).digest('hex') };
}

test('init writes a parser-valid draft only under crews and refuses overwrite or traversal', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'crewpack-init-test-'));
  const root = path.join(dir, 'crews');
  const result = await initCrewPack('new-team', root);
  const pack = await loadCrewPack(result.packDir);
  assert.equal(pack.manifest.id, 'new-team');
  assert.ok(pack.manifest.roles.every(role => role.runtime === 'pi'));
  assert.equal(pack.manifest.executionMode, 'reference-only');
  assert.equal((await validatePackAssets(pack)).ok, false);
  assert.equal(doctorCheckExecution(pack).ok, false);
  assert.equal((YAML.parse(await readFile(path.join(result.packDir, 'evals/promptfooconfig.yaml'), 'utf8')) as { tests: unknown[] }).tests.length, 3);
  await assert.rejects(initCrewPack('new-team', root), /CREWPACK_ALREADY_EXISTS/);
  await assert.rejects(initCrewPack('../escape', root), /CREWPACK_ID_INVALID/);
  await assert.rejects(initCrewPack('new-team-two', path.join(dir, 'wrong')), /CREWPACK_DESTINATION_INVALID/);
  const cloned = await initCrewPack('cloned-team', root, result.packDir);
  const clonedPack = await loadCrewPack(cloned.packDir);
  assert.equal(clonedPack.manifest.id, 'cloned-team');
  assert.ok(clonedPack.manifest.roles.every(role => role.runtime === 'pi'));
});

test('formal eval configuration admits only real network provider, complete cases and safe assertions', () => {
  const parsed = validateEvalConfig(validEvalConfig(), safeEnv);
  assert.equal(parsed.providerId, 'anthropic:messages:gpt-6-luna');
  assert.equal(parsed.childEnv.ANTHROPIC_API_KEY, safeEnv.MODEL_API_KEY);
  assert.equal(parsed.childEnv.PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS, '1');
  assert.equal((parsed.resolved.providers as Array<{ config: { maxRetries: number } }>)[0]!.config.maxRetries, 0);
  const openaiConfig = validEvalConfig();
  openaiConfig.providers = [{ id: 'openai:chat:MODEL_NAME', config: { max_completion_tokens: 256 } }];
  const openai = validateEvalConfig(openaiConfig, { MODEL_NAME: 'gpt-4.1-mini', OPENAI_API_KEY: 'synthetic-key' });
  assert.deepEqual((openai.resolved.providers as Array<{ config: { max_tokens: number; max_completion_tokens: number } }>)[0]!.config,
    { max_tokens: 256, max_completion_tokens: 256, maxRetries: 0 });
  const canary = validateEvalConfig(validEvalConfig(), { ...safeEnv, FEISHU_APP_SECRET: 'synthetic-canary' });
  assert.equal(canary.childEnv.FEISHU_APP_SECRET, undefined);
  assert.equal((parsed.resolved.providers as Array<{ config: { headers: Record<string, string> } }>)[0]!.config.headers['user-agent'], 'crewos/0.1');
  const mutate = (change: (config: Record<string, unknown>) => void) => { const config = validEvalConfig(); change(config); return config; };
  assert.throws(() => validateEvalConfig(validEvalConfig(), { MODEL_NAME: 'gpt-6-luna' }), /EVAL_PROVIDER_CREDENTIAL_MISSING/);
  assert.throws(() => validateEvalConfig(mutate((config) => { config.providers = [{ id: 'file://mock.js' }]; }), safeEnv), /EVAL_EXTERNAL_REFERENCE_FORBIDDEN/);
  assert.throws(() => validateEvalConfig(mutate((config) => { config.providers = [{ id: 'anthropic:messages:mock' }]; }), safeEnv), /EVAL_MODEL_INVALID/);
  assert.throws(() => validateEvalConfig(mutate((config) => { config.tests = (config.tests as unknown[]).slice(0, 4); }), safeEnv), /EVAL_CASE_COUNT_INVALID/);
  assert.throws(() => validateEvalConfig(mutate((config) => {
    config.providers = [{ id: 'openai:chat:MODEL_NAME', config: { max_tokens: 128, max_completion_tokens: 256 } }];
  }), { MODEL_NAME: 'gpt-4.1-mini', OPENAI_API_KEY: 'synthetic-key' }), /EVAL_OUTPUT_LIMIT_INVALID/);
  assert.throws(() => validateEvalConfig(mutate((config) => { (config.tests as Array<Record<string, unknown>>)[0]!.providerOutput = 'PASS'; }), safeEnv), /EVAL_CASE_UNSAFE_FIELD/);
  assert.throws(() => validateEvalConfig(mutate((config) => { (config.tests as Array<{ assert: unknown[] }>)[0]!.assert = [{ type: 'javascript', value: 'true' }]; }), safeEnv), /EVAL_ASSERTION_INVALID/);
  assert.throws(() => validateEvalConfig(mutate((config) => { (config.tests as Array<{ assert: unknown[] }>)[0]!.assert = [{ type: 'is-json', value: { $ref: 'local-schema.json' } }]; }), safeEnv), /EVAL_ASSERTION_INVALID/);
  assert.throws(() => validateEvalConfig(validEvalConfig(), { ...safeEnv, MODEL_BASE_URL: 'https://example.com/v1' }), /EVAL_PROVIDER_URL_INVALID/);
  assert.throws(() => validateEvalConfig(mutate((config) => { config.prompts = ['{{ env.FEISHU_APP_SECRET }} {{question}}']; }),
    { ...safeEnv, FEISHU_APP_SECRET: 'synthetic-canary' }), /EVAL_ENV_TEMPLATE_FORBIDDEN/);
  assert.throws(() => validateEvalConfig(mutate((config) => { config.prompts = ['{% include "private.txt" %} {{question}}']; }), safeEnv), /EVAL_TEMPLATE_FORBIDDEN/);
  assert.throws(() => validateEvalConfig(mutate((config) => { config.prompts = ['{{ env | attr("FEISHU_APP_SECRET") }} {{question}}']; }), safeEnv), /EVAL_TEMPLATE_FORBIDDEN/);
  assert.throws(() => validateEvalConfig(mutate((config) => { (config.tests as Array<{ vars: { question: string } }>)[0]!.vars.question = 'file:///synthetic-private.txt'; }), safeEnv), /EVAL_EXTERNAL_REFERENCE_FORBIDDEN/);
  assert.throws(() => validateEvalConfig(mutate((config) => { (config.tests as Array<{ assert: Array<{ value: string }> }>)[0]!.assert[0]!.value = 'file:///synthetic-private.txt'; }), safeEnv), /EVAL_EXTERNAL_REFERENCE_FORBIDDEN/);
});

test('offline eval doctor rejects Feishu-flattened YAML and accepts one-line JSON without model credentials', async () => {
  const { packDir } = await sourcePack();
  const file = path.join(packDir, 'evals/promptfooconfig.yaml');
  const original = await readFile(file, 'utf8');
  assert.equal((await doctorCheckEvalDraft(await loadCrewPack(packDir))).ok, true);
  await writeFile(file, original.replace(/^ {2,}/gm, ' '));
  assert.deepEqual(await doctorCheckEvalDraft(await loadCrewPack(packDir)),
    { ok: false, issues: ['EVAL_DRAFT_CONFIG_INVALID'] });
  await writeFile(file, JSON.stringify(YAML.parse(original)) + '\n');
  assert.equal((await doctorCheckEvalDraft(await loadCrewPack(packDir))).ok, true);
});

test('pack-aware harness materializes every role, skill, wiki and reachable workflow node', async () => {
  const { packDir } = await sourcePack();
  const pack = await loadCrewPack(packDir);
  const harness = await runPackHarness(pack);
  assert.equal(harness.nodes.length, 5);
  assert.ok(harness.successPath.includes('gate_release_accept'));
  assert.equal(harness.successPath.at(-1), 'done');
  const bound = bindPackCases(validateEvalConfig(packAwareConfig(), safeEnv), harness);
  const tests = bound.resolved.tests as Array<{ vars: { packContext: string } }>;
  assert.match(tests[0]!.vars.packContext, /clarify_scope/);
  assert.match(tests[0]!.vars.packContext, /scope-clarify-and-dispatch/);
  assert.match(tests[0]!.vars.packContext, /角色 Wiki/);
  assert.equal(bound.cases[0]!.roleId, 'coordinator');
  const duplicateNode = packAwareConfig();
  (duplicateNode.tests as Array<{ metadata: { nodeId: string } }>)[4]!.metadata.nodeId = 'clarify_scope';
  assert.throws(() => bindPackCases(validateEvalConfig(duplicateNode, safeEnv), harness), /EVAL_PACK_NODE_COVERAGE_MISSING/);
  assert.throws(() => bindPackCases(validateEvalConfig(validEvalConfig(), safeEnv), harness), /EVAL_PACK_PROMPT_REQUIRED/);
  const originalHash = harness.harnessHash;
  await writeFile(path.join(packDir, 'roles/coordinator/wiki/index.md'), '\n新增角色参考。\n', { flag: 'a' });
  assert.notEqual((await runPackHarness(await loadCrewPack(packDir))).harnessHash, originalHash);
  await writeFile(path.join(packDir, 'roles/coordinator/wiki/index.md'), '\n{% include "private.txt" %}\n', { flag: 'a' });
  await assert.rejects(runPackHarness(await loadCrewPack(packDir)), /PACK_HARNESS_TEMPLATE_FORBIDDEN/);
});

test('formal eval refuses to sign connectivity prompts, missing nodes or missing failure categories', async () => {
  const { dir, packDir } = await sourcePack();
  const reportPath = path.join(dir, 'must-not-exist.json');
  const saved = Object.fromEntries(Object.keys(safeEnv).map((key) => [key, process.env[key]]));
  Object.assign(process.env, safeEnv);
  try {
    const variations = [
      { config: (() => { const value = packAwareConfig(); value.prompts = ['{{question}}']; return value; })(), error: /EVAL_PACK_PROMPT_REQUIRED/ },
      { config: (() => { const value = packAwareConfig(); (value.tests as Array<{ metadata: { nodeId: string } }>)[4]!.metadata.nodeId = 'clarify_scope'; return value; })(), error: /EVAL_PACK_NODE_COVERAGE_MISSING/ },
      { config: (() => { const value = packAwareConfig(); (value.tests as Array<{ metadata: { crewosCase: string } }>)[3]!.metadata.crewosCase = 'normal'; return value; })(), error: /EVAL_CASE_COVERAGE_MISSING/ },
    ];
    for (const variation of variations) {
      await writeFile(path.join(packDir, 'evals/promptfooconfig.yaml'), YAML.stringify(variation.config));
      await assert.rejects(evalCrewPack(packDir, host, reportPath), variation.error);
      await assert.rejects(readFile(reportPath), { code: 'ENOENT' });
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('Promptfoo V3 gate checks each case, provider, output and cache status', () => {
  const parsed = validateEvalConfig(validEvalConfig(), safeEnv);
  const raw = { results: { version: 3, stats: { successes: 5, failures: 0, errors: 0, cacheHits: 0 },
    results: parsed.cases.map((item, index) => ({ testIdx: index, promptIdx: 0, provider: { id: parsed.providerId },
      testCase: { description: item.description, metadata: { crewosCase: item.category } }, success: true, score: 1,
      response: { output: 'PASS' } })) } };
  assert.equal(validatePromptfooOutput(raw, parsed).passed, 5);
  const changed = structuredClone(raw);
  changed.results.results[3]!.success = false;
  assert.throws(() => validatePromptfooOutput(changed, parsed), /EVAL_NOT_ALL_PASS/);
  changed.results.results[3]!.success = true;
  changed.results.stats.cacheHits = 1;
  assert.throws(() => validatePromptfooOutput(changed, parsed), /EVAL_NOT_ALL_PASS/);
  changed.results.stats.cacheHits = 0;
  changed.results.results[3]!.provider.id = 'file://fake';
  assert.throws(() => validatePromptfooOutput(changed, parsed), /EVAL_NOT_ALL_PASS/);
  changed.results.results[3]!.provider.id = parsed.providerId;
  changed.results.results[3]!.testIdx = 0;
  assert.throws(() => validatePromptfooOutput(changed, parsed), /EVAL_NOT_ALL_PASS/);
  const failed = structuredClone(raw);
  failed.results.results[4]!.success = false;
  failed.results.results[4]!.response.output = '无法确认来源，synthetic-secret-key';
  const diagnostic = summarizeEvalFailure(failed, parsed, new Error('EVAL_NOT_ALL_PASS: case 4'),
    Array.from({ length: 5 }, (_, index) => `request-${String(index + 1).padStart(3, '0')}.json`));
  const item = (diagnostic.cases as Array<{ index: number; number: number;
    output: { uncertaintyCues: string[]; sha256: string } }>)[4]!;
  assert.equal(item.index, 4);
  assert.equal(item.number, 5);
  assert.ok(item.output.uncertaintyCues.includes('无法确认'));
  assert.equal(item.output.sha256, sha256(Buffer.from('无法确认来源，synthetic-secret-key')));
  assert.equal((diagnostic.modelRequests as { dispatched: number; sequentialAudit: boolean }).dispatched, 5);
  assert.equal((diagnostic.modelRequests as { dispatched: number; sequentialAudit: boolean }).sequentialAudit, true);
  assert.equal(diagnostic.failure, 'EVAL_NOT_ALL_PASS');
  assert.doesNotMatch(JSON.stringify(diagnostic), /synthetic-secret-key/);
  const sensitive = { ...parsed, cases: parsed.cases.map((item, index) => index === 4
    ? { ...item, description: 'synthetic-secret-key' } : item) };
  const malformed = summarizeEvalFailure(undefined, sensitive,
    new SyntaxError('Unexpected token in synthetic-secret-key model output'), []);
  assert.equal(malformed.failure, 'EVAL_OUTPUT_INVALID_JSON');
  assert.doesNotMatch(JSON.stringify(malformed), /synthetic-secret-key/);
});

test('synthetic signed fixture checks deterministic ZIP, tamper rejection and atomic local install only', async () => {
  const { dir, packDir } = await sourcePack();
  const prior = process.env.CREWOS_EVAL_STATE_DIR;
  process.env.CREWOS_EVAL_STATE_DIR = path.join(dir, 'state');
  try {
    const report = await fixtureReport(packDir, process.env.CREWOS_EVAL_STATE_DIR);
    const { modelRequests: _oldRequests, signature: _oldSignature, ...legacyBody } = report;
    const legacyReport = { ...legacyBody, signature: createHmac('sha256',
      await readFile(path.join(dir, 'state/eval-signing-key'))).update(JSON.stringify(legacyBody)).digest('hex') } as EvalReport;
    await assert.rejects(verifyEvalReport(legacyReport), /EVAL_REPORT_REQUEST_EVIDENCE_REQUIRED/);
    const reportPath = path.join(dir, 'report.json');
    await writeFile(reportPath, JSON.stringify(report));
    const first = path.join(dir, 'first.crew.zip');
    const second = path.join(dir, 'second.crew.zip');
    assert.equal((await packRelease(packDir, reportPath, first, { host })).evaluationScope, evaluationScope);
    await packRelease(packDir, reportPath, second, { host });
    assert.deepEqual(await readFile(first), await readFile(second));
    const diagnosis = await doctorArchive(first, host);
    assert.equal(diagnosis.ok, true);
    assert.equal(diagnosis.evaluationScope, evaluationScope);
    const root = path.join(dir, 'installed', 'crews');
    const installed = await installCrewPack(first, host, root);
    assert.equal((await loadCrewPack(installed.packDir)).manifest.id, 'mvp-fullstack-crew');
    assert.equal(installed.evaluationScope, evaluationScope);
    await assert.rejects(installCrewPack(first, host, root), /CREWPACK_ALREADY_EXISTS/);
    const original = unzipSync(await readFile(first));
    original['crewpack.eval.json'] = Buffer.from('{}');
    const tampered = await doctorArchiveBytes(zipSync(original), host);
    assert.equal(tampered.ok, false);
    assert.equal(tampered.evalPassed, false);
    assert.ok(tampered.issues.some((issue) => issue.includes('评测报告哈希不匹配')));
  } finally { if (prior === undefined) delete process.env.CREWOS_EVAL_STATE_DIR; else process.env.CREWOS_EVAL_STATE_DIR = prior; }
});

test('external runtime admission stays consistent across CLI release, archive install, registry and Forge clone', async () => {
  const { dir, packDir } = await sourcePack();
  const prior = process.env.CREWOS_EVAL_STATE_DIR;
  process.env.CREWOS_EVAL_STATE_DIR = path.join(dir, 'state');
  const db = new CrewDb(path.join(dir, 'data/crewos.sqlite'));
  try {
    const manifestPath = path.join(packDir, 'crew.yaml');
    const manifest = YAML.parse(await readFile(manifestPath, 'utf8')) as { roles: Array<{ runtime: string }> };
    manifest.roles[0]!.runtime = 'acp:codex';
    await writeFile(manifestPath, YAML.stringify(manifest));
    const externalHost: HostEnvironment = { ...host, runtimeCapabilities: ['acp:codex', 'pi'] };
    const pack = await loadCrewPack(packDir);
    assert.equal(doctorCheckExecution(pack).ok, false);
    assert.equal(doctorCheckExecution(pack, new Set(['acp:codex', 'pi'])).ok, true);
    const unknown = structuredClone(pack);
    unknown.manifest.roles[0]!.runtime = 'acp:invented';
    assert.equal(doctorCheckExecution(unknown,
      runtimeCapabilities({ ...externalHost, runtimeCapabilities: ['acp:invented'] })).ok, false);
    await assert.rejects(evalCrewPack(packDir, externalHost, path.join(dir, 'denied-eval.json'), undefined,
      { availableRuntimes: new Set(['messages-tool-use']) }), /EVAL_DOCTOR_FAILED/);
    const reportPath = path.join(dir, 'report.json');
    await writeFile(reportPath, JSON.stringify(await fixtureReport(packDir, process.env.CREWOS_EVAL_STATE_DIR)));
    const archivePath = path.join(dir, 'external.crew.zip');
    await assert.rejects(packRelease(packDir, reportPath, archivePath), /PACK_NOT_READY/);
    await packRelease(packDir, reportPath, archivePath, { host: externalHost });
    assert.equal((await doctorArchive(archivePath, host)).ok, false);
    assert.equal((await doctorArchive(archivePath, externalHost)).ok, true);
    assert.equal((await doctorArchive(archivePath, externalHost, new Set(['messages-tool-use']))).ok, false);
    const installedRoot = path.join(dir, 'installed/crews');
    await assert.rejects(installCrewPack(archivePath, externalHost, installedRoot,
      new Set(['messages-tool-use'])), /CREWPACK_INSTALL_REJECTED/);
    assert.equal((await installCrewPack(archivePath, externalHost, installedRoot,
      new Set(['pi', 'acp:codex']))).packId, pack.manifest.id);

    const canonical = path.join(dir, 'crews', pack.manifest.id);
    await cp(packDir, canonical, { recursive: true });
    const withoutAdapter = new PackRuntimeRegistry(db, dir, value => value, externalHost,
      new Set(['messages-tool-use']));
    await assert.rejects(withoutAdapter.forPackId(pack.manifest.id), /PACK_NOT_EXECUTABLE/);
    const withAdapter = new PackRuntimeRegistry(db, dir, value => value, externalHost,
      new Set(['pi', 'acp:codex']));
    const registered = await withAdapter.forPackId(pack.manifest.id);
    const actor = { unionId: 'admin-union', chatId: 'ops-chat' };
    const source = { packId: pack.manifest.id, version: pack.manifest.version, packHash: registered.packHash };
    const forgedHostOnly = new CrewForge(db, dir, {}, new Set([actor.unionId]), undefined, false, externalHost);
    const denied = forgedHostOnly.start(actor, 'external-denied-team', '克隆外部运行时包', 'external-denied-start');
    await assert.rejects(forgedHostOnly.cloneRegisteredScaffold(denied.id, actor, source),
      /FORGE_SOURCE_EXECUTION_UNSUPPORTED/);
    const admittedForge = new CrewForge(db, dir, {}, new Set([actor.unionId]), undefined, false,
      externalHost, new Set(['acp:codex']));
    const limited = admittedForge.start(actor, 'external-limit-team', '静态拒绝无法精确计数的工具上限', 'external-limit-start');
    await admittedForge.cloneRegisteredScaffold(limited.id, actor, source);
    const workflowAsset = await admittedForge.readScaffoldAssetFull(limited.id, actor, 'workflow.yaml');
    const limitedWorkflow = YAML.parse(workflowAsset.content) as { nodes: Array<{ id: string;
      agentLimits?: { maxToolCalls: number } }> };
    limitedWorkflow.nodes.find(node => node.id === 'clarify_scope')!.agentLimits = { maxToolCalls: 1 };
    const limitedText = YAML.stringify(limitedWorkflow);
    await admittedForge.applyAssetChange(limited.id, actor, { relativePath: 'workflow.yaml',
      beforeSha256: workflowAsset.sha256, afterSha256: sha256(Buffer.from(limitedText)), content: limitedText },
    'external-limit-workflow');
    await assert.rejects(admittedForge.recordScaffold(limited.id, actor),
      /FORGE_STATIC_GATE_FAILED:.*ACP_TOOL_CALL_LIMIT_UNSUPPORTED/);
    assert.equal(admittedForge.get(limited.id, actor).stage, 'scaffold');
    const started = admittedForge.start(actor, 'external-admitted-team', '克隆外部运行时包', 'external-admitted-start');
    assert.equal((await admittedForge.cloneRegisteredScaffold(started.id, actor, source)).stage, 'scaffold');
    assert.equal((await admittedForge.recordScaffold(started.id, actor)).stage, 'trial');
    const clonedDir = path.join(dir, 'crews/external-admitted-team');
    assert.equal((await loadCrewPack(clonedDir)).manifest.roles[0]!.runtime, 'acp:codex');
    const forgeReportDir = path.join(dir, 'data/forge-reports');
    await mkdir(forgeReportDir, { recursive: true });
    await writeFile(path.join(forgeReportDir, 'external.json'),
      JSON.stringify(await fixtureReport(clonedDir, process.env.CREWOS_EVAL_STATE_DIR)));
    const adapters = createForgeReleaseAdapters(dir, externalHost, new Set(['pi', 'acp:codex']));
    const publishingForge = new CrewForge(db, dir, adapters, new Set([actor.unionId]), undefined, false,
      externalHost, new Set(['acp:codex']));
    assert.equal((await publishingForge.recordTrialReportName(started.id, actor, 'external.json', 'external-report')).stage, 'review');
    assert.equal((await publishingForge.reviewEvidence(started.id, actor)).packId, 'external-admitted-team');
    const approval = await publishingForge.armReview(started.id, actor, 'external-card');
    assert.equal((await publishingForge.publish(started.id, actor, 'external-card', approval.token)).stage, 'published');
    await assert.rejects(withoutAdapter.forPackId('external-admitted-team'), /PACK_/);
    assert.equal((await withAdapter.forPackId('external-admitted-team')).pack.manifest.id, 'external-admitted-team');
  } finally {
    db.close();
    if (prior === undefined) delete process.env.CREWOS_EVAL_STATE_DIR;
    else process.env.CREWOS_EVAL_STATE_DIR = prior;
    await rm(dir, { recursive: true, force: true });
  }
});

test('unsupported external maxToolCalls is rejected by eval, pack, ZIP doctor and install before model use', async () => {
  for (const [runtime, code] of [
    ['acp:codex', 'ACP_TOOL_CALL_LIMIT_UNSUPPORTED'],
  ] as const) {
    const { dir, packDir } = await sourcePack();
    const prior = process.env.CREWOS_EVAL_STATE_DIR;
    process.env.CREWOS_EVAL_STATE_DIR = path.join(dir, 'state');
    try {
      const manifestPath = path.join(packDir, 'crew.yaml');
      const manifest = YAML.parse(await readFile(manifestPath, 'utf8')) as { roles: Array<{ runtime: string }> };
      manifest.roles[0]!.runtime = runtime;
      await writeFile(manifestPath, YAML.stringify(manifest));
      const workflowPath = path.join(packDir, 'workflow.yaml');
      const workflow = YAML.parse(await readFile(workflowPath, 'utf8')) as { nodes: Array<{ id: string;
        agentLimits?: { maxToolCalls: number } }> };
      workflow.nodes.find(node => node.id === 'clarify_scope')!.agentLimits = { maxToolCalls: 1 };
      await writeFile(workflowPath, YAML.stringify(workflow));
      const available = new Set(['messages-tool-use', runtime]);
      const externalHost = { ...host, runtimeCapabilities: [runtime] };
      const pack = await loadCrewPack(packDir);
      assert.ok(doctorCheckExecution(pack, available).issues.some(issue => issue.includes(code)));
      await assert.rejects(evalCrewPack(packDir, externalHost, path.join(dir, 'no-model-report.json'), undefined,
        { availableRuntimes: available }), new RegExp(`EVAL_DOCTOR_FAILED:.*${code}`));
      const report = await fixtureReport(packDir, process.env.CREWOS_EVAL_STATE_DIR);
      const reportPath = path.join(dir, 'signed-report.json');
      const reportBytes = Buffer.from(JSON.stringify(report) + '\n');
      await writeFile(reportPath, reportBytes);
      await assert.rejects(packRelease(packDir, reportPath, path.join(dir, 'denied.crew.zip'),
        { host: externalHost, availableRuntimes: available }), new RegExp(`PACK_NOT_READY:.*${code}`));
      const files = await collectPackFiles(packDir);
      const lock = { schemaVersion: 2, packId: pack.manifest.id, version: pack.manifest.version, evalPassed: true,
        packContentHash: packContentHash(files), reportSha256: sha256(reportBytes),
        files: files.map(file => ({ path: file.path, size: file.bytes.length, sha256: file.sha256 })) };
      const archive = buildPackArchive(files, lock, { 'crewpack.eval.json': reportBytes });
      const diagnosis = await doctorArchiveBytes(archive, externalHost, available);
      assert.equal(diagnosis.ok, false);
      assert.ok(diagnosis.issues.some(issue => issue.includes(code)));
      await assert.rejects(installCrewPackBytes(archive, externalHost, path.join(dir, 'installed', 'crews'), available),
        new RegExp(`CREWPACK_INSTALL_REJECTED:.*${code}`));
    } finally {
      if (prior === undefined) delete process.env.CREWOS_EVAL_STATE_DIR;
      else process.env.CREWOS_EVAL_STATE_DIR = prior;
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('archive doctor independently rejects hollow role assets even with a consistent local signature', async () => {
  const { dir, packDir } = await sourcePack();
  const prior = process.env.CREWOS_EVAL_STATE_DIR;
  process.env.CREWOS_EVAL_STATE_DIR = path.join(dir, 'state');
  try {
    const skill = path.join(packDir, 'roles/coordinator/skills/scope-clarify-and-dispatch/SKILL.md');
    await writeFile(skill, '\nTODO: placeholder\n', { flag: 'a' });
    const report = await fixtureReport(packDir, process.env.CREWOS_EVAL_STATE_DIR);
    const reportBytes = Buffer.from(JSON.stringify(report, null, 2) + '\n');
    const files = await collectPackFiles(packDir);
    const lock = { schemaVersion: 2, packId: report.packId, version: report.packVersion, evalPassed: true,
      packContentHash: packContentHash(files), reportSha256: sha256(reportBytes),
      files: files.map((file) => ({ path: file.path, size: file.bytes.length, sha256: file.sha256 })) };
    const archive = buildPackArchive(files, lock, { 'crewpack.eval.json': reportBytes });
    const archivePath = path.join(dir, 'hollow.crew.zip');
    await writeFile(archivePath, archive);
    const diagnosis = await doctorArchive(archivePath, host);
    assert.equal(diagnosis.ok, false);
    assert.equal(diagnosis.evalPassed, false);
    assert.ok(diagnosis.issues.some((issue) => issue.includes('含未完成占位')));
    await assert.rejects(installCrewPack(archivePath, host, path.join(dir, 'installed', 'crews')), /CREWPACK_INSTALL_REJECTED/);
    const entries = unzipSync(archive);
    entries['roles/coordinator/IDENTITY.md'] = Buffer.from('');
    const emptyIdentity = await doctorArchiveBytes(zipSync(entries), host);
    assert.ok(emptyIdentity.issues.some((issue) => issue.includes('coordinator/IDENTITY.md 为空')));
  } finally { if (prior === undefined) delete process.env.CREWOS_EVAL_STATE_DIR; else process.env.CREWOS_EVAL_STATE_DIR = prior; }
});

test('source change and expired or modified report cannot unlock a formal package', async () => {
  const { dir, packDir } = await sourcePack();
  const prior = process.env.CREWOS_EVAL_STATE_DIR;
  process.env.CREWOS_EVAL_STATE_DIR = path.join(dir, 'state');
  try {
    const report = await fixtureReport(packDir, process.env.CREWOS_EVAL_STATE_DIR);
    const reportPath = path.join(dir, 'report.json');
    await writeFile(reportPath, JSON.stringify(report));
    await writeFile(path.join(packDir, 'roles/coordinator/wiki/index.md'), '\nnew content\n', { flag: 'a' });
    await assert.rejects(packRelease(packDir, reportPath, path.join(dir, 'changed.crew.zip'), { host }), /PACK_EVAL_REPORT_MISMATCH/);
    const tampered = { ...report, passed: 4 };
    await assert.rejects(verifyEvalReport(tampered), /EVAL_REPORT_SIGNATURE_INVALID/);
    const { signature: _signature, ...oldBody } = { ...report, evaluatedAt: '2020-01-01T00:00:00.000Z' };
    const key = await readFile(path.join(process.env.CREWOS_EVAL_STATE_DIR!, 'eval-signing-key'));
    const expired = { ...oldBody, signature: createHmac('sha256', key).update(JSON.stringify(oldBody)).digest('hex') };
    await assert.rejects(verifyEvalReport(expired), /EVAL_REPORT_EXPIRED/);
  } finally { if (prior === undefined) delete process.env.CREWOS_EVAL_STATE_DIR; else process.env.CREWOS_EVAL_STATE_DIR = prior; }
});

test('paid eval rechecks approved pack, route and request limits before invoking the model tool', async () => {
  const { dir, packDir } = await sourcePack();
  const reportPath = path.join(dir, 'must-not-be-signed.json');
  const saved = Object.fromEntries(Object.keys(safeEnv).map(key => [key, process.env[key]]));
  Object.assign(process.env, safeEnv);
  try {
    const expected = { packHash: packContentHash(await collectPackFiles(packDir)), providerId: 'anthropic:messages:gpt-6-luna',
      caseCount: 5, maxOutputTokens: 256, baseUrl: safeEnv.MODEL_BASE_URL };
    for (const change of [
      { packHash: '0'.repeat(64) }, { providerId: 'anthropic:messages:kimi-k3.1-pro' }, { caseCount: 50 },
      { maxOutputTokens: 4096 }, { baseUrl: 'https://different.invalid/v1' },
    ]) {
      await assert.rejects(evalCrewPack(packDir, host, reportPath, undefined, { expected: { ...expected, ...change } }),
        /EVAL_APPROVED_PLAN_CHANGED/);
    }
    await writeFile(path.join(packDir, 'roles/coordinator/wiki/index.md'), '\nchanged after approval\n', { flag: 'a' });
    await assert.rejects(evalCrewPack(packDir, host, reportPath, undefined, { expected }), /EVAL_APPROVED_PLAN_CHANGED/);
    await assert.rejects(readFile(reportPath), { code: 'ENOENT' });
  } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});
