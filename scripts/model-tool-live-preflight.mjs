import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CrewDb } from '../dist/apps/server/src/store/db.js';
import { WorkflowRunner } from '../dist/apps/server/src/engine/workflow.js';
import { ModelToolExecutor } from '../dist/apps/server/src/agents/model-tool-executor.js';
import { loadCrewPack } from '../dist/packages/protocol/src/crew.js';
import { hashPack } from '../dist/packages/protocol/src/hash.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const required = ['MODEL_BASE_URL', 'MODEL_API_KEY', 'MODEL_NAME'];
if (required.some((name) => !process.env[name])) {
  console.error('MODEL_PREFLIGHT_CONFIG_MISSING');
  process.exitCode = 2;
} else {
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'crewos-model-live-'));
  let db;
  let projectId;
  try {
    const packDir = path.join(tempRoot, 'crews/mvp-brief-spec-crew');
    await cp(path.join(repoRoot, 'crews/mvp-brief-spec-crew'), packDir, { recursive: true });
    const pack = await loadCrewPack(packDir);
    db = new CrewDb(path.join(tempRoot, 'data/crewos.sqlite'));
    const project = db.createProject({
      title: 'CrewOS 模型循环预检',
      demand: '为内部会议室预约登记表写范围说明和最多三道澄清题。仅做需求范围，不连接外部系统，不处理真实人员信息。',
      chatId: 'offline-preflight', rootId: 'offline-preflight', ownerId: 'offline-preflight',
      packId: pack.manifest.id, packVersion: pack.manifest.version,
      packHash: await hashPack(pack.dir), entryNodeId: pack.workflow.entry,
      budgetLimitUsd: pack.manifest.budget.defaultProjectLimitUsd,
      stepLimitUsd: pack.manifest.budget.defaultStepLimitUsd,
    });
    projectId = project.id;
    const executor = new ModelToolExecutor(db, {
      baseUrl: process.env.MODEL_BASE_URL, apiKey: process.env.MODEL_API_KEY,
      model: process.env.MODEL_NAME,
    });
    const runner = new WorkflowRunner(db, tempRoot, pack, executor);
    const result = await runner.resume(project.id);
    assert.equal(result.status, 'waiting_gate', `MODEL_PREFLIGHT_STATUS_${result.status}`);
    const events = db.raw.prepare('SELECT kind,payload_json FROM project_events WHERE project_id=? ORDER BY seq').all(project.id);
    const calls = events.filter((event) => event.kind === 'agent_tool_call')
      .map((event) => JSON.parse(event.payload_json).tool);
    for (const name of ['load_skill', 'write_file', 'submit_questions']) {
      assert.ok(calls.includes(name), `MODEL_PREFLIGHT_TOOL_MISSING_${name}`);
    }
    const execution = events.find((event) => event.kind === 'agent_execution');
    assert.ok(execution, 'MODEL_PREFLIGHT_EXECUTION_MISSING');
    const usage = JSON.parse(execution.payload_json);
    assert.ok(usage.rounds >= 2 && usage.toolCalls >= 3, 'MODEL_PREFLIGHT_NOT_MULTI_ROUND');
    assert.ok(Number.isFinite(usage.costUsd) && usage.costUsd > 0, 'MODEL_PREFLIGHT_COST_MISSING');
    assert.ok(result.spent_usd > 0 && result.spent_usd <= result.step_limit_usd, 'MODEL_PREFLIGHT_LEDGER_INVALID');
    const checkpoint = db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=? AND node_id=?')
      .get(project.id, 'clarify_scope');
    assert.equal(checkpoint.n, 1, 'MODEL_PREFLIGHT_CHECKPOINT_MISSING');
    const artifactHashes = {};
    for (const id of ['scope_brief', 'clarify_questions']) {
      const declaration = pack.manifest.artifacts.find((item) => item.id === id);
      assert.ok(declaration, `MODEL_PREFLIGHT_ARTIFACT_UNDECLARED_${id}`);
      const file = path.join(tempRoot, 'workspace', project.id, 'artifacts', declaration.path);
      const fileStat = await stat(file);
      assert.ok(fileStat.size > 0 && fileStat.size <= 60_000, `MODEL_PREFLIGHT_ARTIFACT_SIZE_${id}`);
      artifactHashes[id] = createHash('sha256').update(await readFile(file)).digest('hex');
    }
    const questions = JSON.parse(await readFile(path.join(tempRoot, 'workspace', project.id, 'artifacts/brief/questions.json'), 'utf8'));
    assert.ok(Array.isArray(questions) && questions.length <= 3, 'MODEL_PREFLIGHT_QUESTIONS_INVALID');
    console.log(JSON.stringify({ outcome: 'pass', status: result.status, toolCalls: calls,
      rounds: usage.rounds, model: usage.model, costUsd: result.spent_usd,
      checkpointCount: checkpoint.n, artifactHashes }));
  } catch (error) {
    const code = error instanceof Error ? error.message.match(/\b(?:MODEL|AGENT|TOOL|WORKFLOW|BUDGET|PACK|UPSTREAM|SOURCE|REAL|INVALID)[A-Z0-9_]{3,}\b/)?.[0] : undefined;
    const events = db && projectId ? db.raw.prepare('SELECT kind,payload_json FROM project_events WHERE project_id=? ORDER BY seq')
      .all(projectId) : [];
    const toolCalls = events.filter((event) => event.kind === 'agent_tool_call')
      .map((event) => JSON.parse(event.payload_json).tool);
    console.error(JSON.stringify({ outcome: 'fail', code: code ?? 'MODEL_PREFLIGHT_FAILED',
      errorType: error instanceof Error ? error.name : 'unknown',
      status: db?.raw.prepare("SELECT status FROM projects WHERE feishu_chat_id='offline-preflight'").get()?.status ?? 'unknown',
      eventKinds: events.map((event) => event.kind), toolCalls }));
    process.exitCode = 1;
  } finally {
    db?.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
}
