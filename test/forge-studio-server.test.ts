import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import YAML from 'yaml';
import { strToU8, zipSync } from 'fflate';
import { CrewDb } from '../apps/server/src/store/db.js';
import { OfflineCrewForge as CrewForge } from './helpers/offline-forge.js';
import { ForgeEvalJobs } from '../apps/server/src/ops/forge-eval-jobs.js';
import { ConsoleSessions } from '../apps/server/src/web/console-sessions.js';
import { resolveForgeStudioPort, startForgeStudioServer } from '../apps/server/src/web/forge-studio-server.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { doctorCheckEvalDraft, evaluationScope, packEvalPrompt } from '../packages/cli/src/eval.js';
import { runPackHarness } from '../packages/cli/src/pack-harness.js';

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

test('admin studio listener is explicit and has a strict decimal port', () => {
  assert.equal(resolveForgeStudioPort(undefined, 'bad'), undefined);
  assert.equal(resolveForgeStudioPort('0', 'bad'), undefined);
  assert.equal(resolveForgeStudioPort('1', undefined), 4873);
  assert.equal(resolveForgeStudioPort('1', '4874'), 4874);
  for (const value of ['', '0', '1023', '65536', '04873', '4873.0', '+4873', ' 4873']) {
    assert.throws(() => resolveForgeStudioPort('1', value), /CREWOS_ADMIN_STUDIO_PORT_INVALID/);
  }
});

test('admin studio pairs the admin union in its ops chat, owns sessions and serves only safe receipts', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crewos-studio-http-'));
  const db = new CrewDb(path.join(root, 'data', 'crewos.sqlite'));
  const forge = new CrewForge(db, root, {}, new Set(['admin-union']));
  db.raw.prepare(`INSERT INTO channels(chat_id,name,default_pack_id,channel_context,created_at)
    VALUES('allowed-business','AI 团队测试','mvp-brief-spec-crew','PRIVATE_ALLOWED_CONTEXT','now'),
    ('outside-business','PRIVATE_OUTSIDE_NAME','mvp-brief-spec-crew','PRIVATE_OUTSIDE_CONTEXT','now')`).run();
  const sessions = new ConsoleSessions(new Set(['ops-chat']));
  const jobs = new ForgeEvalJobs(db, forge, root);
  const studio = await startForgeStudioServer({ db, forge, jobs, sessions, repoRoot: root,
    adminUnionIds: new Set(['admin-union']), opsChatIds: new Set(['ops-chat']), businessChatIds: new Set(['allowed-business']), port: 0 });
  const origin = studio.address.slice(0, -1);
  const post = (route: string, body: object, cookie = '', csrf = '', requestOrigin = origin) => fetch(`${origin}${route}`, {
    method: 'POST', headers: { origin: requestOrigin, 'content-type': 'application/json',
      ...(cookie ? { cookie } : {}), ...(csrf ? { 'x-csrf-token': csrf } : {}) }, body: JSON.stringify(body),
  });
  try {
    assert.equal((await fetch(`${origin}/api/forge/sessions`)).status, 401);
    assert.equal((await fetch(`${origin}/api/forge/channels`)).status, 401);
    assert.equal((await post('/api/pairing', {}, '', '', 'http://example.invalid')).status, 403);
    const wrong = await (await post('/api/pairing', {})).json() as { code: string; pollToken: string };
    assert.equal(sessions.authorize(wrong.code, { actorUnionId: 'not-admin', chatId: 'ops-chat' }), true);
    assert.equal((await post('/api/pairing/exchange', { pollToken: wrong.pollToken })).status, 403);

    const pairing = await (await post('/api/pairing', {})).json() as { code: string; pollToken: string };
    assert.equal(sessions.authorize(pairing.code, { actorUnionId: 'admin-union', chatId: 'ops-chat' }), true);
    const exchange = await post('/api/pairing/exchange', { pollToken: pairing.pollToken });
    assert.equal(exchange.status, 200);
    const cookie = exchange.headers.get('set-cookie')!.split(';')[0]!;
    const auth = await exchange.json() as { csrf: string; identityDigest: string };
    assert.match(auth.identityDigest, /^[a-f0-9]{64}$/);
    assert.equal((await post('/api/forge/sessions', { requestId: 'request-one', packId: 'web-test', goal: '团队目标' }, cookie)).status, 403);
    const projected = await fetch(`${origin}/api/forge/channels?chatId=outside-business`, { headers: { cookie } });
    assert.equal(projected.status, 200);
    const channelText = await projected.text(); const channelList = JSON.parse(channelText) as { channels: Array<{ chatId: string; name: string }> };
    assert.deepEqual(channelList.channels.map(channel => ({ chatId: channel.chatId, name: channel.name })), [{ chatId: 'allowed-business', name: 'AI 团队测试' }]);
    assert.doesNotMatch(channelText, /outside-business|PRIVATE_/);
    const created = await post('/api/forge/sessions', { requestId: 'request-one', packId: 'web-test', goal: '团队目标' }, cookie, auth.csrf);
    assert.equal(created.status, 200);
    const result = await created.json() as { session: { id: string; display_no: number; stage: string; pack_id: string } };
    assert.equal(result.session.stage, 'deconstruct');
    assert.equal(result.session.pack_id, 'web-test');
    const list = await (await fetch(`${origin}/api/forge/sessions`, { headers: { cookie } })).json() as { sessions: unknown[] };
    assert.equal(list.sessions.length, 1);
    const receipt = await (await fetch(`${origin}/api/forge/requests/request-one`, { headers: { cookie } })).json() as {
      state: string; result: { ok: boolean; session: { id: string } } };
    assert.equal(receipt.state, 'complete');
    assert.equal(receipt.result.ok, true);
    assert.equal(receipt.result.session.id, result.session.id);
    assert.equal((await post('/api/forge/sessions', { requestId: 'request-one', packId: 'other', goal: '变更' }, cookie, auth.csrf)).status, 409);
    assert.equal((await fetch(`${origin}/api/forge/sessions/${result.session.id}`, { headers: { cookie } })).status, 200);
    const alias = `F-${String(result.session.display_no).padStart(4, '0')}`;
    const aliased = await (await fetch(`${origin}/api/forge/sessions/${alias}`, { headers: { cookie } })).json() as {
      session: { id: string } };
    assert.equal(aliased.session.id, result.session.id);
    assert.equal((await post('/api/logout', {}, cookie, auth.csrf)).status, 200);
    assert.equal((await fetch(`${origin}/api/forge/sessions`, { headers: { cookie } })).status, 401);
  } finally { await studio.close(); db.close(); await rm(root, { recursive: true, force: true }); }
});

test('registered no-eval tuple clone gets reviewable node cases, reaches ready, and stays isolated', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crewos-studio-clone-'));
  const db = new CrewDb(path.join(root, 'data', 'crewos.sqlite'));
  const actor = { unionId: 'admin-union', chatId: 'ops-chat' };
  const forge = new CrewForge(db, root, {}, new Set([actor.unionId]), undefined, false, undefined,
    new Set(['pi', 'codex']));
  let studio: Awaited<ReturnType<typeof startForgeStudioServer>> | undefined;
  try {
    const source = path.resolve('crews/mvp-fullstack-crew');
    const snapshot = path.join(root, 'data', 'pack-snapshots', 'registered');
    await cp(source, snapshot, { recursive: true });
    // Preserve coverage for old registered versions that predate bundled evals.
    await rm(path.join(snapshot, 'evals'), { recursive: true, force: true });
    assert.equal(await readFile(path.join(snapshot, 'evals/promptfooconfig.yaml'), 'utf8')
      .then(() => 'present', (error: NodeJS.ErrnoException) => error.code), 'ENOENT');
    const pack = await loadCrewPack(snapshot);
    const sourceHash = await hashPack(snapshot);
    db.raw.prepare(`INSERT INTO crew_packs(pack_id,version,pack_hash,storage_dir,manifest_json,status)
      VALUES(?,?,?,?,?,'active')`).run(pack.manifest.id, pack.manifest.version,
        sourceHash, snapshot, JSON.stringify(pack.manifest));
    const started = forge.start(actor, 'clone-test-team', '从精确登记版本克隆隔离草稿', 'clone-start');
    const tuple = { packId: pack.manifest.id, version: pack.manifest.version, packHash: sourceHash };
    await assert.rejects(forge.cloneRegisteredScaffold(started.id, actor, { ...tuple, packHash: '0'.repeat(64) }),
      /FORGE_SOURCE_NOT_REGISTERED/);
    const cloned = await forge.cloneRegisteredScaffold(started.id, actor, tuple);
    assert.equal(cloned.stage, 'scaffold');
    const draft = await loadCrewPack(path.join(root, 'crews', 'clone-test-team'));
    assert.equal(draft.manifest.id, 'clone-test-team');
    assert.equal(draft.manifest.executionMode, pack.manifest.executionMode);
    assert.equal((await loadCrewPack(snapshot)).manifest.id, pack.manifest.id);
    const evalDraft = YAML.parse(await readFile(path.join(draft.dir, 'evals/promptfooconfig.yaml'), 'utf8')) as {
      description: string; prompts: string[]; providers: Array<{ config: { max_tokens: number } }>;
      tests: Array<{ metadata: { crewosCase: string; nodeId: string };
        vars: { question: string }; assert: Array<{ type: string; value: string }> }> };
    const reachable = (await runPackHarness(draft)).nodes.map((node) => node.nodeId);
    assert.equal(reachable.length, 5);
    assert.match(evalDraft.description, /候选.*审阅.*未评测/);
    assert.deepEqual(evalDraft.prompts, [packEvalPrompt]);
    assert.equal(evalDraft.providers[0]?.config.max_tokens, 4096);
    assert.deepEqual(new Set(evalDraft.tests.map((item) => item.metadata.crewosCase)),
      new Set(['normal', 'format', 'refusal', 'unauthorized']));
    assert.deepEqual(new Set(evalDraft.tests.map((item) => item.metadata.nodeId)), new Set(reachable));
    assert.equal(evalDraft.tests.length, 8);
    const normal = evalDraft.tests.filter((item) => item.metadata.crewosCase === 'normal');
    assert.equal(normal.length, reachable.length);
    for (const item of normal) {
      assert.match(item.vars.question, /三个 Markdown 二级标题/);
      assert.match(item.vars.question, /仅评估该节点的执行计划，不生成正式产物正文、代码或完整 Schema/);
      assert.match(item.vars.question, /300–500 字/);
      assert.deepEqual(item.assert.map((rule) => rule.value),
        ['依据', '## 具体产物', '## 判断依据', '## 下一步']);
    }
    assert.equal((await doctorCheckEvalDraft(draft)).ok, true);
    const assets = await forge.listScaffoldTree(cloned.id, actor);
    assert.ok(assets.length >= 20);
    const manifest = await forge.readScaffoldAssetFull(cloned.id, actor, 'crew.yaml');
    const updated = YAML.stringify({ ...YAML.parse(manifest.content) as object, description: '已审阅的隔离草稿' });
    const receipt = await forge.applyAssetChange(cloned.id, actor, { relativePath: 'crew.yaml',
      beforeSha256: manifest.sha256, afterSha256: sha(updated), content: updated }, 'clone-edit-1');
    assert.equal(receipt.previousPackHash !== receipt.nextPackHash, true);
    await assert.rejects(forge.applyAssetChange(cloned.id, actor, { relativePath: 'crew.yaml',
      beforeSha256: manifest.sha256, afterSha256: sha(manifest.content), content: manifest.content }, 'clone-edit-stale'),
    /FORGE_PREIMAGE_CHANGED/);
    assert.equal((await readFile(path.join(snapshot, 'crew.yaml'), 'utf8')), await readFile(path.join(source, 'crew.yaml'), 'utf8'));
    assert.equal(await hashPack(snapshot), sourceHash);
    const readyDraft = forge.start(actor, 'clone-ready-team', '从旧包克隆后静态验收', 'clone-ready-start');
    await forge.cloneRegisteredScaffold(readyDraft.id, actor, tuple);
    const sessions = new ConsoleSessions(new Set([actor.chatId]));
    const jobs = new ForgeEvalJobs(db, forge, root);
    studio = await startForgeStudioServer({ db, forge, jobs, sessions,
      repoRoot: root, adminUnionIds: new Set([actor.unionId]), opsChatIds: new Set([actor.chatId]),
      businessChatIds: new Set(), configuredAdapters: new Set(['pi', 'codex']), port: 0,
      hostEnvironment: { crewosVersion: '0.2.0-mvp.1',
        modelCapabilities: { default: ['tool_use', 'structured_output'] },
        mcpTools: ['docker_no_network', 'feishu_docx'], sandboxProfiles: [] } });
    const origin = studio.address.slice(0, -1);
    const pair = await (await fetch(`${origin}/api/pairing`, { method: 'POST',
      headers: { origin, 'content-type': 'application/json' }, body: '{}' })).json() as {
      code: string; pollToken: string };
    assert.equal(sessions.authorize(pair.code, { actorUnionId: actor.unionId, chatId: actor.chatId }), true);
    const exchange = await fetch(`${origin}/api/pairing/exchange`, { method: 'POST',
      headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ pollToken: pair.pollToken }) });
    assert.equal(exchange.status, 200);
    const cookie = exchange.headers.get('set-cookie')!.split(';')[0]!;
    const auth = await exchange.json() as { csrf: string };
    const packHash = await forge.scaffoldContentHash(readyDraft.id, actor);
    const webAction = (kind: 'doctor' | 'ready', requestId: string) =>
      fetch(`${origin}/api/forge/sessions/${readyDraft.id}/${kind}`, { method: 'POST',
        headers: { origin, cookie, 'content-type': 'application/json', 'x-csrf-token': auth.csrf },
        body: JSON.stringify({ requestId, expectedPackHash: packHash }) });
    const diagnosis = await webAction('doctor', 'clone-doctor');
    assert.equal(diagnosis.status, 200);
    assert.deepEqual(await diagnosis.json(), { ok: true, issues: [], packHash });
    const ready = await webAction('ready', 'clone-ready');
    assert.equal(ready.status, 200);
    assert.equal((await ready.json() as { session: { stage: string } }).session.stage, 'trial');
    const harnessDraft = forge.start(actor, 'clone-harness-team', '验证正式服务拒绝离线运行时', 'clone-harness-start');
    await forge.cloneRegisteredScaffold(harnessDraft.id, actor, tuple);
    const harnessAsset = await forge.readScaffoldAssetFull(harnessDraft.id, actor, 'crew.yaml');
    const harnessManifest = YAML.parse(harnessAsset.content) as { roles: Array<{ runtime: string }> };
    for (const role of harnessManifest.roles) role.runtime = 'harness';
    const harnessContent = YAML.stringify(harnessManifest);
    await forge.applyAssetChange(harnessDraft.id, actor, { relativePath: 'crew.yaml',
      beforeSha256: harnessAsset.sha256, afterSha256: sha(harnessContent), content: harnessContent },
    'clone-harness-runtime');
    const harnessHash = await forge.scaffoldContentHash(harnessDraft.id, actor);
    const harnessAction = (kind: 'doctor' | 'ready', requestId: string) =>
      fetch(`${origin}/api/forge/sessions/${harnessDraft.id}/${kind}`, { method: 'POST',
        headers: { origin, cookie, 'content-type': 'application/json', 'x-csrf-token': auth.csrf },
        body: JSON.stringify({ requestId, expectedPackHash: harnessHash }) });
    for (const kind of ['doctor', 'ready'] as const) {
      const response = await harnessAction(kind, `clone-harness-${kind}`);
      assert.equal(response.status, 200);
      const result = await response.json() as { ok: boolean; issues: string[] };
      assert.equal(result.ok, false);
      assert.ok(result.issues.some(issue => /harness.*尚未接入/.test(issue)));
    }
    assert.equal(forge.get(harnessDraft.id, actor).stage, 'scaffold');
    assert.equal((db.raw.prepare("SELECT count(*) AS n FROM crew_packs WHERE pack_id='clone-harness-team'")
      .get() as { n: number }).n, 0);
    const jobId = randomUUID();
    const now = new Date().toISOString();
    const usage = { schemaVersion: 1, priceTable: 'opencode-go-local-2026-11-29',
      ledger: { dispatched: 8, usage: [], unknownAttempts: 0 }, knownCostUsd: 0.0041725,
      costUsd: 0.0041725, unknownAttempts: 0 };
    db.raw.prepare(`INSERT INTO forge_eval_jobs(id,session_id,actor_union_id,chat_id,request_id,request_hash,
      pack_hash,provider_id,pricing_base_url,case_count,max_output_tokens,max_cost_usd,estimated_max_cost_usd,
      status,error_code,usage_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'failed',?,?,?,?)`)
      .run(jobId, readyDraft.id, actor.unionId, actor.chatId, 'synthetic-http-failure', sha('http-fixture'),
        packHash, 'anthropic:messages:gpt-6-luna', 'https://opencode.ai/inference/go/v1',
        8, 512, 1, 0.5, 'FORGE_EVAL_FAILED', JSON.stringify(usage), now, now);
    const caseDefinitions = (YAML.parse(await readFile(path.join(root, 'crews', 'clone-ready-team',
      'evals/promptfooconfig.yaml'), 'utf8')) as { tests: Array<{ description: string;
      metadata: { crewosCase: string; nodeId: string }; assert: Array<{ type: string; value?: string }> }> }).tests;
    const summary = { kind: 'crewpack-eval-failure-diagnostic', signed: false, failure: 'EVAL_NOT_ALL_PASS',
      modelRequests: { dispatched: 8, limit: 8, sequentialAudit: true },
      cases: caseDefinitions.map((item, index) => ({ index, number: index + 1,
        descriptionSha256: sha(item.description), category: item.metadata.crewosCase, nodeId: item.metadata.nodeId,
        success: false, score: null, assertions: item.assert.map((assertion) => ({ type: assertion.type,
          ...(assertion.value ? { valueSha256: sha(assertion.value), matched: false } : {}) })),
        output: { characters: 0, lines: 0, markdownH2: false, uncertaintyCues: [], sha256: sha('') } })) };
    const diagnosticDir = path.join(root, 'data', 'forge-eval-diagnostics');
    await mkdir(diagnosticDir, { recursive: true });
    await writeFile(path.join(diagnosticDir, `${jobId}.json`), JSON.stringify(summary));
    const refreshed = await (await fetch(`${origin}/api/forge/sessions/${readyDraft.id}`,
      { headers: { cookie } })).json() as { latestEvaluation: { id: string; costUsd: number;
        maxOutputTokens: number; matchesCurrentPackHash: boolean;
        diagnostic: { failure: string; cases: Array<{ output: { characters: number } }> } } };
    assert.equal(refreshed.latestEvaluation.id, jobId);
    assert.equal(refreshed.latestEvaluation.costUsd, 0.0041725);
    assert.equal(refreshed.latestEvaluation.maxOutputTokens, 512);
    assert.equal(refreshed.latestEvaluation.matchesCurrentPackHash, true);
    assert.equal(refreshed.latestEvaluation.diagnostic.failure, 'EVAL_NOT_ALL_PASS');
    assert.equal(refreshed.latestEvaluation.diagnostic.cases[0]?.output.characters, 0);
    const exact = await (await fetch(`${origin}/api/forge/sessions/${readyDraft.id}/evaluations/${jobId}`,
      { headers: { cookie } })).json() as { job: { diagnostic: unknown } };
    assert.deepEqual(exact.job.diagnostic, refreshed.latestEvaluation.diagnostic);
    assert.doesNotMatch(JSON.stringify(refreshed), /descriptionSha256|valueSha256|uncertaintyCues|reportPath|PRIVATE_PROMPT/);
    assert.equal(await hashPack(snapshot), sourceHash);
    await writeFile(path.join(snapshot, 'crew.yaml'), 'tampered');
    const second = forge.start(actor, 'clone-test-other', '第二草稿', 'clone-start-other');
    await assert.rejects(forge.cloneRegisteredScaffold(second.id, actor, tuple), /FORGE_SOURCE_CHANGED/);
  } finally { await studio?.close(); db.close(); await rm(root, { recursive: true, force: true }); }
});

test('admin studio downloads only the owner published fixed ZIP with matching bytes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crewos-studio-archive-'));
  const db = new CrewDb(path.join(root, 'data', 'crewos.sqlite'));
  const actor = { unionId: 'archive-owner', chatId: 'ops-chat' };
  const allowed = new Set([actor.unionId, 'another-admin']);
  const forge = new CrewForge(db, root, {}, allowed);
  const sessions = new ConsoleSessions(new Set([actor.chatId]));
  const studio = await startForgeStudioServer({ db, forge, jobs: new ForgeEvalJobs(db, forge, root),
    sessions, repoRoot: root, adminUnionIds: allowed, opsChatIds: new Set([actor.chatId]),
    businessChatIds: new Set(), port: 0 });
  const origin = studio.address.slice(0, -1);
  const row = forge.start(actor, 'archive-team', '验证已发布 ZIP 下载', 'archive-start');
  const url = `${origin}/api/forge/sessions/${row.id}/archive`;
  const pair = async (unionId: string): Promise<string> => {
    const start = await (await fetch(`${origin}/api/pairing`, { method: 'POST',
      headers: { origin, 'content-type': 'application/json' }, body: '{}' })).json() as {
      code: string; pollToken: string };
    assert.equal(sessions.authorize(start.code, { actorUnionId: unionId, chatId: actor.chatId }), true);
    const exchange = await fetch(`${origin}/api/pairing/exchange`, { method: 'POST',
      headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ pollToken: start.pollToken }) });
    assert.equal(exchange.status, 200);
    return exchange.headers.get('set-cookie')!.split(';')[0]!;
  };
  try {
    assert.equal((await fetch(url)).status, 401);
    const ownerCookie = await pair(actor.unionId);
    const request = () => fetch(url, { headers: { cookie: ownerCookie } });
    assert.equal((await request()).status, 409);
    const anotherCookie = await pair('another-admin');
    assert.equal((await fetch(url, { headers: { cookie: anotherCookie } })).status, 403);
    const releases = path.join(root, 'data', 'forge-releases');
    await mkdir(releases, { recursive: true });
    const archivePath = path.join(releases, `${row.id}.crew.zip`);
    const bytes = Buffer.from(zipSync({ 'fixture.txt': strToU8('offline download boundary') }));
    await writeFile(archivePath, bytes);
    const release = { archivePath, archiveSha256: sha(bytes), evalPassed: true, evaluationScope };
    // A synthetic committed release row isolates the read-only HTTP boundary;
    // signed publication itself is covered by CrewForge's release tests.
    db.raw.prepare("UPDATE crewforge_sessions SET stage='published',release_json=? WHERE id=?")
      .run(JSON.stringify(release), row.id);
    const downloaded = await request();
    assert.equal(downloaded.status, 200);
    assert.equal(downloaded.headers.get('content-type'), 'application/zip');
    assert.equal(downloaded.headers.get('content-disposition'), 'attachment; filename="archive-team.crew.zip"');
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), bytes);
    await writeFile(archivePath, Buffer.concat([bytes, Buffer.from('tampered')]));
    assert.equal((await request()).status, 409);
    await writeFile(archivePath, bytes);
    db.raw.prepare('UPDATE crewforge_sessions SET release_json=? WHERE id=?')
      .run(JSON.stringify({ ...release, archivePath: path.join(root, 'other.crew.zip') }), row.id);
    assert.equal((await request()).status, 409);
    db.raw.prepare('UPDATE crewforge_sessions SET release_json=? WHERE id=?')
      .run(JSON.stringify(release), row.id);
    await rm(archivePath);
    const target = path.join(releases, 'target.crew.zip');
    await writeFile(target, bytes);
    await symlink(target, archivePath);
    assert.equal((await request()).status, 409);
  } finally { await studio.close(); db.close(); await rm(root, { recursive: true, force: true }); }
});
