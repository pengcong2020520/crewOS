import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgentSession, AgentSessionEvent, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { type JsonValue, validateToolArguments } from '@earendil-works/pi-ai';
import { createPrivateSession, PiAgentExecutor, safePiTimeoutDiagnostic } from '../apps/server/src/agents/pi-agent-executor.js';
import { buildExternalRoleContext } from '../apps/server/src/agents/external-role-context.js';
import { evaluateAcceptanceResponse, validateAcceptanceSpec, type AcceptanceSpec } from '../apps/server/src/eval/delivery-acceptance.js';
import { RuntimeExecutionError } from '../apps/server/src/agents/runtime-error.js';
import type { NodeSandbox, SandboxResult } from '../apps/server/src/sandbox/docker-node.js';
import { CrewDb } from '../apps/server/src/store/db.js';
import { prepareRoleWorkspace } from '../packages/core-guard/src/access.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { hashSourceArtifacts } from '../packages/protocol/src/source-hash.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { collectPackFiles } from '../packages/cli/src/pack.js';
import { validatePackAssets } from '../packages/cli/src/doctor.js';

type Step = (session: FakeSession, prompt: string) => Promise<void>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

class FakeSession {
  private readonly listeners = new Set<(event: AgentSessionEvent) => void>();
  private readonly toolController = new AbortController();
  private readonly active = new Set<Promise<unknown>>();
  readonly calls: string[] = [];
  readonly prompts: string[] = [];
  aborted = false;
  disposed = false;
  constructor(readonly tools: ToolDefinition[], readonly step: Step,
    readonly onAbort?: (session: FakeSession) => Promise<void>) {}
  subscribe(listener: (event: AgentSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(event: AgentSessionEvent): void { for (const listener of this.listeners) listener(event); }
  async call(name: string, id: string, args: Record<string, unknown>) {
    this.calls.push(name);
    this.emit({ type: 'tool_execution_start', toolName: name, toolCallId: id, args } as AgentSessionEvent);
    const tool = this.tools.find((item) => item.name === name);
    assert.ok(tool, `missing ${name}`);
    const pending = tool.execute(id, args, this.toolController.signal, undefined, {} as never);
    this.active.add(pending);
    try { return await pending; }
    finally { this.active.delete(pending); }
  }
  charge(cost = .002, model = 'gpt-6-luna', fromProvider = true): void {
    this.emit({ type: 'message_end', message: { role: 'assistant', model,
      usage: { input: 100, output: 30, cacheRead: 10, cacheWrite: 0,
        cost: { total: cost, totalFromProvider: fromProvider } }, stopReason: 'stop' } } as AgentSessionEvent);
  }
  async prompt(prompt: string): Promise<void> { this.prompts.push(prompt); await this.step(this, prompt); }
  async abort(): Promise<void> {
    if (this.aborted) return;
    this.aborted = true;
    this.toolController.abort(new Error('PI_SESSION_ABORTED'));
    await Promise.allSettled([...this.active]);
    await this.onAbort?.(this);
  }
  dispose(): void { this.disposed = true; }
}

async function fixture(step: Step, options: { pack?: 'mvp-brief-spec-crew' | 'mvp-fullstack-crew';
  nodeId?: 'clarify_scope' | 'design_contract' | 'implement_app' | 'independent_audit';
  sandbox?: NodeSandbox; onAbort?: (session: FakeSession) => Promise<void>;
  deadlineSignal?: AbortSignal; apiKey?: string; syncDoc?: boolean;
  mutatePack?: (packDir: string) => Promise<void>;
  createSession?: NonNullable<ConstructorParameters<typeof PiAgentExecutor>[1]['createSession']> } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-pi-port-'));
  const sourcePack = path.join(process.cwd(), 'crews', options.pack ?? 'mvp-brief-spec-crew');
  const packDir = options.mutatePack ? path.join(root, 'crews', path.basename(sourcePack)) : sourcePack;
  if (options.mutatePack) {
    await cp(sourcePack, packDir, { recursive: true });
    await options.mutatePack(packDir);
  }
  const pack = await loadCrewPack(packDir);
  if (options.syncDoc) pack.manifest.artifacts.find((item) => item.id === 'scope_brief')!.syncFeishuDoc = true;
  const node = pack.workflow.nodes.find((item) => item.id === (options.nodeId ?? 'clarify_scope'))!;
  const role = pack.manifest.roles.find((item) => item.id === node.role)!;
  // PR1 has no runtime admission or router changes. Exercise the executor directly.
  role.runtime = 'pi';
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const project = db.createProject({ title: 'Pi offline harness', demand: '生成合成声明产物',
    chatId: 'test-chat', rootId: 'test-root', ownerId: 'owner', packId: pack.manifest.id,
    packVersion: pack.manifest.version, packHash: await hashPack(pack.dir), entryNodeId: node.id,
    budgetLimitUsd: 2.5, stepLimitUsd: .45 });
  const workspace = await prepareRoleWorkspace(root, pack.manifest.id, project.id, role.id, pack.dir);
  if (node.id !== 'clarify_scope') {
    db.emitEvent(project.id, 'gate_decision', {
      nodeId: 'gate_kickoff', actorId: 'owner', decision: 'approve', answers: {},
    });
    const contents: Record<string, string> = {
      scope_brief: '合成范围基线', clarify_questions: '[]',
      system_spec: 'const Page = z.object({ status: z.number() });',
    };
    for (const id of node.dependsOnArtifacts ?? []) {
      const artifact = pack.manifest.artifacts.find((item) => item.id === id)!;
      const file = path.join(workspace.artifactsDir, artifact.path);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, contents[id] ?? '合成输入');
    }
  }
  const sessions: FakeSession[] = [];
  const factoryInputs: Array<{ cwd: string; agentDir: string; tools: ToolDefinition[]; systemPrompt: string }> = [];
  const executor = new PiAgentExecutor(db, { providerId: 'opencode-go', modelId: 'gpt-6-luna',
    apiKey: options.apiKey ?? 'fixture',
    sandbox: options.sandbox, deadlineSignal: options.deadlineSignal,
    createSession: async (input) => {
      factoryInputs.push(input);
      if (options.createSession) return options.createSession(input);
      const session = new FakeSession(input.tools, step, options.onAbort);
      sessions.push(session);
      return session as unknown as AgentSession;
    } });
  const controller = new AbortController();
  return { root, pack, node, db, project, workspace, sessions, factoryInputs, controller, executor,
    execute: () => executor.execute({ project, node, workspace, pack,
      idempotencyKey: `${project.id}:${node.id}`, signal: controller.signal }),
    close: async () => { db.close(); await rm(root, { recursive: true, force: true }); } };
}

async function failed(call: () => Promise<unknown>): Promise<RuntimeExecutionError> {
  try { await call(); assert.fail('expected Pi failure'); }
  catch (error) { assert.ok(error instanceof RuntimeExecutionError); return error; }
}

async function prepareAppOutputs(session: FakeSession, server = 'export function status() { return 200; }') {
  await session.call('load_skill', 'skill', { skill: 'tdd-slice-implementation' });
  await session.call('write_file', 'server', { scope: 'output', artifact_id: 'app_server', content: server });
  await session.call('write_file', 'html', { scope: 'output', artifact_id: 'app_html', content: '<!doctype html><title>Pi</title>' });
  await session.call('write_file', 'tests', { scope: 'output', artifact_id: 'app_tests',
    content: "import { test } from 'node:test'; test('status', () => {});" });
}

test('Pi and Codex show architects the same valid acceptance example that detects empty reads after restart', async t => {
  const state = await fixture(async () => { throw new Error('CAPTURE_PROMPT_ONLY'); },
    { pack: 'mvp-fullstack-crew', nodeId: 'design_contract' });
  t.after(() => state.close());
  const { project, node, workspace, pack, db } = state;
  const external = await buildExternalRoleContext(db, { project, node, workspace, pack,
    idempotencyKey: 'inspect-acceptance', signal: state.controller.signal });
  await failed(state.execute);
  function example(prompt: string): AcceptanceSpec {
    const line = prompt.split('\n').find(value => value.startsWith('{"schemaVersion":1,"id":"'));
    assert.ok(line, 'missing executable acceptance example');
    const spec = JSON.parse(line) as AcceptanceSpec;
    validateAcceptanceSpec(spec);
    return spec;
  }
  const spec = example(state.sessions[0]!.prompts[0]!);
  assert.deepEqual(example(external.prompt), spec);
  const read = spec.phases.find(phase => phase.restart)?.requests.find(request =>
    request.method === 'GET' && request.required !== false && request.expect.json?.equals !== undefined);
  assert.ok(read);
  const ok = new Response(null, { status: 200 });
  assert.ok(evaluateAcceptanceResponse(read, ok, ''));
  assert.ok(evaluateAcceptanceResponse(read, ok, '{"value":"stale"}'));
  assert.equal(evaluateAcceptanceResponse(read, ok, '{"value":"example"}'), undefined);
});

test('pinned Pi SDK creates an in-memory private session with only declared tools', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-pi-sdk-'));
  try {
    const agentDir = path.join(root, 'agent');
    await mkdir(agentDir);
    const tool: ToolDefinition = { name: 'declared_only', label: 'declared_only', description: 'Harness tool',
      parameters: Type.Object({}), execute: async () => ({ content: [{ type: 'text', text: 'ok' }], details: undefined }) };
    const session = await createPrivateSession({ cwd: root, agentDir, systemPrompt: 'Isolated harness',
      tools: [tool], providerId: 'opencode-go', modelId: 'gpt-6-luna', apiKey: 'fixture',
      signal: AbortSignal.timeout(5_000) });
    try {
      assert.equal(session.model?.id, 'gpt-6-luna');
      assert.deepEqual(session.state.tools.map((item) => item.name), ['declared_only']);
      assert.equal(session.resourceLoader.getSkills().skills.length, 0);
      assert.equal(session.resourceLoader.getAgentsFiles().agentsFiles.length, 0);
      assert.equal(session.settingsManager.getCompactionEnabled(), false);
      assert.equal(session.settingsManager.getRetryEnabled(), false);
      assert.equal(session.settingsManager.getProviderRetrySettings().maxRetries, 0);
      assert.equal(session.settingsManager.getCacheWarmingMode(), 'off');
    } finally { session.dispose(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Pi uses a private directory and declared read, write, edit, and question tools', async () => {
  const state = await fixture(async (session) => {
    await session.call('load_skill', 'skill-1', { skill: 'scope-clarify-and-dispatch' });
    await session.call('write_file', 'scratch-1', { scope: 'scratch', path: 'notes.txt', content: '初稿' });
    const scratch = await session.call('read_file', 'scratch-2', { scope: 'scratch', path: 'notes.txt' });
    assert.match(JSON.stringify(scratch), /初稿/);
    await session.call('edit_file', 'scratch-3', { scope: 'scratch', path: 'notes.txt', before: '初稿', after: '终稿' });
    await session.call('write_file', 'output-1', { scope: 'output', artifact_id: 'scope_brief', content: 'Pi 范围说明' });
    await session.call('submit_questions', 'questions-1', { questions: [] });
    session.charge();
  });
  try {
    const result = await state.execute();
    assert.equal(result.artifacts.scope_brief, 'Pi 范围说明');
    assert.equal(result.artifacts.clarify_questions, '[]');
    assert.equal(result.costUsd, .002);
    assert.equal(await readFile(path.join(state.workspace.scratchDir, 'notes.txt'), 'utf8'), '终稿');
    assert.deepEqual(state.factoryInputs[0]!.tools.map((tool) => tool.name),
      ['load_skill', 'wiki_search', 'read_file', 'write_file', 'edit_file', 'adopt_output', 'submit_questions']);
    assert.ok(state.factoryInputs[0]!.tools.every((tool) => tool.executionMode === 'sequential'));
    assert.ok(state.factoryInputs[0]!.cwd.startsWith(state.workspace.scratchDir + path.sep));
    assert.notEqual(state.factoryInputs[0]!.agentDir, state.workspace.homeDir);
    assert.deepEqual((await readdir(state.workspace.scratchDir)).filter((name) => name.startsWith('.pi-')), []);
    assert.equal(state.sessions[0]!.disposed, true);
  } finally { await state.close(); }
});

test('Pi Wiki search returns pinned citations and audits scoped retrieval without prompt injection', async () => {
  const state = await fixture(async (session, prompt) => {
    assert.doesNotMatch(prompt, /本知识库专门沉淀总协调官/);
    const result = await session.call('wiki_search', 'wiki-search', { query: '范围防膨胀' });
    const searchText = result.content[0]!;
    assert.equal(searchText.type, 'text');
    const found = JSON.parse((searchText as { type: 'text'; text: string }).text) as { found: boolean; hits: Array<{
      refId: string; packHash: string; roleId: string; path: string; lineStart: number;
      pageSha256: string; chunkSha256: string }> };
    assert.equal(found.found, true);
    assert.equal(found.hits[0]!.packHash, state.project.pack_hash);
    assert.equal(found.hits[0]!.roleId, 'coordinator');
    assert.match(found.hits[0]!.refId, /^wiki:[a-f0-9]{64}$/);
    assert.ok(found.hits[0]!.lineStart > 0);
    const page = await session.call('read_file', 'wiki-read', { scope: 'wiki', wiki_path: found.hits[0]!.path });
    assert.match((page.content[0]! as { type: 'text'; text: string }).text, /本知识库专门沉淀总协调官/);
    await assert.rejects(session.call('read_file', 'wiki-escape', { scope: 'wiki', wiki_path: '../other/wiki/WIKI.md' }),
      /PI_WIKI_PATH_DENIED/);
    await session.call('load_skill', 'skill', { skill: 'scope-clarify-and-dispatch' });
    await session.call('write_file', 'scope', { scope: 'output', artifact_id: 'scope_brief', content: '范围与风险' });
    await session.call('submit_questions', 'questions', { questions: [] });
    session.charge();
  });
  try {
    const result = await state.execute();
    assert.equal(result.artifacts.scope_brief, '范围与风险');
    const row = state.db.raw.prepare(`SELECT payload_json FROM project_events WHERE project_id=?
      AND kind='agent_tool_call' AND json_extract(payload_json,'$.tool')='wiki_search'`).get(state.project.id) as {
      payload_json: string };
    const audit = JSON.parse(row.payload_json) as { wikiHits: Array<{ refId: string; pageSha256: string;
      chunkSha256: string }>; packHash: string };
    assert.equal(audit.packHash, state.project.pack_hash);
    assert.match(audit.wikiHits[0]!.refId, /^wiki:[a-f0-9]{64}$/);
    assert.match(audit.wikiHits[0]!.pageSha256, /^[a-f0-9]{64}$/);
    assert.match(audit.wikiHits[0]!.chunkSha256, /^[a-f0-9]{64}$/);
    assert.equal(state.db.raw.prepare('SELECT count(*) AS n FROM source_ledger WHERE project_id=?')
      .get(state.project.id)!.n, 0);
  } finally { await state.close(); }
});

test('Pi reads pinned skill references only after loading the declared skill', async () => {
  const state = await fixture(async (session, prompt) => {
    assert.doesNotMatch(prompt, /REFERENCE_ONLY_MARKER/);
    await assert.rejects(session.call('read_skill_reference', 'early',
      { skill: 'scope-clarify-and-dispatch', reference: 'scope-guide.md' }), /PI_SKILL_REFERENCE_DENIED/);
    const skill = await session.call('load_skill', 'skill', { skill: 'scope-clarify-and-dispatch' });
    assert.match(JSON.stringify(skill), /scope-guide\.md/);
    const reference = await session.call('read_skill_reference', 'reference',
      { skill: 'scope-clarify-and-dispatch', reference: 'scope-guide.md' });
    assert.match(JSON.stringify(reference), /REFERENCE_ONLY_MARKER/);
    await assert.rejects(session.call('read_skill_reference', 'escape',
      { skill: 'scope-clarify-and-dispatch', reference: '../scope-guide.md' }), /PI_SKILL_REFERENCE_DENIED/);
    await assert.rejects(session.call('read_skill_reference', 'other',
      { skill: 'not-declared', reference: 'scope-guide.md' }), /PI_SKILL_REFERENCE_DENIED/);
    await session.call('write_file', 'scope', { scope: 'output', artifact_id: 'scope_brief', content: '合法范围' });
    await session.call('submit_questions', 'questions', { questions: [] });
    session.charge();
  }, { mutatePack: async (packDir) => {
    const refs = path.join(packDir, 'roles/coordinator/skills/scope-clarify-and-dispatch/references');
    await mkdir(refs, { recursive: true });
    await writeFile(path.join(refs, 'scope-guide.md'), 'REFERENCE_ONLY_MARKER\n');
  } });
  try {
    assert.equal(state.factoryInputs.length, 0);
    await state.execute();
    assert.ok(state.factoryInputs[0]!.tools.some((tool) => tool.name === 'read_skill_reference'));
  } finally { await state.close(); }
});

test('pinned Pi project loads a pack with many large references without reading unused content', async () => {
  const marker = 'UNUSED_REFERENCE_CONTENT_MUST_NOT_BE_LOADED';
  const state = await fixture(async (session, prompt) => {
    assert.doesNotMatch(prompt, /UNUSED_REFERENCE_CONTENT_MUST_NOT_BE_LOADED/);
    const skill = await session.call('load_skill', 'skill', { skill: 'scope-clarify-and-dispatch' });
    assert.match(JSON.stringify(skill), /large-guide\.md/);
    assert.doesNotMatch(JSON.stringify(skill), /UNUSED_REFERENCE_CONTENT_MUST_NOT_BE_LOADED/);
    assert.doesNotMatch(JSON.stringify(skill), /unused-skill-guide\.md/);
    await session.call('write_file', 'scope', { scope: 'output', artifact_id: 'scope_brief', content: '旧项目仍可交付' });
    await session.call('submit_questions', 'questions', { questions: [] });
    session.charge();
  }, { mutatePack: async (packDir) => {
    const manifestFile = path.join(packDir, 'crew.yaml');
    const manifest = await readFile(manifestFile, 'utf8');
    await writeFile(manifestFile, manifest.replace('skills: [scope-clarify-and-dispatch]',
      'skills: [scope-clarify-and-dispatch, legacy-skill]'));
    const refs = path.join(packDir, 'roles/coordinator/skills/scope-clarify-and-dispatch/references');
    await mkdir(refs, { recursive: true });
    await Promise.all(Array.from({ length: 16 }, (_, index) =>
      writeFile(path.join(refs, `ref-${index}.md`), `Reference ${index}\n`)));
    await writeFile(path.join(refs, 'large-guide.md'), `${marker}\n${'x'.repeat(65_000)}`);
    await writeFile(path.join(refs, 'unread-legacy.md'), Buffer.from([0xff]));
    const legacy = path.join(packDir, 'roles/coordinator/skills/legacy-skill');
    await mkdir(path.join(legacy, 'references'), { recursive: true });
    await writeFile(path.join(legacy, 'SKILL.md'),
      `# Legacy skill\n## 触发条件\n其他节点。\n## 执行步骤\n只处理声明任务。\n## 正反例对照\n正例遵守范围；反例拒绝越界。\n## 交付验收清单\n核对产物。\n${'说明'.repeat(260)}`);
    await writeFile(path.join(legacy, 'references/unused-skill-guide.md'), Buffer.from([0xff]));
  } });
  try {
    const references = (await collectPackFiles(state.pack.dir)).filter((file) => file.path.includes('/references/'));
    assert.equal(references.length, 19, 'the existing packer permits selected and unselected reference files');
    assert.deepEqual(await validatePackAssets(state.pack), { ok: true, issues: [] });
    assert.equal(state.project.pack_hash, await hashPack(state.pack.dir));
    const result = await state.execute();
    assert.equal(result.artifacts.scope_brief, '旧项目仍可交付');
  } finally { await state.close(); }
});

test('Pi validates Wiki human markers before starting a session', async () => {
  const state = await fixture(async () => { assert.fail('model must not start'); }, { mutatePack: async (packDir) => {
    await writeFile(path.join(packDir, 'roles/coordinator/wiki/WIKI.md'),
      '# Locked\n<!-- crewos:human:start -->\nUnclosed');
  } });
  try {
    await assert.rejects(state.execute(), /WIKI_HUMAN_MARKER/);
    assert.equal(state.sessions.length, 0);
  } finally { await state.close(); }
});

test('Pi keeps a large valid Wiki out of the bounded first request', async () => {
  const marker = 'WIKI_FULL_TEXT_MUST_STAY_OUT_OF_REQUEST';
  const state = await fixture(async (session, prompt) => {
    assert.doesNotMatch(prompt, /WIKI_FULL_TEXT_MUST_STAY_OUT_OF_REQUEST/);
    assert.ok(Buffer.byteLength(prompt, 'utf8') < 180_000);
    await session.call('load_skill', 'skill', { skill: 'scope-clarify-and-dispatch' });
    await session.call('write_file', 'scope', { scope: 'output', artifact_id: 'scope_brief', content: '有界范围' });
    await session.call('submit_questions', 'questions', { questions: [] });
    session.charge();
  }, { mutatePack: async (packDir) => {
    const wikiDir = path.join(packDir, 'roles/coordinator/wiki');
    for (let n = 0; n < 4; n++) await writeFile(path.join(wikiDir, `large-${n}.md`),
      `# Large ${n}\n${marker}\n${'x'.repeat(58_000)}`);
  } });
  try {
    const result = await state.execute();
    assert.equal(result.artifacts.scope_brief, '有界范围');
    const serialized = JSON.stringify({ system: state.factoryInputs[0]!.systemPrompt,
      prompt: state.sessions[0]!.prompts[0],
      tools: state.factoryInputs[0]!.tools.map(({ name, description, parameters }) =>
        ({ name, description, parameters })) });
    assert.ok(Buffer.byteLength(serialized, 'utf8') < 256 * 1024);
    assert.doesNotMatch(serialized, /WIKI_FULL_TEXT_MUST_STAY_OUT_OF_REQUEST/);
  } finally { await state.close(); }
});

test('the real Pi SDK sends a bounded first request with a large valid Wiki', async () => {
  const marker = 'WIKI_FULL_TEXT_MUST_STAY_OUT_OF_REAL_REQUEST';
  const requests: string[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      requests.push(body);
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'fixture stop after request capture' } }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let state: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    state = await fixture(async () => { assert.fail('fake session must not start'); }, {
      mutatePack: async (packDir) => {
        const wikiDir = path.join(packDir, 'roles/coordinator/wiki');
        for (let n = 0; n < 4; n++) await writeFile(path.join(wikiDir, `large-${n}.md`),
          `# Large ${n}\n${marker}\n${'x'.repeat(58_000)}`);
      },
      createSession: input => createPrivateSession({ ...input, baseUrl }),
    });
    await failed(state.execute);
    assert.equal(requests.length, 1);
    assert.ok(Buffer.byteLength(requests[0]!, 'utf8') < 256 * 1024);
    assert.doesNotMatch(requests[0]!, /WIKI_FULL_TEXT_MUST_STAY_OUT_OF_REAL_REQUEST/);
    const body = JSON.parse(requests[0]!) as { input: Array<{ tools?: Array<{ name: string; parameters: unknown }> }> };
    const schema = body.input.flatMap(item => item.tools ?? []).find(item => item.name === 'submit_questions')?.parameters;
    assert.match(JSON.stringify(schema), /"default_option"/);
    assert.match(JSON.stringify(schema), /"maxItems":3/);
  } finally {
    await state?.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('Pi rejects undeclared inputs, outputs, skills, and scratch traversal before completing declared work', async () => {
  const state = await fixture(async (session) => {
    await assert.rejects(session.call('load_skill', 'bad-skill', { skill: 'not-declared' }), /PI_SKILL_NOT_DECLARED/);
    await assert.rejects(session.call('read_file', 'bad-input', { scope: 'input', artifact_id: 'secret' }), /TOOL_INPUT_NOT_DECLARED/);
    await assert.rejects(session.call('write_file', 'bad-output', { scope: 'output', artifact_id: 'system_spec', content: 'secret' }), /TOOL_OUTPUT_NOT_DECLARED/);
    await assert.rejects(session.call('write_file', 'bad-path', { scope: 'scratch', path: '../secret', content: 'secret' }), /TOOL_SCRATCH_PATH_DENIED/);
    await session.call('load_skill', 'skill', { skill: 'scope-clarify-and-dispatch' });
    await session.call('write_file', 'scope', { scope: 'output', artifact_id: 'scope_brief', content: '合法内容' });
    await session.call('submit_questions', 'questions', { questions: [] });
    session.charge();
  });
  try {
    const result = await state.execute();
    assert.deepEqual(Object.keys(result.artifacts).sort(), ['clarify_questions', 'scope_brief']);
    assert.equal(state.sessions[0]!.aborted, true, 'session is closed after completion');
  } finally { await state.close(); }
});

test('Pi fails closed after five rejected tool calls', async () => {
  const state = await fixture(async (session) => {
    for (let n = 0; n < 5; n++) {
      await assert.rejects(session.call('read_file', `blocked-${n}`,
        { scope: 'input', artifact_id: 'secret' }), /TOOL_INPUT_NOT_DECLARED/);
    }
    session.charge();
  });
  try {
    const error = await failed(state.execute);
    assert.equal(error.message, 'PI_TOOL_REJECTION_LIMIT');
    assert.equal(error.incurredCostUsd, .002);
    assert.equal(state.sessions[0]!.aborted, true);
  } finally { await state.close(); }
});

test('Pi repairs a failed fixed test and requires a fresh pass after the final source edit', async () => {
  let testCalls = 0;
  const sandbox: NodeSandbox = { runTests: async (directory, command) => {
    testCalls++;
    assert.deepEqual(command, ['node', '--test', 'tests/server.test.mjs']);
    const server = await readFile(path.join(directory, 'app/server.mjs'), 'utf8');
    const passed = server.includes('return 200');
    return { exitCode: passed ? 0 : 1, timedOut: false, durationMs: 1,
      image: 'node@sha256:' + 'a'.repeat(64),
      output: passed ? 'ℹ tests 8\nℹ pass 8\nℹ fail 0\n' : '✖ status: expected 200 got 503\nℹ tests 1\nℹ pass 0\nℹ fail 1\n' };
  } };
  const state = await fixture(async (session) => {
    const input = await session.call('read_file', 'input', { scope: 'input', artifact_id: 'system_spec' });
    assert.match(JSON.stringify(input), /z.object/);
    await session.call('load_skill', 'skill', { skill: 'tdd-slice-implementation' });
    await session.call('write_file', 'server', { scope: 'output', artifact_id: 'app_server', content: 'export function status() { return 503; }' });
    await session.call('write_file', 'html', { scope: 'output', artifact_id: 'app_html', content: '<!doctype html><title>Pi</title>' });
    await session.call('write_file', 'tests', { scope: 'output', artifact_id: 'app_tests', content: "import { test } from 'node:test'; test('status', () => {});" });
    await assert.rejects(session.call('test', 'red', {}), /TOOL_TEST_FAILED/);
    await session.call('edit_file', 'fix', { scope: 'output', artifact_id: 'app_server', before: 'return 503', after: 'return 200' });
    const green = await session.call('test', 'green', {});
    assert.match(JSON.stringify(green), /tests=8, pass=8, fail=0/);
    session.charge();
  }, { pack: 'mvp-fullstack-crew', nodeId: 'implement_app', sandbox });
  try {
    const result = await state.execute();
    assert.match(result.artifacts.app_server!, /return 200/);
    assert.equal(testCalls, 2);
    assert.equal(result.costUsd, .002);
  } finally { await state.close(); }
});

test('Pi refuses publication after editing tested source without another test', async () => {
  const sandbox: NodeSandbox = { runTests: async () => ({ exitCode: 0, timedOut: false, durationMs: 1,
    image: 'node@sha256:' + 'a'.repeat(64), output: 'ℹ tests 8\nℹ pass 8\nℹ fail 0\n' }) };
  const state = await fixture(async (session) => {
    await session.call('load_skill', 'skill', { skill: 'tdd-slice-implementation' });
    await session.call('write_file', 'server', { scope: 'output', artifact_id: 'app_server', content: 'export function status() { return 200; }' });
    await session.call('write_file', 'html', { scope: 'output', artifact_id: 'app_html', content: '<!doctype html><title>Pi</title>' });
    await session.call('write_file', 'tests', { scope: 'output', artifact_id: 'app_tests', content: "import { test } from 'node:test'; test('status', () => {});" });
    await session.call('test', 'green', {});
    await session.call('edit_file', 'stale', { scope: 'output', artifact_id: 'app_server', before: 'return 200', after: 'return 201' });
    session.charge();
  }, { pack: 'mvp-fullstack-crew', nodeId: 'implement_app', sandbox });
  try {
    assert.equal((await failed(state.execute)).message, 'PI_REQUIRED_WORK_MISSING');
  } finally { await state.close(); }
});

test('Pi executes a same-turn test and edit in order so only the tested source can pass', async () => {
  const testEntered = deferred<void>();
  const releaseTest = deferred<void>();
  let testedVersion = '';
  const sandbox: NodeSandbox = { runTests: async (directory) => {
    testedVersion = readFileSync(path.join(directory, 'app/server.mjs'), 'utf8');
    testEntered.resolve();
    await releaseTest.promise;
    return { exitCode: 0, timedOut: false, durationMs: 1,
      image: 'node@sha256:' + 'a'.repeat(64), output: 'ℹ tests 8\nℹ pass 8\nℹ fail 0\n' };
  } };
  const state = await fixture(async (session) => {
    await prepareAppOutputs(session, 'export const version = 1;');
    const testTool = session.tools.find((tool) => tool.name === 'test')!;
    const editTool = session.tools.find((tool) => tool.name === 'edit_file')!;
    // Pi 1.7.0 runs a tool-call batch in parallel unless one tool requests sequential mode.
    const sequential = [testTool, editTool].some((tool) => tool.executionMode === 'sequential');
    const testPromise = session.call('test', 'same-turn-test', {});
    await testEntered.promise;
    try {
      const edit = () => session.call('edit_file', 'same-turn-edit', { scope: 'output', artifact_id: 'app_server',
        before: 'version = 1', after: 'version = 2' });
      if (sequential) {
        releaseTest.resolve();
        await testPromise;
        await edit();
      } else {
        await edit();
        releaseTest.resolve();
        await testPromise;
      }
    } finally { releaseTest.resolve(); }
    session.charge();
  }, { pack: 'mvp-fullstack-crew', nodeId: 'implement_app', sandbox });
  try {
    const error = await failed(state.execute);
    assert.equal(error.message, 'PI_REQUIRED_WORK_MISSING');
    assert.match(testedVersion, /version = 1/);
    assert.match(await readFile(path.join(state.workspace.scratchDir, '.agent-tools/implement_app/app/server.mjs'), 'utf8'), /version = 2/);
  } finally { releaseTest.resolve(); await state.close(); }
});

test('Pi does not treat exit zero without the declared minimum test count as a pass', async () => {
  const sandbox: NodeSandbox = { runTests: async () => ({ exitCode: 0, timedOut: false, durationMs: 1,
    image: 'node@sha256:' + 'a'.repeat(64), output: 'ℹ tests 1\nℹ pass 1\nℹ fail 0\n' }) };
  const state = await fixture(async (session) => {
    await session.call('load_skill', 'skill', { skill: 'tdd-slice-implementation' });
    await session.call('write_file', 'server', { scope: 'output', artifact_id: 'app_server', content: 'export function status() { return 200; }' });
    await session.call('write_file', 'html', { scope: 'output', artifact_id: 'app_html', content: '<!doctype html><title>Pi</title>' });
    await session.call('write_file', 'tests', { scope: 'output', artifact_id: 'app_tests', content: "import { test } from 'node:test'; test('status', () => {});" });
    await assert.rejects(session.call('test', 'too-few', {}), /SANDBOX_COVERAGE_INSUFFICIENT/);
    session.charge();
  }, { pack: 'mvp-fullstack-crew', nodeId: 'implement_app', sandbox });
  try {
    assert.equal((await failed(state.execute)).message, 'PI_REQUIRED_WORK_MISSING');
  } finally { await state.close(); }
});

test('Pi refuses a changed pack before opening a model session', async () => {
  const state = await fixture(async () => { assert.fail('model must not start'); });
  try {
    state.project.pack_hash = '0'.repeat(64);
    await assert.rejects(state.execute(), /PI_PACK_PIN_MISMATCH/);
    assert.equal(state.sessions.length, 0);
  } finally { await state.close(); }
});

test('Pi binds an approved workflow gate before exposing upstream input', async () => {
  const state = await fixture(async (session, prompt) => {
    assert.match(prompt, /合成范围基线/);
    assert.match(prompt, /负责人已批准的关口选项/);
    await session.call('load_skill', 'skill', { skill: 'executable-prd-and-contract' });
    await session.call('write_file', 'spec', { scope: 'output', artifact_id: 'system_spec',
      content: '# 契约\nconst Page = z.object({ status: z.number() });\n```mermaid\nflowchart TD\nA-->B\n```' });
    session.charge();
  }, { nodeId: 'design_contract' });
  try {
    state.db.raw.prepare("DELETE FROM project_events WHERE project_id=? AND kind='gate_decision'").run(state.project.id);
    await assert.rejects(state.execute(), /GATE_CONTEXT_MISSING/);
    assert.equal(state.sessions.length, 0);
    state.db.emitEvent(state.project.id, 'gate_decision', {
      nodeId: 'gate_kickoff', actorId: 'owner', decision: 'approve', answers: { choice: 'A' },
    });
    const result = await state.execute();
    assert.match(result.artifacts.system_spec!, /z.object/);
    assert.match(state.factoryInputs[0]!.systemPrompt, /project_events.gate_decision/);
  } finally { await state.close(); }
});

test('Pi repairs forbidden GET bodies and status-only coverage before leaving the original session', async t => {
  const plans = [0, 1, 2].map(i => JSON.stringify({
    schemaVersion: 1, id: 'roundtrip', title: '合成草稿',
    phases: [{ name: 'write', requests: [
      { id: 'save', description: '写入', method: 'POST', path: '/items', body: '{"name":"sample"}', expect: { status: 201 } },
      { id: 'forbidden', description: '拒绝', method: 'DELETE', path: '/items', expect: { status: 403 } },
    ] }, { name: 'after_restart', restart: true, requests: [
      { id: 'durable', description: '读回', method: 'GET', path: '/items',
        ...(i === 0 ? { body: 'never-echo-draft-body' } : {}),
        expect: i < 2 ? { status: 200 } : { status: 200, json: { path: 'name', equals: 'sample' } } },
    ] }],
  }));
  let turn = 0;
  const state = await fixture(async (session, prompt) => {
    if (!turn) {
      assert.match(prompt, /GET 必须省略 body/);
      await session.call('load_skill', 'skill', { skill: 'executable-prd-and-contract' });
      await session.call('write_file', 'contract', { scope: 'output', artifact_id: 'system_spec',
        content: '# 系统契约\nconst Item = z.object({ name: z.string() });\n```mermaid\nflowchart TD\nA-->B\n```' });
      await session.call('write_file', 'initial', { scope: 'output', artifact_id: 'acceptance_spec', content: plans[0] });
    } else {
      assert.match(prompt, turn === 1 ? /ACCEPTANCE_SPEC_INVALID/ : /ACCEPTANCE_COVERAGE_MISSING/);
      assert.match(prompt, /重启后 GET/);
      assert.doesNotMatch(prompt, /never-echo-draft-body/);
      await session.call('edit_file', 'repair-' + turn, { scope: 'output', artifact_id: 'acceptance_spec',
        before: plans[turn - 1], after: plans[turn] });
    }
    turn++;
    session.charge();
  }, { pack: 'mvp-fullstack-crew', nodeId: 'design_contract' });
  t.after(() => state.close());
  const { project, node, workspace, pack, db } = state;
  const result = await state.executor.execute({ project, node, workspace, pack, acceptancePolicy: 'release',
    idempotencyKey: 'draft-contract', signal: state.controller.signal });
  assert.equal(turn, 3);
  assert.equal(state.sessions.length, 1);
  assert.equal(result.artifacts.acceptance_spec, plans[2]);
  assert.equal(result.costUsd, .006);
  const rows = db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='agent_draft_rejected' ORDER BY seq").all(project.id);
  assert.deepEqual(rows.map(row => JSON.parse(String(row.payload_json)).code), [
    'ACCEPTANCE_SPEC_INVALID: acceptance_spec', 'ACCEPTANCE_COVERAGE_MISSING: acceptance_spec',
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /never-echo-draft-body/);
});

test('fullstack architect receives PNG guidance and delivers both declared contracts', async () => {
  const acceptance = JSON.stringify({ schemaVersion: 1, id: 'synthetic-acceptance', title: '合成验收',
    phases: [{ name: 'initial', requests: [
      { id: 'normal', description: '正常读取', method: 'GET', path: '/items', expect: { status: 200 } },
      { id: 'forbidden', description: '跨部门拒绝', method: 'GET', path: '/other/items', expect: { status: 403 } },
    ] }, { name: 'after_restart', restart: true, requests: [
      { id: 'durable', description: '重启后保持数据', method: 'GET', path: '/items', expect: { status: 200 } },
    ] }],
  });
  const contract = '# 系统契约\nconst Item = z.object({ id: z.string() });\n```mermaid\nflowchart TD\nA-->B\n```\n'
    + Array.from({ length: 5 }, (_, index) => `Given 用户登录 When 请求场景 ${index + 1} Then 返回契约状态`).join('\n');
  const state = await fixture(async (session, prompt) => {
    assert.match(prompt, /飞书交付以 PNG 图片呈现/);
    assert.match(prompt, /不称为原生画板/);
    assert.match(prompt, /同时提交当前节点声明的 `system_spec` 与 `acceptance_spec`/);
    assert.match(prompt, /本节点输出 system_spec → specs\/system-contract\.md；acceptance_spec → specs\/acceptance\.json/);
    assert.match(prompt, /只写声明输出。/);
    await session.call('load_skill', 'skill', { skill: 'executable-prd-and-contract' });
    await session.call('write_file', 'contract', { scope: 'output', artifact_id: 'system_spec', content: contract });
    await session.call('write_file', 'acceptance', { scope: 'output', artifact_id: 'acceptance_spec', content: acceptance });
    session.charge();
  }, { pack: 'mvp-fullstack-crew', nodeId: 'design_contract' });
  try {
    const result = await state.execute();
    assert.equal(result.artifacts.system_spec, contract);
    assert.equal(result.artifacts.acceptance_spec, acceptance);
  } finally { await state.close(); }
});

test('Pi keeps owner return feedback in task data and rejects a forged actor', async () => {
  const state = await fixture(async (session, prompt) => {
    assert.match(prompt, /修正范围措辞/);
    await session.call('load_skill', 'skill', { skill: 'scope-clarify-and-dispatch' });
    await session.call('write_file', 'scope', { scope: 'output', artifact_id: 'scope_brief', content: '修订后的范围' });
    await session.call('submit_questions', 'questions', { questions: [] });
    session.charge();
  });
  try {
    state.db.emitEvent(state.project.id, 'gate_decision', {
      nodeId: 'gate_kickoff', actorId: 'intruder', decision: 'reject', answers: { feedback: '修正范围措辞' },
    });
    await assert.rejects(state.execute(), /RETURN_GATE_CONTEXT_INVALID/);
    assert.equal(state.sessions.length, 0);
    state.db.emitEvent(state.project.id, 'gate_decision', {
      nodeId: 'gate_kickoff', actorId: 'owner', decision: 'reject', answers: { feedback: '修正范围措辞' },
    });
    const result = await state.execute();
    assert.equal(result.artifacts.scope_brief, '修订后的范围');
    assert.doesNotMatch(state.factoryInputs[0]!.systemPrompt, /修正范围措辞/);
  } finally { await state.close(); }
});

test('Pi rejects a forged approval before exposing upstream input', async () => {
  const state = await fixture(async () => { assert.fail('model must not start'); }, { nodeId: 'design_contract' });
  try {
    state.db.raw.prepare("DELETE FROM project_events WHERE project_id=? AND kind='gate_decision'").run(state.project.id);
    state.db.emitEvent(state.project.id, 'gate_decision', {
      nodeId: 'gate_kickoff', actorId: 'intruder', decision: 'approve', answers: {},
    });
    await assert.rejects(state.execute(), /GATE_CONTEXT_INVALID/);
    assert.equal(state.sessions.length, 0);
  } finally { await state.close(); }
});

test('Pi requires changed output when an ordinary human gate returns to its direct target', async () => {
  const state = await fixture(async (session, prompt) => {
    assert.match(prompt, /人工关口打回具体修改意见/);
    assert.match(prompt, /原范围/);
    await session.call('load_skill', 'skill', { skill: 'scope-clarify-and-dispatch' });
    await session.call('write_file', 'scope', { scope: 'output', artifact_id: 'scope_brief', content: '原范围' });
    await session.call('submit_questions', 'questions', { questions: [] });
    session.charge();
  });
  try {
    for (const [id, content] of [['scope_brief', '原范围'], ['clarify_questions', '[]']] as const) {
      const artifact = state.pack.manifest.artifacts.find((item) => item.id === id)!;
      const file = path.join(state.workspace.artifactsDir, artifact.path);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content);
    }
    state.db.emitEvent(state.project.id, 'gate_decision', {
      nodeId: 'gate_kickoff', actorId: 'owner', decision: 'reject', answers: { feedback: '修正范围措辞' },
    });
    assert.equal((await failed(state.execute)).message, 'PI_RETURN_OUTPUT_UNCHANGED');
  } finally { await state.close(); }
});

test('Pi rejects unknown and repeated tool IDs before publication', async () => {
  for (const mode of ['unknown', 'repeated'] as const) {
    const state = await fixture(async (session) => {
      session.emit({ type: 'tool_execution_start', toolName: mode === 'unknown' ? 'shell' : 'load_skill',
        toolCallId: 'one', args: {} } as AgentSessionEvent);
      if (mode === 'repeated') session.emit({ type: 'tool_execution_start', toolName: 'read_file',
        toolCallId: 'one', args: {} } as AgentSessionEvent);
      session.charge();
    });
    try {
      assert.equal((await failed(state.execute)).message, 'PI_TOOL_ID_INVALID');
    } finally { await state.close(); }
  }
});

test('Pi rejects a single tool ID longer than 128 UTF-8 bytes', async () => {
  const state = await fixture(async (session) => {
    session.emit({ type: 'tool_execution_start', toolName: 'load_skill',
      toolCallId: '界'.repeat(43), args: {} } as AgentSessionEvent);
    if (session.aborted) return;
    // Without the byte limit this is a complete attempt, so a missing guard cannot
    // pass through a second prompt that repeats the oversized supplier ID.
    await session.call('load_skill', 'skill', { skill: 'scope-clarify-and-dispatch' });
    await session.call('write_file', 'scope', { scope: 'output', artifact_id: 'scope_brief', content: '合成范围' });
    await session.call('submit_questions', 'questions', { questions: [] });
    session.charge();
  });
  try {
    assert.equal((await failed(state.execute)).message, 'PI_TOOL_ID_INVALID');
    assert.equal(state.sessions[0]!.prompts.length, 1);
  } finally { await state.close(); }
});

test('Pi audit tool receipts remain distinct across attempts with the same supplier ID', async () => {
  const state = await fixture(async (session) => {
    await session.call('load_skill', 'fixed-id', { skill: 'scope-clarify-and-dispatch' });
    await session.call('write_file', 'scope', { scope: 'output', artifact_id: 'scope_brief', content: '合成范围' });
    await session.call('submit_questions', 'questions', { questions: [] });
    session.charge();
  });
  try {
    await state.execute();
    await state.execute();
    const rows = state.db.raw.prepare(`SELECT count(*) AS n FROM project_events WHERE project_id=?
      AND kind='agent_tool_call' AND json_extract(payload_json,'$.tool')='load_skill'`).get(state.project.id) as { n: number };
    assert.equal(rows.n, 2);
  } finally { await state.close(); }
});

test('Pi repairs an invalid declared draft before returning it', async () => {
  let prompts = 0;
  const state = await fixture(async (session, prompt) => {
    prompts++;
    if (prompts === 1) {
      await session.call('load_skill', 'skill', { skill: 'executable-prd-and-contract' });
      await session.call('write_file', 'spec', { scope: 'output', artifact_id: 'system_spec', content: '初稿' });
    } else {
      assert.match(prompt, /contains_zod_or_json_schema/);
      await session.call('edit_file', 'repair', { scope: 'output', artifact_id: 'system_spec', before: '初稿',
        after: '# 契约\nconst Page = z.object({ status: z.number() });\n```mermaid\nflowchart TD\nA-->B\n```' });
    }
    session.charge();
  }, { nodeId: 'design_contract' });
  try {
    const result = await state.execute();
    assert.equal(prompts, 2);
    assert.match(result.artifacts.system_spec!, /z.object/);
  } finally { await state.close(); }
});

test('Pi repairs a synced Markdown delivery claim before returning the draft', async () => {
  let prompts = 0;
  const state = await fixture(async (session, prompt) => {
    prompts++;
    if (prompts === 1) {
      await session.call('load_skill', 'skill', { skill: 'scope-clarify-and-dispatch' });
      await session.call('write_file', 'scope', { scope: 'output', artifact_id: 'scope_brief',
        content: '# 范围\n本次未访问或修改任何外部文档系统。\n首期不接第三方平台。' });
      await session.call('submit_questions', 'questions', { questions: [] });
    } else {
      assert.match(prompt, /DOC_DELIVERY_STATUS_CLAIM/);
      await session.call('edit_file', 'repair', { scope: 'output', artifact_id: 'scope_brief',
        before: '本次未访问或修改任何外部文档系统。', after: '本说明仅界定业务范围。' });
    }
    session.charge();
  }, { syncDoc: true });
  try {
    const result = await state.execute();
    assert.equal(prompts, 2);
    assert.match(result.artifacts.scope_brief!, /首期不接第三方平台/);
    assert.doesNotMatch(result.artifacts.scope_brief!, /未访问或修改/);
    const row = state.db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='agent_draft_rejected'")
      .get(state.project.id) as { payload_json: string };
    assert.equal(JSON.parse(row.payload_json).code, 'DOC_DELIVERY_STATUS_CLAIM: scope_brief');
  } finally { await state.close(); }
});

test('Pi gives chunked output guidance after a length stop without publishing a partial draft', async () => {
  let prompts = 0;
  const state = await fixture(async (session, prompt) => {
    prompts++;
    if (prompts === 1) {
      session.emit({ type: 'message_end', message: { role: 'assistant', model: 'gpt-6-luna',
        stopReason: 'length', usage: { input: 100, output: 30, cacheRead: 0, cacheWrite: 0,
          cost: { total: .002, totalFromProvider: true } } } } as AgentSessionEvent);
    } else {
      assert.match(prompt, /单次输出上限.*分块写入/);
      assert.equal(await readFile(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md'), 'utf8').catch(() => ''), '');
      await session.call('load_skill', 'skill', { skill: 'scope-clarify-and-dispatch' });
      await session.call('write_file', 'scope', { scope: 'output', artifact_id: 'scope_brief', content: '完整范围' });
      await session.call('submit_questions', 'questions', { questions: [] });
      session.charge();
    }
  });
  try {
    const result = await state.execute();
    assert.equal(prompts, 2);
    assert.equal(result.artifacts.scope_brief, '完整范围');
    assert.equal(state.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='agent_output_truncated'")
      .get(state.project.id)!.n, 1);
  } finally { await state.close(); }
});

test('Pi declares the clarification contract to the SDK and checks cross-field rules before publishing', async () => {
  const question = { id: 'access_1', question: '谁能查看记录？', reason: '决定读取权限',
    options: [{ key: 'A', label: '公开' }, { key: 'B', label: '仅本部门' }], default_option: 'B' };
  const state = await fixture(async (session) => {
    const tool = session.tools.find(item => item.name === 'submit_questions')!;
    const validate = (questions: JsonValue[]) => validateToolArguments(tool,
      { type: 'toolCall', name: tool.name, id: 'shape', arguments: { questions } });
    assert.doesNotThrow(() => validate([]));
    assert.doesNotThrow(() => validate([question]));
    for (const invalid of [
      [{}], [{ ...question, id: 'not a valid id' }], [{ ...question, reason: '' }],
      [{ ...question, options: ['A', 'B'] }], [{ ...question, options: question.options.slice(1) }],
      [{ ...question, options: [{ key: 'Z', label: 'unknown' }, question.options[0]!] }],
      [{ ...question, default_option: '0' }], [question, question, question, question],
    ]) assert.throws(() => validate(invalid), /Validation failed for tool "submit_questions"/);
    await session.call('load_skill', 'skill', { skill: 'scope-clarify-and-dispatch' });
    await session.call('write_file', 'scope', { scope: 'output', artifact_id: 'scope_brief', content: '访问范围待确认' });
    await assert.rejects(session.call(tool.name, 'missing', { questions: [{ ...question, default_option: 'C' }] }),
      /CLARIFY_QUESTION_DEFAULT_MISSING/);
    await assert.rejects(session.call(tool.name, 'repeat', { questions: [question, question] }), /CLARIFY_QUESTION_ID_INVALID/);
    const submitted = await session.call(tool.name, 'ok', { questions: [question] });
    assert.equal(submitted.terminate, true);
    session.charge();
  });
  try {
    const result = await state.execute();
    assert.deepEqual(JSON.parse(result.artifacts.clarify_questions!), [question]);
  } finally { await state.close(); }
});

test('Pi never ends clarification before the skill and scope are submitted in this attempt', async () => {
  const state = await fixture(async session => {
    const early = await session.call('submit_questions', 'early', { questions: [] });
    assert.notEqual(early.terminate, true);
    assert.match(JSON.stringify(early.content), /scope_brief/);
    assert.match(JSON.stringify(early.content), /scope-clarify-and-dispatch/);
    const wrote = await session.call('write_file', 'scope', {
      scope: 'output', artifact_id: 'scope_brief', content: '无需新增选项',
    });
    assert.notEqual(wrote.terminate, true);
    const pending = await session.call('submit_questions', 'pending', { questions: [] });
    assert.notEqual(pending.terminate, true);
    await session.call('load_skill', 'skill', { skill: 'scope-clarify-and-dispatch' });
    const complete = await session.call('submit_questions', 'ready', { questions: [] });
    assert.equal(complete.terminate, true);
    session.charge();
  });
  try {
    assert.equal((await state.execute()).artifacts.clarify_questions, '[]');
  } finally { await state.close(); }
});

test('Pi tool schema returns a field diagnostic for malformed arguments', async () => {
  const state = await fixture(async (session) => {
    const tool = session.tools.find((item) => item.name === 'write_file')!;
    assert.throws(() => validateToolArguments(tool, { type: 'toolCall', id: 'bad-args', name: 'write_file',
      arguments: { scope: 'output', artifact_id: 'scope_brief', content: { nested: 'wrong type' } } }),
    /Validation failed for tool "write_file"[\s\S]*content/);
    await session.call('load_skill', 'skill', { skill: 'scope-clarify-and-dispatch' });
    await session.call('write_file', 'scope', { scope: 'output', artifact_id: 'scope_brief', content: 'valid' });
    await session.call('submit_questions', 'questions', { questions: [] });
    session.charge();
  });
  try {
    assert.equal((await state.execute()).artifacts.scope_brief, 'valid');
  } finally { await state.close(); }
});

test('Pi bounds the prompt before a model session starts', async () => {
  const state = await fixture(async () => { assert.fail('model must not start'); });
  try {
    state.project.demand_raw = 'x'.repeat(180_000);
    assert.equal((await failed(state.execute)).message, 'PI_PROMPT_TOO_LARGE');
    assert.equal(state.sessions.length, 0);
  } finally { await state.close(); }
});

test('Pi redacts sandbox diagnostics from tool errors and treats Docker CLI exits as unavailable', async () => {
  for (const mode of ['failed-test', 'docker-cli'] as const) {
    const secret = 'fixture-api-key';
    const sandbox: NodeSandbox = { runTests: async () => ({ exitCode: mode === 'docker-cli' ? 125 : 1,
      timedOut: false, durationMs: 1, image: 'node@sha256:' + 'a'.repeat(64),
      output: `raw-value ${secret}\nAuthorization: Bearer ${secret}\nsecret=private\nat /Users/alice/work/server.mjs\nℹ tests 8\nℹ pass 0\nℹ fail 8\n` }) }; // privacy-check: allow home-path synthetic fixture
    const state = await fixture(async (session) => {
      await prepareAppOutputs(session);
      try { await session.call('test', 'test-failure', {}); assert.fail('test should fail'); }
      catch (error) {
        const message = String(error);
        assert.match(message, mode === 'docker-cli' ? /PI_TEST_SANDBOX_UNAVAILABLE/ : /TOOL_TEST_FAILED/);
        assert.doesNotMatch(message, /fixture-api-key|secret=private|\/Users\/alice/);
        if (mode === 'failed-test') {
          assert.match(message, /raw-value \[REDACTED\]/, 'a bare API key is redacted without a Bearer prefix');
          assert.match(message, /HOST_PATH/);
        }
      }
      session.charge();
    }, { pack: 'mvp-fullstack-crew', nodeId: 'implement_app', sandbox, apiKey: secret });
    try {
      const error = await failed(state.execute);
      assert.equal(error.message, mode === 'docker-cli' ? 'PI_TEST_SANDBOX_UNAVAILABLE' : 'PI_REQUIRED_WORK_MISSING');
      const row = state.db.raw.prepare(`SELECT payload_json FROM project_events WHERE project_id=?
        AND kind='agent_tool_call' AND json_extract(payload_json,'$.tool')='test' ORDER BY seq DESC LIMIT 1`)
        .get(state.project.id) as { payload_json: string };
      assert.doesNotMatch(row.payload_json, /fixture-api-key|secret=private|\/Users\/alice/);
    } finally { await state.close(); }
  }
});

test('Pi stops after the fixed test repair limit', async () => {
  let calls = 0;
  const sandbox: NodeSandbox = { runTests: async () => {
    calls++;
    return { exitCode: 1, timedOut: false, durationMs: 1,
      image: 'node@sha256:' + 'a'.repeat(64), output: 'ℹ tests 8\nℹ pass 0\nℹ fail 8\n' };
  } };
  const state = await fixture(async (session) => {
    await prepareAppOutputs(session);
    for (let n = 0; n < 9; n++) {
      await assert.rejects(session.call('test', `red-${n}`, {}), /TOOL_TEST_FAILED/);
    }
    session.charge();
  }, { pack: 'mvp-fullstack-crew', nodeId: 'implement_app', sandbox });
  try {
    assert.equal((await failed(state.execute)).message, 'PI_TEST_REPAIR_LIMIT');
    assert.equal(calls, 9);
  } finally { await state.close(); }
});

test('Pi aborts an in-flight sandbox test when the internal budget circuit opens', async () => {
  const entered = deferred<void>();
  let sandboxAborted = false;
  const sandbox: NodeSandbox = { runTests: async (_directory, _command, signal) => {
    entered.resolve();
    await new Promise<void>((_resolve, reject) => {
      signal!.addEventListener('abort', () => { sandboxAborted = true; reject(new Error('SANDBOX_ABORTED')); }, { once: true });
    });
    assert.fail('sandbox should abort');
  } };
  const state = await fixture(async (session) => {
    await prepareAppOutputs(session);
    const running = session.call('test', 'in-flight', {});
    await entered.promise;
    session.charge(.46);
    await assert.rejects(running);
  }, { pack: 'mvp-fullstack-crew', nodeId: 'implement_app', sandbox });
  try {
    const error = await failed(state.execute);
    assert.equal(error.message, 'BUDGET_CIRCUIT_OPEN');
    assert.equal(error.incurredCostUsd, .46);
    assert.equal(sandboxAborted, true);
  } finally { await state.close(); }
});

test('Pi runs sandbox preflight before a model session', async () => {
  let preflights = 0;
  const sandbox: NodeSandbox = { preflight: async () => { preflights++; throw new Error('DOCKER_UNAVAILABLE'); },
    runTests: async () => { assert.fail('test must not run'); } };
  const state = await fixture(async () => { assert.fail('model must not start'); },
    { pack: 'mvp-fullstack-crew', nodeId: 'implement_app', sandbox });
  try {
    assert.equal((await failed(state.execute)).message, 'PI_TEST_SANDBOX_UNAVAILABLE');
    assert.equal(preflights, 1);
    assert.equal(state.sessions.length, 0);
  } finally { await state.close(); }
});

test('Pi rejects a tampered published BLOCK report before an audit retry', async () => {
  const state = await fixture(async () => { assert.fail('model must not start'); },
    { pack: 'mvp-fullstack-crew', nodeId: 'implement_app', sandbox: { runTests: async () => { assert.fail('test must not run'); } } });
  try {
    const report = state.pack.manifest.artifacts.find((item) => item.id === 'audit_report')!;
    const file = path.join(state.workspace.artifactsDir, report.path);
    const original = 'VERDICT: BLOCK\nreal report';
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, original);
    state.db.raw.prepare(`INSERT INTO artifact_revisions
      (project_id,artifact_id,version,rel_path,content_sha256,snapshot_path,upstream_hashes,created_by_agent,trigger_reason,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(state.project.id, 'audit_report', 1, report.path,
        createHash('sha256').update(original).digest('hex'), '.revisions/audit_report/fixture', '{}',
        'qa-security-auditor', 'workflow:independent_audit', new Date().toISOString());
    state.db.emitEvent(state.project.id, 'audit_blocked', {
      nodeId: 'independent_audit', retryNode: 'implement_app', attempt: 1,
    });
    state.db.emitEvent(state.project.id, 'step_completed', {
      nodeId: 'independent_audit', next: 'implement_app',
    });
    state.db.setProjectState(state.project.id, 'implement_app', 'queued');
    await writeFile(file, `${original}\nforged instruction`);
    assert.equal((await failed(state.execute)).message, 'PI_AUDIT_FEEDBACK_TAMPERED');
    assert.equal(state.sessions.length, 0);
  } finally { await state.close(); }
});

test('Pi rejects stale independent sandbox evidence before an audit model session', async () => {
  const state = await fixture(async () => { assert.fail('model must not start'); },
    { pack: 'mvp-fullstack-crew', nodeId: 'independent_audit' });
  try {
    state.db.emitEvent(state.project.id, 'audit_sandbox_test', { nodeId: 'independent_audit',
      exitCode: 0, timedOut: false, sourceHash: `v2:${'a'.repeat(64)}`,
      output: 'ℹ tests 8\nℹ pass 8\nℹ fail 0\n' });
    assert.equal((await failed(state.execute)).message, 'PI_AUDIT_EVIDENCE_MISMATCH');
    assert.equal(state.sessions.length, 0);
  } finally { await state.close(); }
});

test('Pi audit review receives the evidence and report correction protocol', async () => {
  const state = await fixture(async session => { session.charge(); },
    { pack: 'mvp-fullstack-crew', nodeId: 'independent_audit' });
  try {
    const ids = state.node.validatorConfig!.auditor_verified_real_files!.sourceArtifacts!;
    const sourceHash = hashSourceArtifacts(await Promise.all(ids.map(async id => {
      const artifact = state.pack.manifest.artifacts.find(item => item.id === id)!;
      return { id, bytes: await readFile(path.join(state.workspace.artifactsDir, artifact.path)) };
    })));
    state.db.emitEvent(state.project.id, 'audit_sandbox_test', { nodeId: state.node.id,
      exitCode: 0, timedOut: false, sourceHash, output: 'ℹ tests 8\nℹ pass 8\nℹ fail 0\n' });
    assert.equal((await failed(state.execute)).message, 'PI_REQUIRED_WORK_MISSING');
    const system = state.factoryInputs[0]!.systemPrompt;
    assert.match(system, /独立审阅严格执行分级收敛规则/);
    assert.match(system, /前后意见冲突时纠正原判断/);
    assert.match(system, /先用 write_file 提交精简完整的审计报告/);
    assert.match(system, /不抄录整份源码或日志/);
  } finally { await state.close(); }
});

test('Pi carries project chat, parsed attachment and same-source sandbox diagnostics as bounded task data', async () => {
  const sandbox: NodeSandbox = { runTests: async () => { assert.fail('test must not run'); } };
  const state = await fixture(async (session, prompt) => {
    for (const marker of ['group-background-sentinel', 'chat-followup-sentinel',
      '[ref:fixture-source]', 'parsed-attachment-sentinel', 'ERR_ASSERTION']) assert.match(prompt, new RegExp(marker));
    assert.doesNotMatch(prompt, /secret=private|\/Users\/alice/);
    assert.match(prompt, /上一轮沙箱失败时留下的隔离草稿尚未发布/);
    assert.match(prompt, /app_server（/);
    session.charge();
  }, { pack: 'mvp-fullstack-crew', nodeId: 'implement_app', sandbox });
  try {
    const oldDraft = state.pack.manifest.artifacts.find(item => item.id === 'app_server')!;
    const draftFile = path.join(state.workspace.scratchDir, '.agent-tools', state.node.id, oldDraft.path);
    await mkdir(path.dirname(draftFile), { recursive: true });
    await writeFile(draftFile, 'export const previous = true;');
    const now = new Date().toISOString();
    state.db.emitEvent(state.project.id, 'channel_context_snapshot', { context: 'group-background-sentinel' });
    state.db.emitEvent(state.project.id, 'group_message', { text: 'chat-followup-sentinel' });
    state.db.raw.prepare(`INSERT INTO media_parse_cache
      (cache_key,file_sha256,parser_id,parser_version,contract_version,mime_type,parsed_json,parsed_markdown,last_hit_at,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run('fixture-cache', 'a'.repeat(64), 'fixture', '1', '1',
        'application/pdf', '{}', 'parsed-attachment-sentinel', now, now);
    state.db.raw.prepare(`INSERT INTO source_ledger
      (source_id,project_id,kind,locator,content_sha256,snapshot_path,fetched_at,original_name,detected_mime,cache_key,status)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run('fixture-source', state.project.id, 'attachment',
        'fixture:source', 'a'.repeat(64), 'fixture/snapshot', now, 'brief.pdf', 'application/pdf', 'fixture-cache', 'ready');
    state.db.emitEvent(state.project.id, 'sandbox_test', { nodeId: 'implement_app', exitCode: 1,
      timedOut: false, sourceHash: 'same-source', output: 'secret=private\nERR_ASSERTION\nat /Users/alice/work/server.mjs' }); // privacy-check: allow home-path synthetic fixture
    state.db.emitEvent(state.project.id, 'sandbox_diagnostic', { sourceHash: 'same-source',
      output: 'ERR_ASSERTION\nat /Users/alice/work/server.mjs' }); // privacy-check: allow home-path synthetic fixture
    assert.equal((await failed(state.execute)).message, 'PI_REQUIRED_WORK_MISSING');
  } finally { await state.close(); }
});

test('Pi enforces round, tool, cost, and unknown-price limits with incurred usage', async () => {
  for (const mode of ['rounds', 'tools', 'budget', 'unknown'] as const) {
    const state = await fixture(async (session) => {
      if (mode === 'rounds') { session.charge(); session.charge(); return; }
      if (mode === 'tools') {
        session.emit({ type: 'tool_execution_start', toolName: 'load_skill', toolCallId: 'first', args: {} } as AgentSessionEvent);
        session.emit({ type: 'tool_execution_start', toolName: 'load_skill', toolCallId: 'second', args: {} } as AgentSessionEvent);
        session.charge(); return;
      }
      if (mode === 'budget') { session.charge(.46); return; }
      session.charge(.002, 'unknown-model', false);
    });
    try {
      if (mode === 'rounds') state.node.agentLimits = { maxRounds: 1 };
      if (mode === 'tools') state.node.agentLimits = { maxToolCalls: 1 };
      const error = await failed(state.execute);
      assert.equal(error.message, { rounds: 'PI_ROUND_LIMIT', tools: 'PI_TOOL_CALL_LIMIT',
        budget: 'BUDGET_CIRCUIT_OPEN', unknown: 'PI_COST_UNKNOWN' }[mode]);
      assert.equal(error.incurredCostUsd, mode === 'rounds' ? .004 : mode === 'budget' ? .46 : mode === 'tools' ? .002 : 0);
    } finally { await state.close(); }
  }
});

test('Pi cancellation and timeout abort the private session and keep outputs unpublished', async () => {
  for (const mode of ['stop', 'timeout'] as const) {
    const entered = deferred<void>();
    const abortStarted = deferred<void>();
    const releaseLateUsage = deferred<void>();
    const deadline = new AbortController();
    const state = await fixture(async (session) => {
      await session.call('load_skill', 'skill', { skill: 'scope-clarify-and-dispatch' });
      await session.call('write_file', 'scope', { scope: 'output', artifact_id: 'scope_brief', content: '未发布草稿' });
      session.charge();
      entered.resolve();
      await new Promise<void>(() => {});
    }, { deadlineSignal: deadline.signal,
      onAbort: async (session) => {
        abortStarted.resolve();
        await releaseLateUsage.promise;
        session.charge(.003);
      } });
    try {
      const running = state.execute();
      await entered.promise;
      if (mode === 'stop') state.controller.abort(new Error('PROJECT_STOPPED'));
      else deadline.abort(new Error('DEADLINE_EXPIRED'));
      await abortStarted.promise;
      releaseLateUsage.resolve();
      const error = await failed(() => running);
      assert.equal(error.message, mode === 'stop' ? 'PI_ABORTED' : 'PI_TIME_LIMIT');
      assert.equal(error.incurredCostUsd, .005, 'usage emitted during abort drain is still counted');
      assert.equal(state.sessions[0]!.aborted, true);
      assert.equal(state.sessions[0]!.disposed, true);
      await assert.rejects(readFile(path.join(state.workspace.artifactsDir, 'brief/scope-brief.md')));
    } finally { releaseLateUsage.resolve(); await state.close(); }
  }
});

test('Pi timeout guidance exposes bounded TAP facts without sandbox secrets', () => {
  const output = 'secret=private\nDiagnostic only (forced test exit; never counts as pass):\n'
    + 'ERR_HTTP_HEADERS_SENT\nat file:///work/app/server.mjs:233:12\n'
    + 'ℹ tests 10\nℹ pass 1\nℹ fail 9\n';
  const result: SandboxResult = { exitCode: -1, timedOut: true, output, durationMs: 20_000,
    image: 'node@sha256:' + 'a'.repeat(64) };
  const summary = safePiTimeoutDiagnostic(result);
  assert.match(summary ?? '', /tests=10, pass=1, fail=9/);
  assert.match(summary ?? '', /ERR_HTTP_HEADERS_SENT/);
  assert.doesNotMatch(summary ?? '', /secret=private/);
  assert.equal(safePiTimeoutDiagnostic({ ...result, output: 'no trusted diagnostic' }), undefined);
});
