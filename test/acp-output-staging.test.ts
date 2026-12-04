import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { stageAcpOutput } from '../apps/server/src/agents/acp-output-staging.js';

test('parent-seeded output is exactly writable under restrictive umasks while readonly siblings remain unchanged', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'crewos-acp-seed-')));
  const previousMask = process.umask();
  try {
    for (const mask of [0o022, 0o077]) {
      process.umask(mask);
      const attempt = path.join(root, mask.toString(8)); await mkdir(attempt);
      const outputs = path.join(attempt, 'outputs'); await mkdir(outputs); await mkdir(path.join(outputs, 'app'));
      const input = path.join(attempt, 'input.txt'); await writeFile(input, 'readonly reference', { mode: 0o444 });
      await chmod(input, 0o444);
      await stageAcpOutput(outputs, 'app/server.mjs', 'export const value = "初稿";\n');
      const target = path.join(outputs, 'app/server.mjs');
      assert.equal((await lstat(target)).mode & 0o7777, 0o666, `umask ${mask.toString(8)} must not hide subordinate write access`);
      assert.equal(await readFile(target, 'utf8'), 'export const value = "初稿";\n');
      assert.equal((await lstat(input)).mode & 0o7777, 0o444);
      assert.equal(await readFile(input, 'utf8'), 'readonly reference');
      assert.equal(process.umask(), mask, 'the implementation does not change the process mask');
    }
  } finally { process.umask(previousMask); await rm(root, { recursive: true, force: true }); }
});

test('staging refuses existing targets, symlinks and traversal without altering their contents or permissions', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'crewos-acp-seed-boundary-')));
  try {
    const outputs = path.join(root, 'outputs'); await mkdir(outputs);
    const outside = path.join(root, 'private.txt'); await writeFile(outside, 'private reference', { mode: 0o600 });
    await symlink(outside, path.join(outputs, 'link'));
    await assert.rejects(stageAcpOutput(outputs, 'link', 'forbidden'), /SYMLINK|EEXIST/);
    await assert.rejects(stageAcpOutput(outputs, '../private.txt', 'forbidden'), /UNSAFE_PATH/);
    await stageAcpOutput(outputs, 'draft.md', 'first draft');
    await assert.rejects(stageAcpOutput(outputs, 'draft.md', 'replace'), { code: 'EEXIST' });
    assert.equal(await readFile(path.join(outputs, 'draft.md'), 'utf8'), 'first draft');
    assert.equal(await readFile(outside, 'utf8'), 'private reference');
    assert.equal((await lstat(outside)).mode & 0o7777, 0o600);
    await symlink(root, path.join(outputs, 'parent-link'));
    await assert.rejects(stageAcpOutput(outputs, 'parent-link/another.txt', 'forbidden'), /SYMLINK/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
