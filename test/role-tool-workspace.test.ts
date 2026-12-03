import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { RoleToolWorkspace } from '../apps/server/src/agents/role-tool-workspace.js';

test('role tool files stay in this role scratch or declared input/output stages', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-role-tools-'));
  try {
    const pack = await loadCrewPack(path.join(process.cwd(), 'crews/mvp-brief-spec-crew'));
    const node = pack.workflow.nodes.find((item) => item.id === 'design_contract')!;
    const scratchDir = path.join(root, 'workspace/project/roles/spec-architect/scratch');
    const artifactsDir = path.join(root, 'workspace/project/artifacts');
    const other = path.join(root, 'workspace/project/roles/coordinator/scratch');
    await Promise.all([scratchDir, artifactsDir, other].map((dir) => mkdir(dir, { recursive: true })));
    await mkdir(path.join(artifactsDir, 'brief'), { recursive: true });
    await writeFile(path.join(artifactsDir, 'brief/scope-brief.md'), 'approved scope');
    await writeFile(path.join(other, 'private.md'), 'other role secret');
    const tools = new RoleToolWorkspace({ templateDir: root, homeDir: root, scratchDir, artifactsDir }, pack, node);
    await tools.prepare();

    assert.equal(await tools.readInput('scope_brief'), 'approved scope');
    await assert.rejects(tools.readInput('system_spec'), /TOOL_INPUT_NOT_DECLARED/);
    await tools.writeScratch('draft/notes.md', 'first draft');
    assert.equal(await tools.readScratch('draft/notes.md'), 'first draft');
    await tools.editScratch('draft/notes.md', 'first', 'revised');
    assert.equal(await tools.readScratch('draft/notes.md'), 'revised draft');
    await assert.rejects(tools.editScratch('draft/notes.md', 'not-present', 'x'), /TOOL_EDIT_ANCHOR_NOT_UNIQUE/);

    const written = await tools.writeOutput('system_spec', 'v1 contract');
    assert.equal(written.bytes, Buffer.byteLength('v1 contract'));
    await tools.editOutput('system_spec', 'v1', 'v2');
    assert.equal(tools.submittedOutputs().system_spec, 'v2 contract');
    assert.equal(await tools.readOutput('system_spec'), 'v2 contract');
    assert.equal(await readFile(path.join(tools.stageDir, 'specs/system-contract.md'), 'utf8'), 'v2 contract');
    await assert.rejects(readFile(path.join(artifactsDir, 'specs/system-contract.md'), 'utf8'), /ENOENT/);
    await assert.rejects(tools.writeOutput('scope_brief', 'forbidden'), /TOOL_OUTPUT_NOT_DECLARED/);

    await assert.rejects(tools.readScratch('../coordinator/scratch/private.md'), /TOOL_SCRATCH_PATH_DENIED/);
    await assert.rejects(tools.writeScratch('/tmp/escape', 'forbidden'), /TOOL_SCRATCH_PATH_DENIED/);
    await assert.rejects(tools.writeScratch('.agent-tools/overwrite', 'forbidden'), /TOOL_SCRATCH_PATH_DENIED/);
    await symlink(other, path.join(scratchDir, 'linked'));
    await assert.rejects(tools.readScratch('linked/private.md'), /SYMLINK_PATH/);
    await assert.rejects(tools.writeScratch('linked/write.md', 'forbidden'), /SYMLINK_PATH/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('edits require one exact anchor and enforce the file budget', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-role-tools-'));
  try {
    const pack = await loadCrewPack(path.join(process.cwd(), 'crews/mvp-brief-spec-crew'));
    const node = pack.workflow.nodes.find((item) => item.id === 'design_contract')!;
    const scratchDir = path.join(root, 'scratch');
    const artifactsDir = path.join(root, 'artifacts');
    await Promise.all([scratchDir, artifactsDir].map((dir) => mkdir(dir, { recursive: true })));
    const tools = new RoleToolWorkspace({ templateDir: root, homeDir: root, scratchDir, artifactsDir }, pack, node);
    await tools.prepare();
    await tools.writeScratch('draft.md', 'same same');
    await assert.rejects(tools.editScratch('draft.md', 'same', 'different'), /TOOL_EDIT_ANCHOR_NOT_UNIQUE/);
    await assert.rejects(tools.writeScratch('large.md', 'x'.repeat(60_001)), /TOOL_CONTENT_TOO_LARGE/);
    assert.equal(await tools.readScratch('draft.md'), 'same same');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a new workspace instance explicitly adopts only matching bytes from its own node stage', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-adopt-output-'));
  try {
    const pack = await loadCrewPack(path.join(process.cwd(), 'crews/mvp-brief-spec-crew'));
    const node = pack.workflow.nodes.find((item) => item.id === 'design_contract')!;
    const workspace = { templateDir: root, homeDir: root, scratchDir: path.join(root, 'project-a/spec-architect/scratch'),
      artifactsDir: path.join(root, 'project-a/artifacts') };
    await mkdir(workspace.scratchDir, { recursive: true });
    const first = new RoleToolWorkspace(workspace, pack, node);
    await first.prepare();
    const content = '# 契约\n范围🚀与验收';
    const saved = await first.writeOutput('system_spec', content);
    const second = new RoleToolWorkspace(workspace, pack, node);
    await second.prepare();
    assert.deepEqual(second.submittedOutputs(), {}, 'disk presence alone cannot publish an old output');
    assert.deepEqual(await second.inspectOutput('system_spec'), { content, ...saved });
    await assert.rejects(second.adoptOutput('system_spec', '0'.repeat(64)), /TOOL_OUTPUT_SHA_MISMATCH/);
    assert.deepEqual(second.submittedOutputs(), {});
    assert.deepEqual(await second.adoptOutput('system_spec', saved.sha256), saved);
    assert.equal(second.submittedOutputs().system_spec, content);
    assert.deepEqual(await readFile(path.join(second.stageDir, 'specs/system-contract.md')),
      Buffer.from(content, 'utf8'), 'adoption must not rewrite the staged bytes');

    const otherWorkspace = { ...workspace, scratchDir: path.join(root, 'project-b/spec-architect/scratch') };
    await mkdir(otherWorkspace.scratchDir, { recursive: true });
    const other = new RoleToolWorkspace(otherWorkspace, pack, node);
    await other.prepare();
    await assert.rejects(other.adoptOutput('system_spec', saved.sha256), /TOOL_OUTPUT_FILE_MISSING/);
    assert.deepEqual(other.submittedOutputs(), {});
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('adoption rejects stale, undeclared, linked, oversized and non-UTF8 stage files', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-adopt-guard-'));
  try {
    const pack = await loadCrewPack(path.join(process.cwd(), 'crews/mvp-brief-spec-crew'));
    const node = pack.workflow.nodes.find((item) => item.id === 'design_contract')!;
    const scratchDir = path.join(root, 'scratch');
    await mkdir(scratchDir, { recursive: true });
    const tools = new RoleToolWorkspace({ templateDir: root, homeDir: root, scratchDir,
      artifactsDir: path.join(root, 'artifacts') }, pack, node);
    await tools.prepare();
    const file = path.join(tools.stageDir, 'specs/system-contract.md');
    await mkdir(path.dirname(file), { recursive: true });
    const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
    await writeFile(file, 'draft');
    await assert.rejects(tools.adoptOutput('scope_brief', hash('draft')), /TOOL_OUTPUT_NOT_DECLARED/);
    await assert.rejects(tools.adoptOutput('system_spec', 'not-a-sha'), /TOOL_OUTPUT_SHA_INVALID/);
    await assert.rejects(tools.adoptOutput('system_spec', hash('older draft')), /TOOL_OUTPUT_SHA_MISMATCH/);
    await writeFile(file, 'x'.repeat(60_001));
    await assert.rejects(tools.adoptOutput('system_spec', hash('x'.repeat(60_001))), /TOOL_READ_TOO_LARGE/);
    await writeFile(file, Buffer.from([0xc3, 0x28]));
    await assert.rejects(tools.adoptOutput('system_spec', hash(Buffer.from([0xc3, 0x28]))), /TOOL_OUTPUT_INVALID_UTF8/);
    await writeFile(file, '  \n');
    await assert.rejects(tools.adoptOutput('system_spec', hash('  \n')), /TOOL_CONTENT_EMPTY/);
    await rm(file);
    await assert.rejects(tools.adoptOutput('system_spec', hash('draft')), /TOOL_OUTPUT_FILE_MISSING/);
    await mkdir(file);
    await assert.rejects(tools.adoptOutput('system_spec', hash('draft')), /TOOL_OUTPUT_FILE_INVALID/);
    await rm(file, { recursive: true });
    const outside = path.join(root, 'outside.txt');
    await writeFile(outside, 'private');
    await symlink(outside, file);
    await assert.rejects(tools.adoptOutput('system_spec', hash('private')), /SYMLINK_PATH/);
    await rm(file);
    await rm(path.dirname(file), { recursive: true });
    await symlink(root, path.dirname(file));
    await assert.rejects(tools.adoptOutput('system_spec', hash('private')), /SYMLINK_PATH/);
    assert.deepEqual(tools.submittedOutputs(), {});
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('stage preparation and output access reject linked parents, node roots and internal ancestors', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-adopt-parent-link-'));
  try {
    const pack = await loadCrewPack(path.join(process.cwd(), 'crews/mvp-brief-spec-crew'));
    const node = pack.workflow.nodes.find((item) => item.id === 'design_contract')!;
    const scratchDir = path.join(root, 'project-a/roles/spec-architect/scratch');
    const foreignAgentDir = path.join(root, 'project-b/roles/spec-architect/scratch/.agent-tools');
    const foreignStage = path.join(foreignAgentDir, node.id);
    const relative = 'specs/system-contract.md';
    const foreignFile = path.join(foreignStage, relative);
    await mkdir(scratchDir, { recursive: true });
    await mkdir(foreignAgentDir, { recursive: true });
    const tools = new RoleToolWorkspace({ templateDir: root, homeDir: root, scratchDir,
      artifactsDir: path.join(root, 'artifacts') }, pack, node);
    assert.throws(() => new RoleToolWorkspace(tools.workspace, pack, { ...node, id: '../project-b' }),
      /TOOL_NODE_ID_UNSAFE/);
    const expected = createHash('sha256').update('foreign secret').digest('hex');

    await symlink(foreignAgentDir, path.join(scratchDir, '.agent-tools'));
    await assert.rejects(tools.prepare(), /SYMLINK_PATH/);
    await assert.rejects(lstat(foreignStage), /ENOENT/, 'prepare must not mkdir through a linked parent');
    await mkdir(path.dirname(foreignFile), { recursive: true });
    await writeFile(foreignFile, 'foreign secret');
    await assert.rejects(tools.readOutput('system_spec'), /SYMLINK_PATH/);
    await assert.rejects(tools.adoptOutput('system_spec', expected), /SYMLINK_PATH/);
    await assert.rejects(tools.writeOutput('system_spec', 'replacement'), /SYMLINK_PATH/);
    assert.equal(await readFile(foreignFile, 'utf8'), 'foreign secret');

    await rm(path.join(scratchDir, '.agent-tools'));
    await mkdir(path.join(scratchDir, '.agent-tools'));
    await symlink(foreignStage, tools.stageDir);
    await assert.rejects(tools.prepare(), /SYMLINK_PATH/);
    await assert.rejects(tools.readOutput('system_spec'), /SYMLINK_PATH/);
    await assert.rejects(tools.adoptOutput('system_spec', expected), /SYMLINK_PATH/);
    await rm(tools.stageDir);

    await mkdir(tools.stageDir);
    await symlink(path.dirname(foreignFile), path.join(tools.stageDir, 'specs'));
    await tools.prepare();
    await assert.rejects(tools.readOutput('system_spec'), /SYMLINK_PATH/);
    await assert.rejects(tools.adoptOutput('system_spec', expected), /SYMLINK_PATH/);
    await assert.rejects(tools.writeOutput('system_spec', 'replacement'), /SYMLINK_PATH/);
    assert.equal(await readFile(foreignFile, 'utf8'), 'foreign secret');
    assert.deepEqual(tools.submittedOutputs(), {});

    pack.manifest.artifacts.find((item) => item.id === 'system_spec')!.path = '../foreign.txt';
    await assert.rejects(tools.adoptOutput('system_spec', expected), /TOOL_OUTPUT_PATH_UNSAFE/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
