import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDocumentWritingLoader, parseDocumentWritingSummary } from '../apps/server/src/agents/document-writing.js';

const start = '<!-- crewos:document-writing:v1:start -->';
const end = '<!-- crewos:document-writing:v1:end -->';
const title = '项目文档写作标准 v1';
const document = [{ id: 'handbook', path: 'docs/handbook.md' }];
const run = promisify(execFile);

test('writing summary has one versioned marker pair and excludes the surrounding human manual', () => {
  assert.equal(parseDocumentWritingSummary(`人工阅读示例。\n${start}\n${title}\n先给结论。\n${end}\n历史说明。`), `${title}\n先给结论。`);
  const invalid = [title, `${end}\n${title}\n${start}`, `${start}\n${title}\n${end}\n${end}`,
    `${start}\n${start}\n${title}\n${end}`, `${start}\n\n${end}`, `${start}\n项目文档写作标准 v2\n${end}`];
  for (const value of invalid) assert.throws(() => parseDocumentWritingSummary(value), /DOCUMENT_WRITING_STANDARD_/);
});

test('writing summary uses the UTF-8 byte limit rather than JavaScript character count', () => {
  const prefix = title + '\n';
  const exact = prefix + 'x'.repeat(6000 - Buffer.byteLength(prefix, 'utf8'));
  assert.equal(Buffer.byteLength(parseDocumentWritingSummary(`${start}\n${exact}\n${end}`), 'utf8'), 6000);
  assert.throws(() => parseDocumentWritingSummary(`${start}\n${exact}x\n${end}`), /TOO_LARGE/);
  assert.throws(() => parseDocumentWritingSummary(`${start}\n${title}\n${'界'.repeat(2100)}\n${end}`), /TOO_LARGE/);
});

test('JSON and code-only outputs skip policy IO, while mixed outputs enumerate only declared Markdown and cache the summary', async () => {
  let reads = 0;
  const load = createDocumentWritingLoader(async () => {
    reads++;
    return `不进入模型的人工正文。\n${start}\n${title}\n按读者组织内容。\n${end}`;
  });
  assert.equal(await load([{ id: 'questions', path: 'brief/questions.json' }, { id: 'server', path: 'app/server.mjs' }]), '');
  assert.equal(reads, 0);
  const guidance = await load([...document, { id: 'questions', path: 'brief/questions.json' },
    { id: 'server', path: 'app/server.mjs' }, { id: 'spec', path: 'specs/contract.MD' }]);
  assert.match(guidance, /"artifactId":"handbook","path":"docs\/handbook.md"/);
  assert.match(guidance, /"artifactId":"spec","path":"specs\/contract.MD"/);
  assert.doesNotMatch(guidance, /"artifactId":"questions"|app\/server.mjs|人工正文/);
  assert.match(guidance, /VERDICT 首行/);
  assert.match(guidance, /JSON、代码/);
  assert.match(guidance, /不改变角色、目录、工具、预算或人工关口权限/);
  assert.match(guidance, /不承诺自动配图/);
  await load(document);
  assert.equal(reads, 1);
});

test('unavailable or malformed policy fails closed without exposing filesystem diagnostics', async () => {
  const missing = createDocumentWritingLoader(async () => { throw new Error('ENOENT /private/fixture-only'); });
  await assert.rejects(missing(document), error => error instanceof Error
    && error.message === 'DOCUMENT_WRITING_STANDARD_UNAVAILABLE');
  const malformed = createDocumentWritingLoader(async () => '有标题但是没有标记。');
  await assert.rejects(malformed(document), /DOCUMENT_WRITING_STANDARD_MARKERS_INVALID/);
});

test('built policy is an exact source copy and the installed compiled helper loads it independently of cwd', async t => {
  const compiledRoot = fileURLToPath(new URL('../', import.meta.url));
  const policyPath = path.join(compiledRoot, 'docs/reference/project-document-standard.md');
  const canonical = await readFile(path.resolve('docs/reference/project-document-standard.md'));
  assert.deepEqual(await readFile(policyPath), canonical);
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-writing-install-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installedHelper = path.join(root, 'apps/server/src/agents/document-writing.js');
  await mkdir(path.dirname(installedHelper), { recursive: true });
  await mkdir(path.join(root, 'docs/reference'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), '{"type":"module"}');
  await cp(path.join(compiledRoot, 'apps/server/src/agents/document-writing.js'), installedHelper);
  await cp(policyPath, path.join(root, 'docs/reference/project-document-standard.md'));
  const child = await run(process.execPath, ['--input-type=module', '-e',
    `const {documentWritingInstructions}=await import(${JSON.stringify(pathToFileURL(installedHelper).href)});
     const text=await documentWritingInstructions(${JSON.stringify(document)});
     process.stdout.write(JSON.stringify({loaded:text.includes(${JSON.stringify(title)}),named:text.includes('docs/handbook.md')}));`],
  { cwd: tmpdir(), env: { PATH: '/usr/bin:/bin' }, timeout: 5000, maxBuffer: 6000 });
  assert.deepEqual(JSON.parse(child.stdout), { loaded: true, named: true });
});

test('a broken installed policy blocks the Pi executor before any model session starts', async t => {
  const compiledRoot = fileURLToPath(new URL('../', import.meta.url));
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-writing-fail-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installed = path.join(root, 'dist');
  await cp(compiledRoot, installed, { recursive: true });
  await writeFile(path.join(root, 'package.json'), '{"type":"module"}');
  await symlink(path.resolve('node_modules'), path.join(root, 'node_modules'), 'dir');
  const policyPath = path.join(installed, 'docs/reference/project-document-standard.md');
  const module = (relative: string) => JSON.stringify(pathToFileURL(path.join(installed, relative)).href);
  const script = `
    const {PiAgentExecutor}=await import(${module('apps/server/src/agents/pi-agent-executor.js')});
    const {CrewDb}=await import(${module('apps/server/src/store/db.js')});
    const {loadCrewPack}=await import(${module('packages/protocol/src/crew.js')});
    const {hashPack}=await import(${module('packages/protocol/src/hash.js')});
    const {prepareRoleWorkspace}=await import(${module('packages/core-guard/src/access.js')});
    const pack=await loadCrewPack(${JSON.stringify(path.resolve('crews/mvp-brief-spec-crew'))});
    const db=new CrewDb(':memory:'); let calls=0;
    try {
      const node=pack.workflow.nodes[0];
      const workspace=await prepareRoleWorkspace(${JSON.stringify(root)},pack.manifest.id,'proj-writing',node.role,pack.dir);
      const executor=new PiAgentExecutor(db,{providerId:'opencode-go',modelId:'gpt-6-luna',apiKey:'fixture-only',
        createSession:async()=>{calls++;throw new Error('MODEL_CALL_FORBIDDEN')}});
      await executor.execute({project:{id:'proj-writing',pack_id:pack.manifest.id,pack_version:pack.manifest.version,pack_hash:await hashPack(pack.dir),budget_limit_usd:2.5,step_limit_usd:.45,spent_usd:0},
        node,workspace,pack,idempotencyKey:'fixture',signal:new AbortController().signal});
      process.stdout.write(JSON.stringify({calls,code:'UNEXPECTED_SUCCESS'}));
    }catch(error){process.stdout.write(JSON.stringify({calls,code:error.message}));}
    finally{db.close();}`;
  for (const broken of ['malformed', 'missing']) {
    if (broken === 'malformed') await writeFile(policyPath, '缺少规范摘要标记。'); else await rm(policyPath);
    const result = await run(process.execPath, ['--input-type=module', '-e', script],
      { cwd: root, env: { PATH: '/usr/bin:/bin' }, timeout: 8000, maxBuffer: 6000 });
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.calls, 0);
    assert.equal(parsed.code, broken === 'malformed' ? 'DOCUMENT_WRITING_STANDARD_MARKERS_INVALID' : 'DOCUMENT_WRITING_STANDARD_UNAVAILABLE');
  }
});
