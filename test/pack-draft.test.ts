import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, cp, mkdir, readFile, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { unzipSync, strFromU8, zipSync, strToU8 } from 'fflate';
import { packDraft } from '../packages/cli/src/pack.js';
import { doctorArchive } from '../packages/cli/src/archive-doctor.js';

test('draft pack is deterministic and excludes local secrets and runtime state', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-pack-'));
  const packDir = path.join(root, 'crew');
  await cp(path.join(process.cwd(), 'crews/fullstack-product-crew'), packDir, { recursive: true });
  await mkdir(path.join(packDir, 'roles/coordinator/scratch'), { recursive: true });
  await writeFile(path.join(packDir, '.env'), 'SECRET=do-not-ship');
  await writeFile(path.join(packDir, 'roles/coordinator/scratch/session.sqlite'), 'private-state');
  await writeFile(path.join(packDir, 'roles/coordinator/extra.js'), 'danger');
  const one = path.join(root, 'one.crew.zip');
  const two = path.join(root, 'two.crew.zip');
  const first = await packDraft(packDir, one);
  const second = await packDraft(packDir, two);
  assert.equal(first.archiveSha256, second.archiveSha256);
  const unzipped = unzipSync(await readFile(one));
  const names = Object.keys(unzipped);
  assert.ok(names.includes('crew.yaml'));
  assert.ok(names.includes('workflow.yaml'));
  assert.ok(names.includes('crewpack.lock.json'));
  assert.ok(names.some((name) => name.endsWith('skills/scope-clarify-and-dispatch/SKILL.md')));
  assert.ok(names.every((name) => !name.includes('.env') && !name.includes('scratch') && !name.endsWith('.js') && !name.endsWith('.sqlite')));
  const lock = JSON.parse(strFromU8(unzipped['crewpack.lock.json']!));
  assert.equal(lock.evalPassed, false);
  assert.equal(lock.files.length, first.fileCount);
});

test('draft pack refuses symlinks even in ignored paths', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-pack-link-'));
  const packDir = path.join(root, 'crew');
  await cp(path.join(process.cwd(), 'crews/fullstack-product-crew'), packDir, { recursive: true });
  await symlink(tmpdir(), path.join(packDir, 'hidden-link'));
  await assert.rejects(packDraft(packDir, path.join(root, 'bad.zip')), /PACK_SYMLINK_FORBIDDEN/);
});

test('archive doctor rejects draft status, tampered files, and traversal names', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-archive-doctor-'));
  const original = path.join(root, 'original.crew.zip');
  await packDraft(path.join(process.cwd(), 'crews/fullstack-product-crew'), original);
  const host = {
    crewosVersion: '1.2.0',
    modelCapabilities: { default: ['tool_use', 'structured_output'], strong: ['tool_use', 'vision', 'structured_output'], critic: ['tool_use', 'reasoning'] },
    mcpTools: ['safe_public_fetch', 'sandbox_exec'], sandboxProfiles: ['py-node-calc'],
  };
  const draft = await doctorArchive(original, host);
  assert.equal(draft.ok, false);
  assert.ok(draft.issues.some((issue) => issue.includes('草稿包')));
  const files = unzipSync(await readFile(original));
  files['crew.yaml'] = strToU8('schemaVersion: 1\nid: malicious\n');
  const tampered = path.join(root, 'tampered.crew.zip');
  await writeFile(tampered, zipSync(files));
  const result = await doctorArchive(tampered, host);
  assert.ok(result.issues.some((issue) => issue.includes('哈希')));
  const traversal = path.join(root, 'traversal.crew.zip');
  await writeFile(traversal, zipSync({ '../escape.txt': strToU8('x') }));
  await assert.rejects(doctorArchive(traversal, host), /ARCHIVE_UNSAFE_PATH/);
});
