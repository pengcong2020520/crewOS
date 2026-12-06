import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import YAML from 'yaml';
import { CrewDb } from '../apps/server/src/store/db.js';
import { type ForgeGoalProposal } from '../apps/server/src/ops/crew-forge.js';
import { OfflineCrewForge as CrewForge } from './helpers/offline-forge.js';
import { ForgeEvalJobs } from '../apps/server/src/ops/forge-eval-jobs.js';
import { ConsoleSessions } from '../apps/server/src/web/console-sessions.js';
import { startForgeStudioServer } from '../apps/server/src/web/forge-studio-server.js';
import { evaluationScope, evalCrewPack } from '../packages/cli/src/eval.js';

const actor = { unionId: 'admin-union', chatId: 'ops-chat' };
const proposal: ForgeGoalProposal = {
  roles: [
    { id: 'coordinator', purpose: '明确范围和责任', duty: 'coordinate', skills: ['scope'], wikiTopics: ['范围'] },
    { id: 'builder', purpose: '编写可检查的交付', duty: 'produce', skills: ['build'], wikiTopics: ['交付'] },
    { id: 'auditor', purpose: '独立核对证据', duty: 'audit', skills: ['audit'], wikiTopics: ['验收'] },
  ],
  workflow: { nodes: ['scope', 'gate_scope', 'build', 'audit', 'gate_delivery', 'done'],
    humanGates: ['gate_scope', 'gate_delivery'] },
  environmentContract: { crewosCompat: '>=0.2.0-mvp.1 <0.3.0-0',
    requiredModelCapabilities: { default: ['tool_use'] }, requiredMcpTools: [], sandboxProfile: 'py-node-calc' },
};
const host = { crewosVersion: '0.2.0-mvp.1', modelCapabilities: { default: ['tool_use'] },
  mcpTools: [] as string[], sandboxProfiles: ['py-node-calc'], runtimeCapabilities: ['pi'] };
const env = { MODEL_BASE_URL: 'https://opencode.ai/inference/go/v1', MODEL_API_KEY: 'synthetic-never-sent',
  MODEL_NAME: 'gpt-6-luna' };

test('paid Forge eval is one active job, cancelable, and never retried after restart', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crewos-forge-eval-job-'));
  const db = new CrewDb(path.join(root, 'data', 'crewos.sqlite'));
  const forge = new CrewForge(db, root, {}, new Set([actor.unionId]));
  let calls = 0;
  const fakeEvaluator: typeof evalCrewPack = async (_dir, _host, _report, _diagnostics, options) => {
    calls++;
    return new Promise<never>((_, reject) => {
      options?.signal?.addEventListener('abort', () => reject(new Error('EVAL_CANCELLED')), { once: true });
    });
  };
  const jobs = new ForgeEvalJobs(db, forge, root, host, env, fakeEvaluator, new Set(['pi']));
  try {
    const session = forge.start(actor, 'eval-job-team', '建立可验收的多角色交付团队', 'eval-job-start');
    forge.recordGoalDeconstruction(session.id, actor, proposal, 'eval-job-proposal');
    await forge.generateScaffold(session.id, actor);
    const trial = await forge.recordScaffold(session.id, actor);
    const withoutGateway = new ForgeEvalJobs(db, forge, root, host, env, evalCrewPack, new Set(['pi']));
    assert.equal((await withoutGateway.plan(session.id, actor)).reason, 'FORGE_EVAL_GATEWAY_REQUIRED');
    await assert.rejects(withoutGateway.start(session.id, actor, 'no-gateway-job', trial.pack_hash!, 1),
      /FORGE_EVAL_GATEWAY_REQUIRED/);
    const plan = await jobs.plan(session.id, actor);
    assert.equal(plan.available, true);
    assert.ok((plan.estimatedMaxCostUsd ?? 0) > 0);
    assert.equal(plan.providerId, 'anthropic:messages:gpt-6-luna');
    await assert.rejects(jobs.start(session.id, actor, 'budget-too-low', trial.pack_hash!, 0.000001),
      /FORGE_EVAL_BUDGET_TOO_LOW/);
    const maxCostUsd = Math.max(0.5, plan.estimatedMaxCostUsd!);
    const alias = `F-${String(session.display_no).padStart(4, '0')}`;
    const first = await jobs.start(alias, actor, 'paid-job-001', trial.pack_hash!, maxCostUsd);
    assert.equal(jobs.activeView(alias, actor)?.id, first.id);
    assert.equal((await jobs.start(session.id, actor, 'paid-job-001', trial.pack_hash!, maxCostUsd)).id, first.id);
    await assert.rejects(jobs.start(session.id, actor, 'paid-job-002', trial.pack_hash!, maxCostUsd),
      /FORGE_EVAL_IN_PROGRESS/);
    for (let i = 0; i < 100 && calls === 0; i++) await delay(5);
    assert.equal(calls, 1);
    assert.throws(() => forge.returnToScaffold(session.id, actor, '评测运行中不可返工', 'rework-while-eval'),
      /FORGE_EVAL_IN_PROGRESS/);
    jobs.cancel(first.id, session.id, actor);
    for (let i = 0; i < 100 && jobs.view(first.id, session.id, actor).status !== 'canceled'; i++) await delay(5);
    assert.equal(jobs.view(first.id, session.id, actor).status, 'canceled');
    assert.equal(jobs.view(first.id, session.id, actor).report, undefined);
    assert.equal(forge.get(session.id, actor).stage, 'trial');
    assert.equal(calls, 1);
    await jobs.shutdown();

    const now = new Date().toISOString();
    db.raw.prepare(`INSERT INTO forge_eval_jobs(id,session_id,actor_union_id,chat_id,request_id,request_hash,
      pack_hash,provider_id,pricing_base_url,case_count,max_output_tokens,max_cost_usd,estimated_max_cost_usd,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'running',?,?)`).run('synthetic-unfinished', session.id, actor.unionId,
        actor.chatId, 'paid-job-unfinished', createHash('sha256').update('fixture').digest('hex'), trial.pack_hash,
        plan.providerId!, plan.pricingBaseUrl!, plan.caseCount!, plan.maxOutputTokens!, maxCostUsd,
        plan.estimatedMaxCostUsd!, now, now);
    assert.equal(jobs.recoverInterrupted(), 1);
    assert.equal(jobs.view('synthetic-unfinished', session.id, actor).status, 'interrupted');
    assert.equal(calls, 1, 'recovery never dispatches a second paid request');
  } finally { await jobs.shutdown(); db.close(); await rm(root, { recursive: true, force: true }); }
});

test('unknown eval model price fails closed before any paid dispatch', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crewos-forge-eval-price-'));
  const db = new CrewDb(path.join(root, 'data', 'crewos.sqlite'));
  const forge = new CrewForge(db, root, {}, new Set([actor.unionId]));
  let calls = 0;
  const fakeEvaluator: typeof evalCrewPack = async () => { calls++; throw new Error('MUST_NOT_RUN'); };
  const jobs = new ForgeEvalJobs(db, forge, root, host, { ...env, MODEL_NAME: 'unknown-price-model' }, fakeEvaluator, new Set(['pi']));
  try {
    const session = forge.start(actor, 'unknown-price-team', '建立可验收的多角色交付团队', 'unknown-price-start');
    forge.recordGoalDeconstruction(session.id, actor, proposal, 'unknown-price-proposal');
    await forge.generateScaffold(session.id, actor);
    const trial = await forge.recordScaffold(session.id, actor);
    const plan = await jobs.plan(session.id, actor);
    assert.equal(plan.available, false);
    assert.equal(plan.reason, 'FORGE_EVAL_PRICE_UNKNOWN');
    await assert.rejects(jobs.start(session.id, actor, 'unknown-price-job', trial.pack_hash!, 1),
      /FORGE_EVAL_PRICE_UNKNOWN/);
    assert.equal(calls, 0);
  } finally { await jobs.shutdown(); db.close(); await rm(root, { recursive: true, force: true }); }
});

test('Forge paid plan needs actual adapter inventory even when host JSON claims ACP', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crewos-forge-runtime-plan-'));
  const db = new CrewDb(path.join(root, 'data', 'crewos.sqlite'));
  const externalHost = { ...host, runtimeCapabilities: ['acp:codex'] };
  const forge = new CrewForge(db, root, {}, new Set([actor.unionId]), undefined, false,
    externalHost, new Set(['acp:codex']));
  let calls = 0;
  let observedAvailable: ReadonlySet<string> | undefined;
  const evaluator: typeof evalCrewPack = async (_dir, _host, _report, _diagnostics, options) => {
    calls++; observedAvailable = options?.availableRuntimes;
    throw new Error('SYNTHETIC_NO_MODEL');
  };
  const denied = new ForgeEvalJobs(db, forge, root, externalHost, env, evaluator, new Set(['pi']));
  const allowed = new ForgeEvalJobs(db, forge, root, externalHost, env, evaluator, new Set(['pi', 'acp:codex']));
  try {
    const session = forge.start(actor, 'runtime-plan-team', '只验证已配置运行时准入', 'runtime-plan-start');
    forge.recordGoalDeconstruction(session.id, actor, proposal, 'runtime-plan-proposal');
    await forge.generateScaffold(session.id, actor);
    const asset = await forge.readScaffoldAssetFull(session.id, actor, 'crew.yaml');
    const manifest = YAML.parse(asset.content) as { roles: Array<{ runtime: string }> };
    manifest.roles[0]!.runtime = 'acp:codex';
    const body = YAML.stringify(manifest);
    await forge.applyAssetChange(session.id, actor, { relativePath: 'crew.yaml', beforeSha256: asset.sha256,
      afterSha256: createHash('sha256').update(body).digest('hex'), content: body }, 'runtime-plan-edit');
    const studioDoctor = async (configuredAdapters?: ReadonlySet<string>) => {
      const sessions = new ConsoleSessions(new Set([actor.chatId]));
      const studio = await startForgeStudioServer({ db, forge, jobs: denied, sessions, repoRoot: root,
        adminUnionIds: new Set([actor.unionId]), opsChatIds: new Set([actor.chatId]),
        businessChatIds: new Set(), hostEnvironment: externalHost, configuredAdapters, port: 0 });
      try {
        const origin = studio.address.slice(0, -1);
        const paired = await (await fetch(`${origin}/api/pairing`, { method: 'POST',
          headers: { origin, 'content-type': 'application/json' }, body: '{}' })).json() as
          { code: string; pollToken: string };
        assert.equal(sessions.authorize(paired.code, { actorUnionId: actor.unionId, chatId: actor.chatId }), true);
        const exchange = await fetch(`${origin}/api/pairing/exchange`, { method: 'POST',
          headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ pollToken: paired.pollToken }) });
        assert.equal(exchange.status, 200);
        const cookie = exchange.headers.get('set-cookie')!.split(';')[0]!;
        const detail = await fetch(`${origin}/api/forge/sessions/${session.id}`, { headers: { cookie } });
        assert.equal(detail.status, 200);
        return await detail.json() as { doctor: { ok: boolean; issues: string[] }; capabilities: { ready: boolean } };
      } finally { await studio.close(); }
    };
    const staticDenied = await studioDoctor();
    assert.equal(staticDenied.capabilities.ready, false);
    assert.ok(staticDenied.doctor.issues.some((issue) => issue.includes('运行时 acp:codex 尚未接入')));
    const staticAllowed = await studioDoctor(new Set(['pi', 'acp:codex']));
    assert.equal(staticAllowed.doctor.ok, true);
    assert.equal(staticAllowed.capabilities.ready, true);
    const trial = await forge.recordScaffold(session.id, actor);
    assert.equal((await denied.plan(session.id, actor)).reason, 'FORGE_RUNTIME_UNAVAILABLE');
    await assert.rejects(denied.start(session.id, actor, 'runtime-denied-job', trial.pack_hash!, 1),
      /FORGE_RUNTIME_UNAVAILABLE/);
    const plan = await allowed.plan(session.id, actor);
    assert.equal(plan.available, true);
    await allowed.start(session.id, actor, 'runtime-allowed-job', trial.pack_hash!,
      Math.max(.5, plan.estimatedMaxCostUsd!));
    for (let i = 0; i < 100 && calls === 0; i++) await delay(5);
    assert.equal(calls, 1);
    assert.equal(observedAvailable?.has('acp:codex'), true);
    assert.equal(observedAvailable?.has('pi'), true);
  } finally { await allowed.shutdown(); await denied.shutdown(); db.close(); await rm(root, { recursive: true, force: true }); }
});

test('late cancel during signed report import leaves one successful review and a terminal job', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crewos-forge-eval-finalize-'));
  const db = new CrewDb(path.join(root, 'data', 'crewos.sqlite'));
  let packHash = '';
  let entered = false;
  let releaseGate: (() => void) | undefined;
  const forge = new CrewForge(db, root, { verifyEval: async (reportPath) => {
    entered = true;
    await new Promise<void>((resolve) => { releaseGate = resolve; });
    return { source: 'crewpack-eval', packHash, reportPath, reportSha256: 'a'.repeat(64),
      evaluationScope, total: 6, passed: 6, failures: 0, errors: 0,
      providerId: 'anthropic:messages:gpt-6-luna', costUsd: null,
      modelRequests: { dispatched: 6, limit: 6 } };
  } }, new Set([actor.unionId]));
  const fakeEvaluator: typeof evalCrewPack = async (_dir, _host, reportPath) => ({ reportPath, packHash,
    providerId: 'anthropic:messages:gpt-6-luna', passed: 6, harnessHash: 'b'.repeat(64),
    evaluatedNodes: 3, evaluationScope, modelRequests: { dispatched: 6, limit: 6 } });
  const jobs = new ForgeEvalJobs(db, forge, root, host, env, fakeEvaluator, new Set(['pi']));
  try {
    const session = forge.start(actor, 'finalize-job-team', '建立可验收的多角色交付团队', 'finalize-job-start');
    forge.recordGoalDeconstruction(session.id, actor, proposal, 'finalize-job-proposal');
    await forge.generateScaffold(session.id, actor);
    packHash = (await forge.recordScaffold(session.id, actor)).pack_hash!;
    const plan = await jobs.plan(session.id, actor);
    const job = await jobs.start(session.id, actor, 'finalize-job-001', packHash,
      Math.max(0.5, plan.estimatedMaxCostUsd!));
    for (let i = 0; i < 100 && !entered; i++) await delay(5);
    assert.equal(entered, true);
    assert.equal(jobs.cancel(job.id, session.id, actor).status, 'running');
    releaseGate!();
    for (let i = 0; i < 100 && jobs.view(job.id, session.id, actor).status !== 'succeeded'; i++) await delay(5);
    assert.equal(jobs.view(job.id, session.id, actor).status, 'succeeded');
    assert.equal(forge.get(session.id, actor).stage, 'review');
    assert.equal(jobs.cancel(job.id, session.id, actor).status, 'succeeded');
  } finally { releaseGate?.(); await jobs.shutdown(); db.close(); await rm(root, { recursive: true, force: true }); }
});

test('new candidate output cap is quoted and failed paid jobs keep safe case feedback and cost after rework', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crewos-forge-eval-diagnostic-'));
  const db = new CrewDb(path.join(root, 'data', 'crewos.sqlite'));
  const forge = new CrewForge(db, root, {}, new Set([actor.unionId, 'other-admin']));
  const fakeEvaluator: typeof evalCrewPack = async (packDir, _host, _reportPath, diagnosticsPath, options) => {
    const config = YAML.parse(await readFile(path.join(packDir, 'evals/promptfooconfig.yaml'), 'utf8')) as {
      tests: Array<{ description: string; metadata: { crewosCase: string; nodeId: string };
        assert: Array<{ type: string; value?: string }> }> };
    const cases = config.tests.map((item, index) => ({ index, number: index + 1,
      descriptionSha256: createHash('sha256').update(item.description).digest('hex'),
      category: item.metadata.crewosCase, nodeId: item.metadata.nodeId, success: false, score: null,
      assertions: item.assert.map((assertion) => ({ type: assertion.type,
        ...(assertion.value ? { valueSha256: createHash('sha256').update(assertion.value).digest('hex'), matched: false } : {}) })),
      output: { characters: 0, lines: 0, markdownH2: false, uncertaintyCues: [],
        sha256: createHash('sha256').update('').digest('hex') } }));
    await mkdir(path.dirname(diagnosticsPath!), { recursive: true });
    await writeFile(diagnosticsPath!, JSON.stringify({ kind: 'crewpack-eval-failure-diagnostic', signed: false,
      failure: 'EVAL_NOT_ALL_PASS', modelRequests: { dispatched: cases.length, limit: cases.length,
        sequentialAudit: true }, cases }));
    await mkdir(path.dirname(options!.usagePath!), { recursive: true });
    await writeFile(options!.usagePath!, JSON.stringify({ dispatched: cases.length,
      usage: cases.map((_, index) => ({ sequence: index + 1, inputTokens: 100, outputTokens: 512,
        cacheReadTokens: 0, cacheWriteTokens: 0 })), unknownAttempts: 0 }));
    throw new Error('EVAL_NOT_ALL_PASS: case 0');
  };
  const jobs = new ForgeEvalJobs(db, forge, root, host, env, fakeEvaluator, new Set(['pi']));
  try {
    const session = forge.start(actor, 'diagnostic-team', '验证失败诊断与预算', 'diagnostic-start');
    forge.recordGoalDeconstruction(session.id, actor, proposal, 'diagnostic-proposal');
    await forge.generateScaffold(session.id, actor);
    const evalPath = 'evals/promptfooconfig.yaml';
    const asset = await forge.readScaffoldAssetFull(session.id, actor, evalPath);
    const original = YAML.parse(asset.content) as { providers: Array<{ config: { max_tokens: number } }>;
      tests: unknown[] };
    assert.equal(original.providers[0]?.config.max_tokens, 4096);
    const unchangedTests = JSON.stringify(original.tests);
    const ready = await forge.recordScaffold(session.id, actor);
    const quote4096 = await jobs.plan(session.id, actor);
    assert.equal(quote4096.available, true);
    assert.equal(quote4096.maxOutputTokens, 4096);
    forge.returnToScaffold(session.id, actor, '比较本次模型输出预算', 'diagnostic-rework-limit');
    const reduced = YAML.stringify({ ...original,
      providers: [{ ...original.providers[0]!, config: { ...original.providers[0]!.config, max_tokens: 512 } }] });
    await forge.applyAssetChange(session.id, actor, { relativePath: evalPath,
      beforeSha256: asset.sha256, afterSha256: createHash('sha256').update(reduced).digest('hex'),
      content: reduced, expectedPackHash: await forge.scaffoldContentHash(session.id, actor) }, 'diagnostic-reduced-limit');
    const changed = YAML.parse(await readFile(path.join(root, 'crews', session.pack_id, evalPath), 'utf8')) as {
      tests: unknown[] };
    assert.equal(JSON.stringify(changed.tests), unchangedTests, 'the candidate assertions are unchanged');
    const trial = await forge.recordScaffold(session.id, actor);
    const quote512 = await jobs.plan(session.id, actor);
    assert.equal(quote512.maxOutputTokens, 512);
    assert.ok(quote512.estimatedMaxCostUsd! < quote4096.estimatedMaxCostUsd!);
    assert.notEqual(trial.pack_hash, ready.pack_hash);
    const started = await jobs.start(session.id, actor, 'diagnostic-paid-job', trial.pack_hash!, 1);
    for (let i = 0; i < 100 && jobs.view(started.id, session.id, actor).status !== 'failed'; i++) await delay(5);
    const failed = await jobs.webView(started.id, session.id, actor);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error, 'EVAL_NOT_ALL_PASS');
    assert.equal(failed.maxOutputTokens, 512);
    assert.equal(failed.matchesCurrentPackHash, true);
    assert.ok((failed.costUsd ?? 0) > 0);
    assert.equal(failed.unknownAttempts, 0);
    assert.equal(failed.diagnostic?.cases.length, quote512.caseCount);
    assert.equal(failed.diagnostic?.cases[0]?.output.characters, 0);
    assert.equal(failed.diagnostic?.failure, 'EVAL_NOT_ALL_PASS');
    assert.doesNotMatch(JSON.stringify(failed), /descriptionSha256|valueSha256|uncertaintyCues|prompt|answer|response|reportPath/);
    assert.equal((await jobs.latestEvaluation(session.id, actor))?.id, started.id);
    await assert.rejects(jobs.webView(started.id, session.id, { unionId: 'other-admin', chatId: actor.chatId }),
      /FORGE_FORBIDDEN/);
    forge.returnToScaffold(session.id, actor, '重新审阅失败场景', 'diagnostic-rework-failure');
    const historic = await jobs.latestEvaluation(session.id, actor);
    assert.equal(historic?.matchesCurrentPackHash, false);
    assert.equal(historic?.costUsd, failed.costUsd);
    const diagnosticFile = path.join(root, 'data', 'forge-eval-diagnostics', `${started.id}.json`);
    const document = JSON.parse(await readFile(diagnosticFile, 'utf8')) as Record<string, unknown>;
    await writeFile(diagnosticFile, JSON.stringify({ ...document, prompt: 'PRIVATE_PROMPT_MARKER' }));
    const tampered = await jobs.webView(started.id, session.id, actor);
    assert.equal(tampered.diagnostic, undefined);
    assert.equal(tampered.costUsd, failed.costUsd);
    await rm(diagnosticFile);
    const target = path.join(root, 'data', 'forge-eval-diagnostics', 'other.json');
    await writeFile(target, JSON.stringify(document));
    await symlink(target, diagnosticFile);
    assert.equal((await jobs.webView(started.id, session.id, actor)).diagnostic, undefined);
    await rm(diagnosticFile);
    await writeFile(diagnosticFile, 'x'.repeat(256_001));
    assert.equal((await jobs.webView(started.id, session.id, actor)).diagnostic, undefined);
  } finally { await jobs.shutdown(); db.close(); await rm(root, { recursive: true, force: true }); }
});
