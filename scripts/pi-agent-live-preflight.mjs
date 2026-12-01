import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CrewDb } from '../dist/apps/server/src/store/db.js';
import { WorkflowRunner } from '../dist/apps/server/src/engine/workflow.js';
import { PiAgentExecutor } from '../dist/apps/server/src/agents/pi-agent-executor.js';
import { loadCrewPack } from '../dist/packages/protocol/src/crew.js';
import { hashPack } from '../dist/packages/protocol/src/hash.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const baseUrl = process.env.MODEL_BASE_URL ?? '';
const model = process.env.CREWOS_PI_MODEL ?? process.env.MODEL_NAME;
if (!process.env.MODEL_API_KEY || !model || !/^https:\/\/opencode\.ai\/inference\/go(?:\/|$)/.test(baseUrl)) {
  console.error('PI_PREFLIGHT_CONFIG_UNSUPPORTED');
  process.exitCode = 2;
} else {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-pi-live-'));
  let db;
  let projectId;
  try {
    const packDir = path.join(root, 'crews/mvp-brief-spec-crew');
    await cp(path.join(repoRoot, 'crews/mvp-brief-spec-crew'), packDir, { recursive: true });
    const manifestFile = path.join(packDir, 'crew.yaml');
    await writeFile(manifestFile, (await readFile(manifestFile, 'utf8'))
      .replace('runtime: messages-tool-use', 'runtime: pi'));
    const pack = await loadCrewPack(packDir);
    db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
    const project = db.createProject({ title: 'Pi SDK 模型循环预检',
      demand: '为内部会议室预约登记表写范围说明和最多三道澄清题。仅做需求范围，不连接外部系统，不处理真实人员信息。',
      chatId: 'offline-pi-preflight', rootId: 'offline-pi-preflight', ownerId: 'offline-pi-preflight',
      packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: await hashPack(pack.dir),
      entryNodeId: pack.workflow.entry, budgetLimitUsd: pack.manifest.budget.defaultProjectLimitUsd,
      stepLimitUsd: pack.manifest.budget.defaultStepLimitUsd });
    projectId = project.id;
    const executor = new PiAgentExecutor(db, { providerId: 'opencode-go', modelId: model,
      apiKey: process.env.MODEL_API_KEY });
    const result = await new WorkflowRunner(db, root, pack, executor).resume(project.id);
    assert.equal(result.status, 'waiting_gate', `PI_PREFLIGHT_STATUS_${result.status}`);
    const events = db.raw.prepare('SELECT kind,payload_json FROM project_events WHERE project_id=? ORDER BY seq').all(project.id);
    const calls = events.filter((row) => row.kind === 'agent_tool_call').map((row) => JSON.parse(row.payload_json).tool);
    for (const name of ['load_skill', 'write_file', 'submit_questions'])
      assert.ok(calls.includes(name), `PI_PREFLIGHT_TOOL_MISSING_${name}`);
    const execution = events.find((row) => row.kind === 'agent_execution');
    assert.ok(execution, 'PI_PREFLIGHT_EXECUTION_MISSING');
    const usage = JSON.parse(execution.payload_json);
    assert.ok(usage.rounds >= 2 && usage.toolCalls >= 3, 'PI_PREFLIGHT_NOT_MULTI_ROUND');
    assert.ok(Number.isFinite(result.spent_usd) && result.spent_usd > 0, 'PI_PREFLIGHT_COST_MISSING');
    const checkpoint = db.raw.prepare('SELECT count(*) AS n FROM step_checkpoints WHERE project_id=? AND node_id=?')
      .get(project.id, 'clarify_scope');
    assert.equal(checkpoint.n, 1, 'PI_PREFLIGHT_CHECKPOINT_MISSING');
    const hashes = {};
    for (const id of ['scope_brief', 'clarify_questions']) {
      const declaration = pack.manifest.artifacts.find((item) => item.id === id);
      assert.ok(declaration, `PI_PREFLIGHT_ARTIFACT_UNDECLARED_${id}`);
      const file = path.join(root, 'workspace', project.id, 'artifacts', declaration.path);
      const size = (await stat(file)).size;
      assert.ok(size > 0 && size <= 60_000, `PI_PREFLIGHT_ARTIFACT_SIZE_${id}`);
      hashes[id] = createHash('sha256').update(await readFile(file)).digest('hex');
    }
    const questions = JSON.parse(await readFile(path.join(root, 'workspace', project.id,
      'artifacts/brief/questions.json'), 'utf8'));
    assert.ok(Array.isArray(questions) && questions.length <= 3, 'PI_PREFLIGHT_QUESTIONS_INVALID');
    console.log(JSON.stringify({ outcome: 'pass', status: result.status, toolCalls: calls,
      rounds: usage.rounds, model: usage.model, costUsd: result.spent_usd,
      checkpointCount: checkpoint.n, artifactHashes: hashes }));
  } catch (error) {
    const rawCode = error instanceof Error ? error.message.match(/^([A-Z][A-Z0-9_]{3,})(?::|$)/)?.[1] : undefined;
    const events = db && projectId ? db.raw.prepare('SELECT kind,payload_json FROM project_events WHERE project_id=? ORDER BY seq')
      .all(projectId) : [];
    const tools = events.filter((row) => row.kind === 'agent_tool_call').map((row) => JSON.parse(row.payload_json).tool);
    console.error(JSON.stringify({ outcome: 'fail', code: rawCode ?? 'PI_PREFLIGHT_FAILED',
      errorType: error instanceof Error ? error.name : 'unknown', eventKinds: events.map((row) => row.kind),
      toolCalls: tools }));
    process.exitCode = 1;
  } finally {
    db?.close();
    await rm(root, { recursive: true, force: true });
  }
}
