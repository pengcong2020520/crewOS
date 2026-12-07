import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { cp, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CrewDb } from '../apps/server/src/store/db.js';
import { WorkflowRunner, type RoleExecutor } from '../apps/server/src/engine/workflow.js';
import type { NodeSandbox } from '../apps/server/src/sandbox/docker-node.js';
import { loadRoleProfile } from '../apps/server/src/agents/role-profile.js';
import { runPackHarness } from '../packages/cli/src/pack-harness.js';
import { doctorCheckEvalDraft } from '../packages/cli/src/eval.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { roleAllowsArtifact } from '../packages/core-guard/src/access.js';
import { durablePiMockExecutor } from './helpers/offline-pi.js';

const candidateDir = path.resolve('crews/mvp-fullstack-ontology-crew');
const sourceDir = path.resolve('crews/mvp-fullstack-crew');
const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

test('F4 candidate is a separate five-role pack with bounded inputs, outputs and case coverage', async () => {
  const [source, pack] = await Promise.all([loadCrewPack(sourceDir), loadCrewPack(candidateDir)]);
  assert.equal(source.manifest.id, 'mvp-fullstack-crew');
  assert.equal(source.manifest.version, '0.3.0');
  assert.equal(pack.manifest.id, 'mvp-fullstack-ontology-crew');
  assert.equal(pack.manifest.version, '0.2.9');
  assert.notEqual(await hashPack(source.dir), await hashPack(pack.dir));
  assert.deepEqual(await doctorCheckEvalDraft(pack), { ok: true, issues: [] });

  const harness = await runPackHarness(pack);
  assert.deepEqual(harness.successPath, [
    'clarify_scope', 'gate_kickoff', 'design_contract', 'implement_app',
    'independent_audit', 'compose_delivery_doc', 'gate_release_accept', 'done',
  ]);
  assert.deepEqual(new Set(harness.nodes.map(node => node.roleId)),
    new Set(['coordinator', 'spec-architect', 'fullstack-builder', 'qa-security-auditor', 'docs-growth-specialist']));
  const outputs = new Map(pack.workflow.nodes.filter(node => node.type === 'task' || node.type === 'review')
    .map(node => [node.role!, node.outputs ?? []]));
  const expected = new Map<string, string[]>([
    ['coordinator', ['scope_brief', 'clarify_questions']],
    ['spec-architect', ['system_spec']],
    ['fullstack-builder', ['app_server', 'app_html', 'app_tests']],
    ['qa-security-auditor', ['audit_report']],
    ['docs-growth-specialist', ['delivery_handbook']],
  ]);
  const names = new Set<string>();
  for (const [roleId, ids] of expected) {
    const profile = await loadRoleProfile(pack, roleId);
    names.add(profile.name);
    assert.equal(profile.skills.length, 1, roleId);
    assert.ok(profile.wiki.some(page => page.path === 'wiki/index.md'), roleId);
    assert.deepEqual(outputs.get(roleId), ids);
    for (const artifact of pack.manifest.artifacts) {
      assert.equal(roleAllowsArtifact(profile.role.writeDirs, artifact.path), ids.includes(artifact.id),
        `${roleId}:${artifact.id}`);
    }
    const node = harness.nodes.find(item => item.roleId === roleId)!;
    assert.equal(node.skillIds[0], profile.skills[0]!.id);
    assert.ok(node.wikiPaths.length >= 2 && /^[a-f0-9]{64}$/.test(node.contextHash));
  }
  assert.equal(names.size, 5);
  assert.equal(roleAllowsArtifact(pack.manifest.roles.find(role => role.id === 'spec-architect')!.readDirs, 'app/server.mjs'), false);
  assert.equal(roleAllowsArtifact(pack.manifest.roles.find(role => role.id === 'qa-security-auditor')!.readDirs, 'app/server.mjs'), true);
  assert.equal(roleAllowsArtifact(pack.manifest.roles.find(role => role.id === 'qa-security-auditor')!.readDirs, 'audit/audit-verdict.md'), false);
});

test('F4 historical Wiki injection is not evidence of model-initiated search or per-Skill reads', async () => {
  const evidence = JSON.parse(await readFile(path.resolve('docs/implementation/functional-eval-p0019-evidence-2026-12-04.json'), 'utf8')) as {
    events: Array<{ kind: string; roleId?: string; tool?: string; path?: string; wiki_path?: string }>;
  };
  const retrieval = evidence.events.filter(event => event.kind === 'external_wiki_retrieval');
  const roles = new Set(retrieval.map(event => event.roleId));
  assert.deepEqual(roles, new Set(['coordinator', 'spec-architect', 'fullstack-builder', 'qa-security-auditor', 'docs-growth-specialist']));
  assert.equal(evidence.events.filter(event => event.tool === 'wiki_search').length, 0);
  assert.equal(evidence.events.filter(event => event.tool === 'load_skill').length, 0);
  assert.equal(evidence.events.filter(event => event.tool === 'read' && (event.path || event.wiki_path)).length, 0);
});

test('F4 candidate traverses five role nodes and two owner gates in a deterministic offline workflow', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-f4-chain-'));
  const packPath = path.join(root, 'crews', 'mvp-fullstack-ontology-crew');
  await cp(candidateDir, packPath, { recursive: true });
  const pack = await loadCrewPack(packPath);
  const db = new CrewDb(path.join(root, 'data', 'crewos.sqlite'));
  const project = db.createProject({
    title: '合成客户联络看板', demand: '登录后仅本部门可看姓名和手机号', chatId: 'f4-chat', rootId: 'f4-thread',
    ownerId: 'f4-owner', packId: pack.manifest.id, packVersion: pack.manifest.version,
    packHash: await hashPack(packPath), entryNodeId: pack.workflow.entry,
    budgetLimitUsd: pack.manifest.budget.defaultProjectLimitUsd,
    stepLimitUsd: pack.manifest.budget.defaultStepLimitUsd,
  });
  const answers: Record<string, Record<string, string>> = {
    clarify_scope: {
      scope_brief: '# 范围\n登录后仅本部门可见姓名和手机号。来源：合成需求；负责人首关待批准。',
      clarify_questions: '[]',
    },
    design_contract: { system_spec: '# 契约\n登录后仅本部门可读，跨部门 403。\n```ts\nconst access = z.object({ departmentId: z.string() });\n```\n```mermaid\nflowchart LR\n  A[登录] --> B[部门鉴权]\n  B --> C[联系人]\n```' },
    implement_app: {
      app_server: 'export const authorized = (viewer, contact) => viewer.departmentId === contact.departmentId;',
      app_html: '<!doctype html><title>客户联络看板</title>',
      app_tests: 'import { test } from "node:test"; test("跨部门拒绝", () => {});',
    },
    independent_audit: { audit_report: 'VERDICT: PASS\n核对 app/server.mjs、app/public/index.html 与 tests/server.test.mjs；平台独立复跑回执为同源码 8/8。' },
    compose_delivery_doc: { delivery_handbook: '# 使用手册\n登录后仅本部门查看。测试与审计依据以本次回执为准。\n```mermaid\nflowchart LR\n  A[登录] --> B[部门鉴权]\n```' },
  };
  const invoked: string[] = [];
  const executor: RoleExecutor = durablePiMockExecutor(db, async ({ node }) => {
    invoked.push(node.id);
    const artifacts = answers[node.id]!;
    for (const [artifactId, content] of Object.entries(artifacts)) {
      db.emitEvent(project.id, 'agent_tool_call', { nodeId: node.id, roleId: node.role,
        artifactId, tool: 'synthetic_output', status: 'succeeded', sha256: sha256(content) });
    }
    return { costUsd: 0, artifacts };
  });
  const sandbox: NodeSandbox = { runTests: async () => ({ exitCode: 0, timedOut: false, durationMs: 1,
    image: 'synthetic-f4', output: 'ℹ tests 8\nℹ pass 8\nℹ fail 0\n' }) };
  const sink = { sync: async (target: typeof project, artifactId: string) => {
    db.raw.prepare(`INSERT INTO feishu_doc_bindings(project_id,artifact_id,feishu_doc_id,last_synced_ver,last_doc_rev_id)
      VALUES (?,?,?,?,?)`).run(target.id, artifactId, 'f4-synthetic-doc', 1, 1);
    return { docId: 'f4-synthetic-doc', url: 'https://example.invalid/f4', revision: 1 };
  } };
  try {
    const runner = new WorkflowRunner(db, root, pack, executor, undefined, sandbox, sink);
    assert.equal((await runner.resume(project.id)).status, 'waiting_gate');
    assert.throws(() => runner.submitGate(project.id, 'intruder', 'approve'), /GATE_FORBIDDEN/);
    runner.submitGate(project.id, 'f4-owner', 'approve');
    assert.equal((await runner.resume(project.id)).status, 'waiting_gate');
    assert.deepEqual(invoked, ['clarify_scope', 'design_contract', 'implement_app', 'independent_audit', 'compose_delivery_doc']);
    runner.submitGate(project.id, 'f4-owner', 'approve');
    assert.equal((await runner.resume(project.id)).status, 'done');
    const events = db.eventsAfter(0).filter(event => event.project_id === project.id);
    assert.equal(events.filter(event => event.kind === 'gate_decision').length, 2);
    assert.equal(events.filter(event => event.kind === 'audit_sandbox_test').length, 1);
    assert.equal(events.filter(event => event.kind === 'feishu_doc_synced').length, 1);
  } finally { db.close(); }
});
