import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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
