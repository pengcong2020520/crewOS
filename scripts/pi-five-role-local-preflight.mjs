import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CrewDb } from '../dist/apps/server/src/store/db.js';
import { WorkflowRunner } from '../dist/apps/server/src/engine/workflow.js';
import { PiAgentExecutor } from '../dist/apps/server/src/agents/pi-agent-executor.js';
import { DockerNodeSandbox } from '../dist/apps/server/src/sandbox/docker-node.js';
import { loadCrewPack } from '../dist/packages/protocol/src/crew.js';
import { hashPack } from '../dist/packages/protocol/src/hash.js';
import { validateClarifyQuestions } from '../dist/packages/protocol/src/questions.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const baseUrl = process.env.MODEL_BASE_URL ?? '';
const model = process.env.CREWOS_PI_MODEL ?? process.env.MODEL_NAME;
if (!process.env.MODEL_API_KEY || !model || !/^https:\/\/opencode\.ai\/inference\/go(?:\/|$)/.test(baseUrl)) {
  console.error('PI_FIVE_ROLE_CONFIG_UNSUPPORTED');
  process.exitCode = 2;
} else {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-pi-five-role-'));
  let db;
  let projectId;
  try {
    const packDir = path.join(root, 'crews/mvp-fullstack-crew');
    await cp(path.join(repoRoot, 'crews/mvp-fullstack-crew'), packDir, { recursive: true });
    const manifestFile = path.join(packDir, 'crew.yaml');
    const manifest = await readFile(manifestFile, 'utf8');
    assert.equal(manifest.match(/runtime: messages-tool-use/g)?.length, 5, 'PI_FIVE_ROLE_PACK_CHANGED');
    await writeFile(manifestFile, manifest.replaceAll('runtime: messages-tool-use', 'runtime: pi'));
    const pack = await loadCrewPack(packDir);
    db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
    const project = db.createProject({
      title: '会议室预约登记本地预检',
      demand: '为单个团队的一间会议室制作 Node.js 24 网页预约登记应用。用户可按日期、起止时间和姓名新增预约、查看列表、取消自己的预约；同一时段不得冲突；数据写入本地 JSON 文件并在重启后保留。无需登录、外网、短信和真实人员数据。请做可运行源码和至少八项独立测试。',
      chatId: 'offline-pi-five-role', rootId: 'offline-pi-five-role', ownerId: 'offline-owner',
      packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: await hashPack(pack.dir),
      entryNodeId: pack.workflow.entry, budgetLimitUsd: pack.manifest.budget.defaultProjectLimitUsd,
      stepLimitUsd: pack.manifest.budget.defaultStepLimitUsd,
    });
    projectId = project.id;
    const sandbox = new DockerNodeSandbox();
    let docCalls = 0;
    // This local stand-in exercises the committed outbox and release gate. It
    // makes no Feishu API request and is never counted as cloud document proof.
    const docSink = { sync: async (target, artifactId, markdown, contentHash) => {
      assert.equal(createHash('sha256').update(markdown).digest('hex'), contentHash);
      docCalls++;
      db.raw.prepare(`INSERT OR REPLACE INTO feishu_doc_bindings
        (project_id,artifact_id,feishu_doc_id,last_synced_ver,last_doc_rev_id) VALUES (?,?,?,?,?)`)
        .run(target.id, artifactId, 'offline-stub-doc', docCalls, docCalls);
      return { docId: 'offline-stub-doc', url: 'https://example.invalid/offline-doc', revision: docCalls };
    } };
    const executor = new PiAgentExecutor(db, { providerId: 'opencode-go', modelId: model,
      apiKey: process.env.MODEL_API_KEY, sandbox });
    const runner = new WorkflowRunner(db, root, pack, executor, undefined, sandbox, docSink);
    const kickoff = await runner.resume(project.id);
    assert.equal(kickoff.status, 'waiting_gate', 'PI_FIVE_ROLE_KICKOFF_MISSING');
    assert.equal(kickoff.current_node_id, 'gate_kickoff', 'PI_FIVE_ROLE_KICKOFF_NODE');
    const questionsPath = path.join(root, 'workspace', project.id, 'artifacts/brief/questions.json');
    const questions = validateClarifyQuestions(JSON.parse(await readFile(questionsPath, 'utf8')));
    const answers = Object.fromEntries(questions.map((question) => [question.id,
      question.options.some((option) => option.key === question.default_option)
        ? question.default_option : question.options[0].key]));
    console.log(JSON.stringify({ stage: 'kickoff', status: kickoff.status,
      questionCount: questions.length, costUsd: kickoff.spent_usd }));
    runner.submitGate(project.id, 'offline-owner', 'approve', answers);
    const release = await runner.resume(project.id);
    assert.equal(release.status, 'waiting_gate', 'PI_FIVE_ROLE_RELEASE_MISSING');
    assert.equal(release.current_node_id, 'gate_release_accept', 'PI_FIVE_ROLE_RELEASE_NODE');
    const checkpoints = db.raw.prepare(`SELECT node_id FROM step_checkpoints
      WHERE project_id=? AND status='done' ORDER BY rowid`).all(project.id).map((row) => row.node_id);
    assert.deepEqual(checkpoints, ['clarify_scope', 'design_contract', 'implement_app',
      'independent_audit', 'compose_delivery_doc'], 'PI_FIVE_ROLE_CHECKPOINTS_INVALID');
    const evidence = db.raw.prepare(`SELECT kind,payload_json FROM project_events
      WHERE project_id=? AND kind IN ('sandbox_test','audit_sandbox_test') ORDER BY seq`).all(project.id)
      .map((row) => ({ kind: row.kind, ...JSON.parse(row.payload_json) }));
    assert.deepEqual(evidence.map((row) => row.kind), ['sandbox_test', 'audit_sandbox_test'],
      'PI_FIVE_ROLE_SANDBOX_EVIDENCE_MISSING');
    for (const item of evidence) assert.ok(item.exitCode === 0 && item.timedOut === false,
      'PI_FIVE_ROLE_SANDBOX_FAILED');
    assert.equal(docCalls, 1, 'PI_FIVE_ROLE_LOCAL_DOC_STUB_MISSING');
    const hashes = {};
    for (const artifact of pack.manifest.artifacts) {
      const file = path.join(root, 'workspace', project.id, 'artifacts', artifact.path);
      const size = (await stat(file)).size;
      assert.ok(size > 0 && size <= 60_000, `PI_FIVE_ROLE_ARTIFACT_SIZE_${artifact.id}`);
      hashes[artifact.id] = createHash('sha256').update(await readFile(file)).digest('hex');
    }
    assert.equal(Object.keys(hashes).length, 8, 'PI_FIVE_ROLE_ARTIFACT_COUNT');
    console.log(JSON.stringify({ outcome: 'pass', status: release.status,
      node: release.current_node_id, model, costUsd: release.spent_usd,
      checkpoints, sandboxRuns: evidence.length, documentSink: 'local_stub', artifactHashes: hashes }));
  } catch (error) {
    const code = error instanceof Error ? error.message.match(/^([A-Z][A-Z0-9_]{3,})(?::|$)/)?.[1] : undefined;
    const project = db && projectId ? db.getProject(projectId) : undefined;
    const events = db && projectId ? db.raw.prepare('SELECT kind,payload_json FROM project_events WHERE project_id=? ORDER BY seq')
      .all(projectId) : [];
    console.error(JSON.stringify({ outcome: 'fail', code: code ?? 'PI_FIVE_ROLE_PREFLIGHT_FAILED',
      errorType: error instanceof Error ? error.name : 'unknown', node: project?.current_node_id ?? 'unknown',
      status: project?.status ?? 'unknown', costUsd: project?.spent_usd ?? 0,
      eventKinds: events.map((row) => row.kind),
      toolCalls: events.filter((row) => row.kind === 'agent_tool_call').map((row) => JSON.parse(row.payload_json).tool),
      toolFailures: events.filter((row) => row.kind === 'agent_tool_call')
        .map((row) => JSON.parse(row.payload_json)).filter((row) => row.status === 'failed')
        .map((row) => ({ tool: row.tool, reason: row.reason })) }));
    process.exitCode = 1;
  } finally {
    db?.close();
    await rm(root, { recursive: true, force: true });
  }
}
