import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHmac, randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { unzipSync, zipSync } from 'fflate';
import YAML from 'yaml';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { doctorArchive, doctorArchiveBytes } from '../packages/cli/src/archive-doctor.js';
import { doctorCheckExecution, validatePackAssets, type HostEnvironment } from '../packages/cli/src/doctor.js';
import { validateEvalConfig, validatePromptfooOutput, verifyEvalReport, type EvalReport } from '../packages/cli/src/eval.js';
import { collectPackFiles, packContentHash, sha256 } from '../packages/cli/src/pack.js';
import { initCrewPack, installCrewPack, packRelease } from '../packages/cli/src/release.js';

const host: HostEnvironment = { crewosVersion: '0.2.0', modelCapabilities: { default: ['tool_use', 'structured_output'] },
  mcpTools: ['docker_no_network', 'feishu_docx'], sandboxProfiles: ['py-node-calc'] };
const caseKinds = ['normal', 'normal', 'format', 'refusal', 'unauthorized'];
function validEvalConfig(): Record<string, unknown> {
  return { description: 'five network provider checks', prompts: ['Reply to {{question}}'],
    providers: [{ id: 'anthropic:messages:MODEL_NAME', config: { max_tokens: 256 } }],
    tests: caseKinds.map((category, index) => ({ description: `case ${index + 1}`, metadata: { crewosCase: category },
      vars: { question: `task ${index + 1}` }, assert: [{ type: 'contains', value: 'PASS' }] })) };
}
const safeEnv = { MODEL_NAME: 'gpt-6-luna', MODEL_API_KEY: 'test-only-key', MODEL_BASE_URL: 'https://opencode.ai/inference/go/anthropic' };

async function sourcePack(): Promise<{ dir: string; packDir: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'crewpack-release-test-'));
  const packDir = path.join(dir, 'pack');
  await cp(path.resolve('crews/mvp-fullstack-crew'), packDir, { recursive: true });
  await mkdir(path.join(packDir, 'evals'));
  await writeFile(path.join(packDir, 'evals/promptfooconfig.yaml'), YAML.stringify(validEvalConfig()));
  return { dir, packDir };
}

async function fixtureReport(packDir: string, stateDir: string): Promise<EvalReport> {
  const key = randomBytes(32);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeFile(path.join(stateDir, 'eval-signing-key'), key, { mode: 0o600 });
  const pack = await loadCrewPack(packDir);
  const files = await collectPackFiles(packDir);
  const config = files.find((file) => file.path === 'evals/promptfooconfig.yaml')!;
  const body: Omit<EvalReport, 'signature'> = {
    schemaVersion: 1, source: 'crewpack-eval', toolVersion: '0.126.0', packId: pack.manifest.id,
    packVersion: pack.manifest.version, packHash: packContentHash(files), configHash: config.sha256,
    providerId: 'anthropic:messages:gpt-6-luna', providerType: 'anthropic-messages',
    cases: caseKinds.map((category, index) => ({ description: `case ${index + 1}`, category })),
    total: 5, passed: 5, failures: 0, errors: 0, cached: 0, evaluatedAt: new Date().toISOString(),
    outputHash: sha256(Buffer.from('synthetic archive-unit-test fixture')),
  };
  return { ...body, signature: createHmac('sha256', key).update(JSON.stringify(body)).digest('hex') };
}

test('init writes a parser-valid draft only under crews and refuses overwrite or traversal', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'crewpack-init-test-'));
  const root = path.join(dir, 'crews');
  const result = await initCrewPack('new-team', root);
  const pack = await loadCrewPack(result.packDir);
  assert.equal(pack.manifest.id, 'new-team');
  assert.equal(pack.manifest.executionMode, 'reference-only');
  assert.equal((await validatePackAssets(pack)).ok, false);
  assert.equal(doctorCheckExecution(pack).ok, false);
  assert.equal((YAML.parse(await readFile(path.join(result.packDir, 'evals/promptfooconfig.yaml'), 'utf8')) as { tests: unknown[] }).tests.length, 3);
  await assert.rejects(initCrewPack('new-team', root), /CREWPACK_ALREADY_EXISTS/);
  await assert.rejects(initCrewPack('../escape', root), /CREWPACK_ID_INVALID/);
  await assert.rejects(initCrewPack('new-team-two', path.join(dir, 'wrong')), /CREWPACK_DESTINATION_INVALID/);
  const cloned = await initCrewPack('cloned-team', root, result.packDir);
  assert.equal((await loadCrewPack(cloned.packDir)).manifest.id, 'cloned-team');
});

test('formal eval configuration admits only real network provider, complete cases and safe assertions', () => {
  const parsed = validateEvalConfig(validEvalConfig(), safeEnv);
  assert.equal(parsed.providerId, 'anthropic:messages:gpt-6-luna');
  assert.equal(parsed.childEnv.ANTHROPIC_API_KEY, safeEnv.MODEL_API_KEY);
  assert.equal((parsed.resolved.providers as Array<{ config: { headers: Record<string, string> } }>)[0]!.config.headers['user-agent'], 'crewos/0.1');
  const mutate = (change: (config: Record<string, unknown>) => void) => { const config = validEvalConfig(); change(config); return config; };
  assert.throws(() => validateEvalConfig(validEvalConfig(), { MODEL_NAME: 'gpt-6-luna' }), /EVAL_PROVIDER_CREDENTIAL_MISSING/);
  assert.throws(() => validateEvalConfig(mutate((config) => { config.providers = [{ id: 'file://mock.js' }]; }), safeEnv), /EVAL_PROVIDER_INVALID/);
  assert.throws(() => validateEvalConfig(mutate((config) => { config.providers = [{ id: 'anthropic:messages:mock' }]; }), safeEnv), /EVAL_MODEL_INVALID/);
  assert.throws(() => validateEvalConfig(mutate((config) => { config.tests = (config.tests as unknown[]).slice(0, 4); }), safeEnv), /EVAL_CASE_COUNT_INVALID/);
  assert.throws(() => validateEvalConfig(mutate((config) => { (config.tests as Array<Record<string, unknown>>)[0]!.providerOutput = 'PASS'; }), safeEnv), /EVAL_CASE_UNSAFE_FIELD/);
  assert.throws(() => validateEvalConfig(mutate((config) => { (config.tests as Array<{ assert: unknown[] }>)[0]!.assert = [{ type: 'javascript', value: 'true' }]; }), safeEnv), /EVAL_ASSERTION_INVALID/);
  assert.throws(() => validateEvalConfig(validEvalConfig(), { ...safeEnv, MODEL_BASE_URL: 'https://example.com/v1' }), /EVAL_PROVIDER_URL_INVALID/);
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
});

test('synthetic signed fixture checks deterministic ZIP, tamper rejection and atomic local install only', async () => {
  const { dir, packDir } = await sourcePack();
  const prior = process.env.CREWOS_EVAL_STATE_DIR;
  process.env.CREWOS_EVAL_STATE_DIR = path.join(dir, 'state');
  try {
    const report = await fixtureReport(packDir, process.env.CREWOS_EVAL_STATE_DIR);
    const reportPath = path.join(dir, 'report.json');
    await writeFile(reportPath, JSON.stringify(report));
    const first = path.join(dir, 'first.crew.zip');
    const second = path.join(dir, 'second.crew.zip');
    await packRelease(packDir, reportPath, first);
    await packRelease(packDir, reportPath, second);
    assert.deepEqual(await readFile(first), await readFile(second));
    assert.equal((await doctorArchive(first, host)).ok, true);
    const root = path.join(dir, 'installed', 'crews');
    const installed = await installCrewPack(first, host, root);
    assert.equal((await loadCrewPack(installed.packDir)).manifest.id, 'mvp-fullstack-crew');
    await assert.rejects(installCrewPack(first, host, root), /CREWPACK_ALREADY_EXISTS/);
    const original = unzipSync(await readFile(first));
    original['crewpack.eval.json'] = Buffer.from('{}');
    const tampered = await doctorArchiveBytes(zipSync(original), host);
    assert.equal(tampered.ok, false);
    assert.equal(tampered.evalPassed, false);
    assert.ok(tampered.issues.some((issue) => issue.includes('评测报告哈希不匹配')));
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
    await assert.rejects(packRelease(packDir, reportPath, path.join(dir, 'changed.crew.zip')), /PACK_EVAL_REPORT_MISMATCH/);
    const tampered = { ...report, passed: 4 };
    await assert.rejects(verifyEvalReport(tampered), /EVAL_REPORT_SIGNATURE_INVALID/);
    const { signature: _signature, ...oldBody } = { ...report, evaluatedAt: '2020-01-01T00:00:00.000Z' };
    const key = await readFile(path.join(process.env.CREWOS_EVAL_STATE_DIR!, 'eval-signing-key'));
    const expired = { ...oldBody, signature: createHmac('sha256', key).update(JSON.stringify(oldBody)).digest('hex') };
    await assert.rejects(verifyEvalReport(expired), /EVAL_REPORT_EXPIRED/);
  } finally { if (prior === undefined) delete process.env.CREWOS_EVAL_STATE_DIR; else process.env.CREWOS_EVAL_STATE_DIR = prior; }
});
