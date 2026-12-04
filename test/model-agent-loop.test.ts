import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { access, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ModelToolExecutor, ToolExecutionError } from '../apps/server/src/agents/model-tool-executor.js';
import { SandboxInfrastructureError, type NodeSandbox, type SandboxResult } from '../apps/server/src/sandbox/docker-node.js';
import { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { CrewDb } from '../apps/server/src/store/db.js';
import { prepareRoleWorkspace } from '../packages/core-guard/src/access.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { loadCrewPack, validateCrewDefinition } from '../packages/protocol/src/crew.js';
import { docDeliveryClaimFailure } from '../packages/protocol/src/content-validator.js';
import { RoleToolWorkspace } from '../apps/server/src/agents/role-tool-workspace.js';

type ToolCall = { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> };
const use = (id: string, name: string, input: Record<string, unknown>): ToolCall => ({ type: 'tool_use', id, name, input });

function reply(calls: ToolCall[], cost = .001): Response {
  return new Response(JSON.stringify({ model: 'test-model', stop_reason: calls.length ? 'tool_use' : 'end_turn',
    content: calls.length ? calls : [{ type: 'text', text: '完成' }],
    usage: { input_tokens: 10, output_tokens: 20, cost } }), { status: 200 });
}

async function fixture(fetchImpl: typeof fetch, options: { withTest?: boolean; sandbox?: NodeSandbox; nodeId?: string; syncDoc?: boolean } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-agent-loop-'));
  await mkdir(path.join(root, 'crews'));
  await cp(path.join(process.cwd(), 'crews/mvp-brief-spec-crew'), path.join(root, 'crews/mvp-brief-spec-crew'), { recursive: true });
  if (options.syncDoc) {
    const manifestPath = path.join(root, 'crews/mvp-brief-spec-crew/crew.yaml');
    const manifest = await readFile(manifestPath, 'utf8');
    await writeFile(manifestPath, manifest.replace('    syncFeishuDoc: false', '    syncFeishuDoc: true'));
  }
  const pack = await loadCrewPack(path.join(root, 'crews/mvp-brief-spec-crew'));
  const node = pack.workflow.nodes.find((item) => item.id === (options.nodeId ?? 'clarify_scope'))!;
  if (options.withTest) {
    node.validators = [...(node.validators ?? []), 'sandbox_unit_tests_exit_zero'];
    node.validatorConfig = { ...node.validatorConfig, sandbox_unit_tests_exit_zero: {
      sourceArtifacts: ['scope_brief'], minTests: 1, testCommand: ['node', '--test', 'brief/scope-brief.md'],
    } };
    validateCrewDefinition(pack.manifest, pack.workflow);
  }
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const project = db.createProject({ title: '范围测试', demand: '编写范围与澄清问题', chatId: 'chat', rootId: 'root', ownerId: 'owner', packId: pack.manifest.id,
    packVersion: pack.manifest.version, packHash: await hashPack(pack.dir), entryNodeId: node.id,
    budgetLimitUsd: 2, stepLimitUsd: .5 });
  // Direct node tests skip WorkflowRunner's human gate; provide the event that
  // a real run would have persisted before design_contract becomes runnable.
  if (node.id === 'design_contract') db.emitEvent(project.id, 'gate_decision',
    { nodeId: 'gate_kickoff', decision: 'approve', actorId: 'owner', answers: {} });
  const workspace = await prepareRoleWorkspace(root, pack.manifest.id, project.id, node.role!);
  for (const id of node.dependsOnArtifacts ?? []) {
    const artifact = pack.manifest.artifacts.find((item) => item.id === id)!;
    const file = path.join(workspace.artifactsDir, artifact.path);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, id === 'clarify_questions' ? '[]' : '负责人已确认的范围说明');
  }
  const executor = new ModelToolExecutor(db, { baseUrl: 'https://model.test', apiKey: 'test-only', model: 'test-model',
    fetchImpl, sandbox: options.sandbox });
  const controller = new AbortController();
  const execute = () => executor.execute({ project, node, workspace, pack, idempotencyKey: 'test', signal: controller.signal });
  return { root, db, pack, node, project, workspace, controller, execute };
}

test('sandbox visibility failure before a tool node prevents its first model request', async () => {
  let requests = 0, probes = 0;
  const state = await fixture((async () => { requests++; throw new Error('MODEL_MUST_NOT_RUN'); }) as typeof fetch, {
    withTest: true, sandbox: { preflight: async sourceDir => {
      probes++; assert.ok(sourceDir.endsWith('/.agent-tools/clarify_scope'));
      throw new SandboxInfrastructureError('SANDBOX_SOURCE_NOT_VISIBLE');
    }, runTests: async () => { throw new Error('TEST_MUST_NOT_RUN'); } },
  });
  try {
    await assert.rejects(state.execute(), /SANDBOX_SOURCE_NOT_VISIBLE/);
    assert.equal(probes, 1); assert.equal(requests, 0);
  } finally { state.db.close(); }
});

test('sandbox infrastructure failure during test ends the model loop once and preserves incurred cost', async () => {
  let requests = 0, tests = 0;
  const state = await fixture((async () => {
    requests++;
    return reply([use('a', 'load_skill', { skill: 'scope-clarify-and-dispatch' }),
      use('b', 'write_file', { scope: 'output', artifact_id: 'scope_brief', content: '只测基础设施故障分流' }),
      use('c', 'submit_questions', { questions: [] }), use('d', 'test', {})]);
  }) as typeof fetch, { withTest: true, sandbox: {
    preflight: async () => {}, runTests: async () => {
      tests++; throw new SandboxInfrastructureError('SANDBOX_SOURCE_MISMATCH');
    },
  } });
  try {
    const runner = new WorkflowRunner(state.db, state.root, state.pack, { execute: () => state.execute() });
    await assert.rejects(runner.resume(state.project.id), /SANDBOX_SOURCE_MISMATCH/);
    assert.equal(requests, 1); assert.equal(tests, 1);
    assert.equal(state.db.getProject(state.project.id)?.spent_usd, .001);
    const rejected = state.db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='agent_tool_rejected'")
      .get(state.project.id) as { payload_json: string };
    assert.equal(JSON.parse(rejected.payload_json).status, 'failed', 'Infrastructure is not an authorization attack');
    assert.equal(JSON.parse(rejected.payload_json).reason, 'SANDBOX_SOURCE_MISMATCH');
  } finally { state.db.close(); }
});

test('synced Markdown draft repairs a delivery-status claim without rejecting business scope', async () => {
  const falseClaim = '本次未访问或修改任何外部文档系统。';
  const steps = [
    [use('a', 'load_skill', { skill: 'scope-clarify-and-dispatch' }),
      use('b', 'write_file', { scope: 'output', artifact_id: 'scope_brief', content: `# 范围说明\n${falseClaim}\n首期不接入第三方平台。` }),
      use('c', 'submit_questions', { questions: [] })],
    [],
    [use('d', 'edit_file', { scope: 'output', artifact_id: 'scope_brief', before: falseClaim, after: '本说明仅界定业务范围。' })],
    [],
  ];
  const requests: Array<{ system: string; messages: Array<{ content: unknown }> }> = [];
  let index = 0;
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    return reply(steps[index++]!);
  }) as typeof fetch;
  const state = await fixture(fetchImpl, { syncDoc: true });
  try {
    const result = await state.execute();
    assert.doesNotMatch(result.artifacts.scope_brief!, /本次未访问/);
    assert.match(result.artifacts.scope_brief!, /首期不接入第三方平台/);
    assert.match(requests[0]!.system, /文档投递在本节点发布后由系统处理/);
    assert.match(String(requests[0]!.messages[0]!.content), /发布后由系统投递飞书文档/);
    assert.match(String(requests[2]!.messages.at(-1)!.content), /DOC_DELIVERY_STATUS_CLAIM/);
    const rejected = state.db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='agent_draft_rejected'")
      .get(state.project.id) as { payload_json: string };
    assert.equal(JSON.parse(rejected.payload_json).code, 'DOC_DELIVERY_STATUS_CLAIM: scope_brief');
    assert.doesNotMatch(rejected.payload_json, /本次未访问/);
  } finally { state.db.close(); }
});

test('document claim guard distinguishes delivery assertions from external-system requirements', () => {
  const cases = [
    { name: 'W06 first false claim', content: '本次未访问或修改任何外部文档系统。', rejected: true },
    { name: 'W06 second false claim', content: '本说明不代表已在外部文档系统完成原位修改。', rejected: true },
    { name: 'document as object', content: '已修改飞书文档。', rejected: true },
    { name: 'document as prepositional object', content: '已向飞书云文档写入最新范围。', rejected: true },
    { name: 'document as subject', content: '飞书文档已同步。', rejected: true },
    { name: 'temporarily pending', content: '飞书文档暂未同步。', rejected: true },
    { name: 'still pending', content: '飞书文档仍未同步。', rejected: true },
    { name: 'created on Feishu', content: '已经在飞书创建文档。', rejected: true },
    { name: 'sync to document', content: '本次暂未同步到飞书文档。', rejected: true },
    { name: 'delivery result', content: '飞书云文档同步成功。', rejected: true },
    { name: 'generic document pending', content: '文档尚未同步。', rejected: true },
    { name: 'completed sync', content: '云文档尚未完成同步。', rejected: true },
    { name: 'unrelated modified workflow', content: '本次已修改报名流程，飞书文档列出范围与验收点。', rejected: false },
    { name: 'unrelated modified interface', content: '本次已完成接口修改，飞书文档作为交付件。', rejected: false },
    { name: 'Feishu document sync module', content: '本次已修改飞书文档同步模块。', rejected: false },
    { name: 'Feishu document API error handling', content: '本次已更新飞书文档接口的错误处理。', rejected: false },
    { name: 'cloud document permission request flow', content: '首期已更新云文档权限申请流程。', rejected: false },
    { name: 'business scope boundary', content: '首期不接入第三方平台；后续版本需要支持导入外部文档。', rejected: false },
    { name: 'future business requirement', content: '本次已确定需要修改飞书文档的业务范围。', rejected: false },
    { name: 'quoted code example', content: '```md\n飞书文档已同步。\n```\n业务边界不变。', rejected: false },
  ];
  for (const item of cases) {
    assert.equal(docDeliveryClaimFailure('scope_brief', item.content),
      item.rejected ? 'DOC_DELIVERY_STATUS_CLAIM: scope_brief' : undefined, item.name);
  }
});

test('multi-tool turn reads a draft, repairs a failing test by edit, and completes only after retest', async () => {
  const steps = [
    [use('a', 'load_skill', { skill: 'scope-clarify-and-dispatch' }), use('b', 'write_file', { scope: 'scratch', path: 'notes.txt', content: 'DRAFT' })],
    [use('c', 'read_file', { scope: 'scratch', path: 'notes.txt' })],
    [use('d', 'write_file', { scope: 'output', artifact_id: 'scope_brief', content: 'FAIL' })],
    [use('e', 'test', {})],
    [use('f', 'edit_file', { scope: 'output', artifact_id: 'scope_brief', before: 'FAIL', after: 'PASS' })],
    [use('g', 'test', {})],
    [use('h', 'submit_questions', { questions: [] })],
    [],
  ];
  const requests: Array<{ messages: Array<{ role: string; content: unknown }>; tool_choice: unknown;
    tools: Array<{ name: string; input_schema: { properties: { scope?: { enum: string[] } } } }> }> = [];
  let index = 0;
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    return reply(steps[index++]!);
  }) as typeof fetch;
  const commands: string[][] = [];
  const sandbox: NodeSandbox = { async runTests(sourceDir, command, signal): Promise<SandboxResult> {
    signal?.throwIfAborted();
    commands.push([...(command ?? [])]);
    const content = await readFile(path.join(sourceDir, 'brief/scope-brief.md'), 'utf8');
    return { exitCode: content === 'PASS' ? 0 : 1, output: content === 'PASS' ? '1 test passed' : 'expected PASS',
      durationMs: 1, image: 'harness-only', timedOut: false };
  } };
  const state = await fixture(fetchImpl, { withTest: true, sandbox });
  try {
    const result = await state.execute();
    assert.equal(result.artifacts.scope_brief, 'PASS');
    assert.equal(result.artifacts.clarify_questions, '[]');
    assert.equal(result.costUsd, .008);
    assert.deepEqual(commands, [['node', '--test', 'brief/scope-brief.md'], ['node', '--test', 'brief/scope-brief.md']]);
    assert.deepEqual(requests[1]!.tool_choice, { type: 'auto' });
    assert.deepEqual(requests[0]!.tools.find((item) => item.name === 'read_file')?.input_schema.properties.scope?.enum,
      ['wiki', 'scratch', 'output']);
    const firstResults = requests[1]!.messages.at(-1)!.content as Array<{ type: string; tool_use_id: string }>;
    assert.deepEqual(firstResults.map((item) => item.tool_use_id), ['a', 'b']);
    const readResult = (requests[2]!.messages.at(-1)!.content as Array<{ content: string }>)[0]!.content;
    assert.equal(readResult, 'DRAFT');
    const testFailure = (requests[4]!.messages.at(-1)!.content as Array<{ is_error: boolean; content: string }>)[0]!;
    assert.equal(testFailure.is_error, true);
    assert.match(testFailure.content, /expected PASS/);
    assert.equal(state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_tool_call'").get(state.project.id)!.n, 8);
    await assert.rejects(access(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md')));
  } finally { state.db.close(); }
});

test('fresh role workspace reads the pinned role Wiki without copying it into scratch', async () => {
  const steps = [
    [use('a', 'read_file', { scope: 'scratch', path: 'wiki/WIKI.md' })],
    [use('b', 'read_file', { scope: 'wiki', wiki_path: 'wiki/WIKI.md' }),
      use('c', 'load_skill', { skill: 'scope-clarify-and-dispatch' })],
    [use('d', 'write_file', { scope: 'output', artifact_id: 'scope_brief', content: '范围已整理' }),
      use('e', 'submit_questions', { questions: [] })],
    [],
  ];
  const requests: Array<{ system: string; messages: Array<{ content: unknown }>;
    tools: Array<{ name: string; input_schema: { properties: { wiki_path?: { enum: string[] } } } }> }> = [];
  let index = 0;
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    return reply(steps[index++]!);
  }) as typeof fetch;
  const state = await fixture(fetchImpl);
  try {
    await assert.rejects(access(path.join(state.workspace.scratchDir, 'wiki/WIKI.md')));
    const result = await state.execute();
    assert.equal(result.artifacts.scope_brief, '范围已整理');
    assert.match(requests[0]!.system, /scratch 是本项目的空白可写草稿区/);
    assert.ok(requests[0]!.tools.find((item) => item.name === 'read_file')?.input_schema.properties.wiki_path?.enum.includes('wiki/WIKI.md'));
    const missing = (requests[1]!.messages.at(-1)!.content as Array<{ content: string; is_error: boolean }>)[0]!;
    assert.equal(missing.is_error, true);
    assert.match(missing.content, /TOOL_SCRATCH_FILE_MISSING.*scope=wiki/);
    const read = (requests[2]!.messages.at(-1)!.content as Array<{ content: string }>)[0]!;
    const pinnedWiki = await readFile(path.join(state.pack.dir, 'roles/coordinator/wiki/WIKI.md'), 'utf8');
    assert.equal(read.content, pinnedWiki);
    await assert.rejects(access(path.join(state.workspace.scratchDir, 'wiki/WIKI.md')));
  } finally { state.db.close(); }
});

test('wiki_search returns scoped provenance and audits hits without promoting Wiki text into system', async () => {
  const steps = [
    [use('search', 'wiki_search', { query: '范围防膨胀' })],
    [use('skill', 'load_skill', { skill: 'scope-clarify-and-dispatch' }),
      use('brief', 'write_file', { scope: 'output', artifact_id: 'scope_brief', content: '范围说明与风险' }),
      use('questions', 'submit_questions', { questions: [] })],
    [],
  ];
  const requests: Array<{ system: string; messages: Array<{ content: unknown }>;
    tools: Array<{ name: string }> }> = [];
  let step = 0;
  const state = await fixture((async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    return reply(steps[step++]!);
  }) as typeof fetch);
  try {
    const output = await state.execute();
    assert.equal(output.artifacts.scope_brief, '范围说明与风险');
    assert.ok(requests[0]!.tools.some(item => item.name === 'wiki_search'));
    assert.doesNotMatch(requests[0]!.system, /本知识库专门沉淀总协调官/);
    const toolResult = (requests[1]!.messages.at(-1)!.content as Array<{ content: string }>)[0]!;
    const found = JSON.parse(toolResult.content) as { found: boolean; hits: Array<{ refId: string; roleId: string;
      packHash: string; path: string; lineStart: number; pageSha256: string; chunkSha256: string }> };
    assert.equal(found.found, true);
    assert.equal(found.hits[0]!.roleId, 'coordinator');
    assert.equal(found.hits[0]!.packHash, state.project.pack_hash);
    assert.match(found.hits[0]!.refId, /^wiki:[a-f0-9]{64}$/);
    assert.ok(found.hits[0]!.lineStart > 0);
    assert.equal(found.hits[0]!.path, 'wiki/WIKI.md');
    const event = state.db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='agent_tool_call' AND json_extract(payload_json,'$.tool')='wiki_search'")
      .get(state.project.id) as { payload_json: string };
    const audit = JSON.parse(event.payload_json);
    assert.equal(audit.wikiHits[0].refId, found.hits[0]!.refId);
    assert.equal(audit.wikiHits[0].pageSha256, found.hits[0]!.pageSha256);
    assert.equal(audit.wikiHits[0].chunkSha256, found.hits[0]!.chunkSha256);
    assert.equal(state.db.raw.prepare('SELECT count(*) AS n FROM source_ledger WHERE project_id=?').get(state.project.id)!.n, 0);
  } finally { state.db.close(); }
});

test('draft schema failure feeds back to the model for an in-loop edit before publication', async () => {
  const draft = '# 架构契约\n```ts\ninterface Input { title: string }\n```\n```mermaid\nflowchart TD\nA --> B\n```';
  const steps = [
    [use('a', 'load_skill', { skill: 'executable-prd-and-contract' }),
      use('b', 'write_file', { scope: 'output', artifact_id: 'system_spec', content: draft })],
    [],
    [use('c', 'edit_file', { scope: 'output', artifact_id: 'system_spec', before: 'interface Input',
      after: 'const InputSchema = z.object({ title: z.string() });\ninterface Input' })],
    [],
  ];
  const requests: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  let index = 0;
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    return reply(steps[index++]!);
  }) as typeof fetch;
  const state = await fixture(fetchImpl, { nodeId: 'design_contract' });
  try {
    const result = await state.execute();
    assert.match(result.artifacts.system_spec!, /z\.object/);
    assert.match(result.artifacts.system_spec!, /```mermaid/);
    assert.equal(requests.length, 4);
    assert.match(String(requests[2]!.messages.at(-1)!.content), /SCHEMA_REQUIRED: system_spec/);
    assert.equal(state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_draft_rejected'").get(state.project.id)!.n, 1);
    await assert.rejects(access(path.join(state.workspace.artifactsDir, 'specs/system-contract.md')));
  } finally { state.db.close(); }
});

test('a reply cut off at max_tokens is dropped, never executed, and the model is told to write in smaller parts', async () => {
  const truncated = () => new Response(JSON.stringify({ model: 'test-model', stop_reason: 'max_tokens',
    content: [use('cut', 'write_file', { scope: 'output', artifact_id: 'scope_brief', content: '# 被截断的范围' })],
    usage: { input_tokens: 10, output_tokens: 16000, cost: .002 } }), { status: 200 });
  const steps: Array<() => Response> = [
    () => reply([use('a', 'load_skill', { skill: 'scope-clarify-and-dispatch' })]),
    truncated,
    () => reply([use('b', 'write_file', { scope: 'output', artifact_id: 'scope_brief', content: '# 范围说明\n首期只做本地演示。' }),
      use('c', 'submit_questions', { questions: [] })]),
    () => reply([]),
  ];
  const requests: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  let index = 0;
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    return steps[index++]!();
  }) as typeof fetch;
  const state = await fixture(fetchImpl);
  try {
    const result = await state.execute();
    assert.equal(result.artifacts.scope_brief, '# 范围说明\n首期只做本地演示。');
    assert.ok(Math.abs(result.costUsd - .005) < 1e-9);
    assert.equal(requests.length, 4);
    // The cut-off turn is not replayed; the guidance rides on the last user turn so roles still alternate.
    assert.deepEqual(requests[2]!.messages.map((item) => item.role), requests[1]!.messages.map((item) => item.role));
    assert.doesNotMatch(JSON.stringify(requests[2]!.messages), /被截断的范围/);
    assert.match(JSON.stringify(requests[2]!.messages.at(-1)!.content), /单次输出上限.*edit_file/);
    assert.equal(state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_output_truncated'").get(state.project.id)!.n, 1);
  } finally { state.db.close(); }

  const always = (async () => truncated()) as typeof fetch;
  const limited = await fixture(always);
  try {
    await assert.rejects(limited.execute(), (error: unknown) => error instanceof ToolExecutionError
      && error.message === 'AGENT_OUTPUT_TRUNCATED_LIMIT' && Math.abs(error.incurredCostUsd - .01) < 1e-9);
  } finally { limited.db.close(); }
});

test('declared output read through input scope or before writing gets a correctable tool reply', async () => {
  const valid = '# 架构契约\nconst InputSchema = z.object({ title: z.string() });\n```mermaid\nflowchart TD\nA --> B\n```';
  const steps = [
    [use('a', 'load_skill', { skill: 'executable-prd-and-contract' }),
      use('b', 'read_file', { scope: 'input', artifact_id: 'system_spec' })],
    [use('c', 'read_file', { scope: 'output', artifact_id: 'system_spec' })],
    [use('d', 'write_file', { scope: 'output', artifact_id: 'system_spec', content: valid })],
    [],
  ];
  const requests: Array<{ messages: Array<{ content: unknown }> }> = [];
  let index = 0;
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    return reply(steps[index++]!);
  }) as typeof fetch;
  const state = await fixture(fetchImpl, { nodeId: 'design_contract' });
  try {
    const result = await state.execute();
    assert.equal(result.artifacts.system_spec, valid);
    const mismatch = (requests[1]!.messages.at(-1)!.content as Array<{ content: string; is_error?: boolean }>)[1]!;
    assert.equal(mismatch.is_error, true);
    assert.match(mismatch.content, /TOOL_SCOPE_MISMATCH.*read_file scope=output/);
    const missing = (requests[2]!.messages.at(-1)!.content as Array<{ content: string; is_error?: boolean }>)[0]!;
    assert.equal(missing.is_error, true);
    assert.match(missing.content, /TOOL_OUTPUT_FILE_MISSING.*write_file scope=output/);
    assert.equal(state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_tool_rejected' AND json_extract(payload_json,'$.status')='failed'").get(state.project.id)!.n, 2);
  } finally { state.db.close(); }
});

test('malformed tool input tells the model what was received and logs only its shape', async () => {
  const valid = '# 架构契约\nconst InputSchema = z.object({ title: z.string() });\n```mermaid\nflowchart TD\nA --> B\n```';
  const steps = [
    [use('a', 'load_skill', { skill: 'executable-prd-and-contract' }),
      use('b', 'read_file', { scope: 'input', artifact_id: ['scope_brief', 'clarify_questions'] }),
      use('c', 'read_file', { scope: 'input', artifactId: 'scope_brief' })],
    [use('d', 'write_file', { scope: 'output', artifact_id: 'system_spec', content: valid })],
    [],
  ];
  const requests: Array<{ messages: Array<{ content: unknown }> }> = [];
  let index = 0;
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    return reply(steps[index++]!);
  }) as typeof fetch;
  const state = await fixture(fetchImpl, { nodeId: 'design_contract' });
  try {
    await state.execute();
    const [, batch, renamed] = requests[1]!.messages.at(-1)!.content as Array<{ content: string; is_error?: boolean }>;
    assert.match(batch!.content, /TOOL_INPUT_INVALID: artifact_id.*收到 array.*可选 scope_brief, clarify_questions.*只读一个/);
    assert.match(renamed!.content, /TOOL_INPUT_INVALID: artifact_id.*缺少该字段/);
    const rejected = state.db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='agent_tool_rejected' ORDER BY seq")
      .all(state.project.id).map((row) => JSON.parse((row as { payload_json: string }).payload_json) as Record<string, unknown>);
    assert.deepEqual(rejected.map((item) => item.reason), ['TOOL_INPUT_INVALID', 'TOOL_INPUT_INVALID']);
    assert.deepEqual(rejected.map((item) => item.inputShape), [{ scope: 'string', artifact_id: 'array' }, { scope: 'string', artifactId: 'string' }]);
    assert.doesNotMatch(JSON.stringify(rejected), /scope_brief/);
  } finally { state.db.close(); }
});

test('tool fence denies traversal, undeclared input, symlink, arbitrary test command and unknown tools', async () => {
  const cases: Array<{ call: ToolCall; error: RegExp; withTest?: boolean }> = [
    { call: use('a', 'read_file', { scope: 'scratch', path: '../secret.txt' }), error: /TOOL_SCRATCH_PATH_DENIED/ },
    { call: use('a', 'read_file', { scope: 'input', artifact_id: 'system_spec' }), error: /TOOL_INPUT_NOT_DECLARED/ },
    { call: use('a', 'read_file', { scope: 'scratch', path: 'leak/secret.txt' }), error: /SYMLINK_PATH/ },
    { call: use('a', 'read_file', { scope: 'wiki', wiki_path: 'wiki/private.md' }), error: /TOOL_WIKI_PATH_DENIED/ },
    { call: use('a', 'test', { command: 'rm -rf /' }), error: /TOOL_COMMAND_DENIED/, withTest: true },
    { call: use('a', 'shell', { command: 'echo bad' }), error: /MODEL_TOOL_UNKNOWN/ },
  ];
  for (const item of cases) {
    const fetchImpl = (async () => reply([item.call])) as typeof fetch;
    const sandbox: NodeSandbox = { async runTests() { throw new Error('must not run'); } };
    const state = await fixture(fetchImpl, { withTest: item.withTest, sandbox });
    try {
      await writeFile(path.join(state.root, 'secret.txt'), 'secret');
      await symlink(state.root, path.join(state.workspace.scratchDir, 'leak'));
      await assert.rejects(state.execute(), item.error);
      await assert.rejects(access(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md')));
    } finally { state.db.close(); }
  }
});

test('duplicate IDs and tool-call cap reject a whole batch before any tool executes', async () => {
  for (const duplicate of [true, false]) {
    const fetchImpl = (async () => reply([
      use('a', 'write_file', { scope: 'scratch', path: 'first.txt', content: 'one' }),
      use(duplicate ? 'a' : 'b', 'write_file', { scope: 'scratch', path: 'second.txt', content: 'two' }),
    ])) as typeof fetch;
    const state = await fixture(fetchImpl);
    if (!duplicate) state.node.agentLimits = { maxToolCalls: 1 };
    try {
      await assert.rejects(state.execute(), duplicate ? /MODEL_TOOL_ID_DUPLICATE_OR_INVALID/ : /AGENT_TOOL_CALL_LIMIT/);
      await assert.rejects(access(path.join(state.workspace.scratchDir, 'first.txt')));
      assert.equal(state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_tool_call'").get(state.project.id)!.n, 0);
    } finally { state.db.close(); }
  }
});

test('round and duration limits stop a model loop with incurred fees preserved', async () => {
  let count = 0;
  const repeated = (async () => reply([use(`id-${++count}`, 'load_skill', { skill: 'scope-clarify-and-dispatch' })])) as typeof fetch;
  const rounds = await fixture(repeated);
  rounds.node.agentLimits = { maxRounds: 2 };
  try {
    await assert.rejects(rounds.execute(), (error: unknown) => error instanceof ToolExecutionError
      && error.message === 'AGENT_ROUND_LIMIT' && error.incurredCostUsd === .002);
  } finally { rounds.db.close(); }

  const waiting = ((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
  })) as typeof fetch;
  const duration = await fixture(waiting);
  duration.node.agentLimits = { maxDurationMs: 20 };
  try { await assert.rejects(duration.execute(), /AGENT_TIME_LIMIT/); }
  finally { duration.db.close(); }
});

test('stop during an in-flight declared test aborts the tool and retains prior model fees', async () => {
  let calls = 0;
  const fetchImpl = (async () => reply(++calls === 1
    ? [use('a', 'load_skill', { skill: 'scope-clarify-and-dispatch' }),
      use('b', 'write_file', { scope: 'output', artifact_id: 'scope_brief', content: 'draft' }),
      use('c', 'submit_questions', { questions: [] })]
    : [use('d', 'test', {})])) as typeof fetch;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const sandbox: NodeSandbox = { runTests(_source, _command, signal) {
    entered();
    return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } };
  const state = await fixture(fetchImpl, { withTest: true, sandbox });
  try {
    const running = state.execute();
    await started;
    state.controller.abort(new Error('PROJECT_STOPPED'));
    await assert.rejects(running, (error: unknown) => error instanceof ToolExecutionError
      && error.message === 'MODEL_ABORTED' && error.incurredCostUsd === .002);
    await assert.rejects(access(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md')));
  } finally { state.db.close(); }
});

type AdoptionRequest = { system: string; messages: Array<{ role: string; content: unknown }>;
  tools: Array<{ name: string; input_schema: { properties: { artifact_id?: { enum: string[] } } } }> };

async function stagedFullstack(respond: (request: AdoptionRequest, index: number) => Response) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-adopt-loop-'));
  const pack = await loadCrewPack(path.resolve('crews/mvp-fullstack-crew'));
  const node = pack.workflow.nodes.find((item) => item.id === 'implement_app')!;
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const project = db.createProject({ title: '草稿采纳夹具', demand: '只验证声明产物草稿复用', chatId: 'fixture',
    rootId: 'fixture-root', ownerId: 'owner', packId: pack.manifest.id, packVersion: pack.manifest.version,
    packHash: await hashPack(pack.dir), entryNodeId: node.id, budgetLimitUsd: 2, stepLimitUsd: .5 });
  db.emitEvent(project.id, 'gate_decision', { nodeId: 'gate_kickoff', decision: 'approve', actorId: 'owner', answers: {} });
  const workspace = await prepareRoleWorkspace(root, pack.manifest.id, project.id, node.role!, pack.dir);
  for (const id of node.dependsOnArtifacts ?? []) {
    const declaration = pack.manifest.artifacts.find((item) => item.id === id)!;
    const file = path.join(workspace.artifactsDir, declaration.path);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, id === 'clarify_questions' ? '[]' : '# 已确认的合成上游资料');
  }
  const prior: Record<string, string> = {
    app_server: 'export const sum = (a, b) => a - b;\n',
    app_html: '<!doctype html><html><body><main>已有页面</main></body></html>\n',
    app_tests: 'import test from "node:test";\ntest("sum", () => {});\n',
  };
  const old = new RoleToolWorkspace(workspace, pack, node);
  await old.prepare();
  for (const id of node.outputs ?? []) await old.writeOutput(id, prior[id]!);
  const requests: AdoptionRequest[] = [];
  let testRuns = 0;
  const sandbox: NodeSandbox = { preflight: async () => {}, runTests: async () => {
    testRuns++;
    return { exitCode: 0, output: 'fixture pass', durationMs: 1, image: 'fixture', timedOut: false };
  } };
  const executor = new ModelToolExecutor(db, { baseUrl: 'https://model.test', apiKey: 'test-only', model: 'test-model',
    sandbox, fetchImpl: (async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as AdoptionRequest;
      requests.push(request);
      return respond(request, requests.length - 1);
    }) as typeof fetch });
  const execute = () => executor.execute({ project, node, workspace, pack,
    idempotencyKey: 'staged-adoption', signal: new AbortController().signal });
  return { root, pack, node, db, project, workspace, prior, requests, execute,
    get testRuns() { return testRuns; },
    async close() { db.close(); await rm(root, { recursive: true, force: true }); } };
}

test('a new model loop reads and adopts unchanged staged outputs while editing only one output', async () => {
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const state = await stagedFullstack((request, index) => {
    if (index === 0) return reply([
      use('skill', 'load_skill', { skill: 'tdd-slice-implementation' }),
      use('server', 'read_file', { scope: 'output', artifact_id: 'app_server' }),
      use('html', 'read_file', { scope: 'output', artifact_id: 'app_html' }),
      use('tests', 'read_file', { scope: 'output', artifact_id: 'app_tests' }),
    ]);
    if (index === 1) {
      const results = request.messages.at(-1)!.content as Array<{ tool_use_id: string; content: string }>;
      for (const [toolId, artifactId] of [['server', 'app_server'], ['html', 'app_html'], ['tests', 'app_tests']] as const) {
        assert.match(results.find((item) => item.tool_use_id === toolId)!.content,
          new RegExp(`^sha256=${hash(state.prior[artifactId]!)}; bytes=`));
      }
      return reply([
        use('adopt-html', 'adopt_output', { artifact_id: 'app_html', expected_sha256: hash(state.prior.app_html!) }),
        use('adopt-tests', 'adopt_output', { artifact_id: 'app_tests', expected_sha256: hash(state.prior.app_tests!) }),
        use('edit-server', 'edit_file', { scope: 'output', artifact_id: 'app_server', before: 'a - b', after: 'a + b' }),
      ]);
    }
    if (index === 2) return reply([use('fresh-test', 'test', {})]);
    return reply([]);
  });
  try {
    const result = await state.execute();
    assert.equal(result.artifacts.app_server, state.prior.app_server!.replace('a - b', 'a + b'));
    assert.equal(result.artifacts.app_html, state.prior.app_html);
    assert.equal(result.artifacts.app_tests, state.prior.app_tests);
    assert.equal(state.testRuns, 1);
    assert.equal(state.requests.length, 4);
    assert.match(state.requests[0]!.system, /read_file scope=output.*adopt_output/);
    assert.deepEqual(state.requests[0]!.tools.find((item) => item.name === 'adopt_output')?.input_schema.properties.artifact_id?.enum,
      state.node.outputs);
    assert.equal((state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_tool_call' AND json_extract(payload_json,'$.tool')='adopt_output'")
      .get(state.project.id) as { n: number }).n, 2);
    assert.equal((state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_tool_call' AND json_extract(payload_json,'$.tool')='write_file'")
      .get(state.project.id) as { n: number }).n, 0);
    for (const id of ['app_html', 'app_tests']) {
      const declaration = state.pack.manifest.artifacts.find((item) => item.id === id)!;
      assert.deepEqual(await readFile(path.join(state.workspace.scratchDir, '.agent-tools', state.node.id, declaration.path)),
        Buffer.from(state.prior[id]!, 'utf8'));
    }
  } finally { await state.close(); }
});

test('reading an old output without adoption does not satisfy this attempt outputs', async () => {
  const state = await stagedFullstack((_request, index) => index === 0
    ? reply([use('skill', 'load_skill', { skill: 'tdd-slice-implementation' }),
      use('read', 'read_file', { scope: 'output', artifact_id: 'app_server' })]) : reply([]));
  try {
    await assert.rejects(state.execute(), /MODEL_TOOL_REQUIRED: missing=app_server,app_html,app_tests/);
    assert.equal(state.testRuns, 0);
  } finally { await state.close(); }
});

test('adopting a test source after a pass requires another fresh declared test', async () => {
  const state = await stagedFullstack((_request, index) => {
    const hash = (id: string) => createHash('sha256').update(state.prior[id]!).digest('hex');
    if (index === 0) return reply([use('skill', 'load_skill', { skill: 'tdd-slice-implementation' }),
      ...['app_server', 'app_html', 'app_tests'].map((id) => use(`adopt-${id}`, 'adopt_output',
        { artifact_id: id, expected_sha256: hash(id) }))]);
    if (index === 1) return reply([use('test', 'test', {})]);
    if (index === 2) return reply([use('late-adopt', 'adopt_output',
      { artifact_id: 'app_html', expected_sha256: hash('app_html') })]);
    return reply([]);
  });
  try {
    await assert.rejects(state.execute(), /MODEL_TOOL_REQUIRED: missing=; skills=; test=true/);
    assert.equal(state.testRuns, 1);
  } finally { await state.close(); }
});
