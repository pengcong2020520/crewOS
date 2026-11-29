import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assertOntologyOnlyMutation } from '../packages/core-guard/src/ontology-fence.js';

test('ontology fence accepts declared assets only', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-fence-'));
  await mkdir(path.join(root, 'crews/example'), { recursive: true });
  assert.equal(await assertOntologyOnlyMutation(root, 'example', 'roles/coordinator/skills/research/SKILL.md'), path.join(await realpath(root), 'crews/example/roles/coordinator/skills/research/SKILL.md'));
  await assert.rejects(assertOntologyOnlyMutation(root, 'example', '../apps/server/src/x.ts'), /ONTOLOGY_FENCE_DENIED/);
  await assert.rejects(assertOntologyOnlyMutation(root, 'example', 'roles/coordinator/skills/research/code.js'), /ONTOLOGY_FENCE_DENIED/);
  await assert.rejects(assertOntologyOnlyMutation(root, 'example', 'secrets.json'), /ONTOLOGY_FENCE_DENIED/);
  await mkdir(path.join(root, 'crews/example/roles'), { recursive: true });
  await symlink(tmpdir(), path.join(root, 'crews/example/roles/escape'));
  await assert.rejects(assertOntologyOnlyMutation(root, 'example', 'roles/escape/AGENTS.md'), /SYMLINK_PATH/);
});
