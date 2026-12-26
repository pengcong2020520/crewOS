import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

test('migrated service commands cannot escape the fixed instance or restart a native consumer', async () => {
  const { parseRuntimeManifest, linuxServiceArgs } = await import(pathToFileURL(path.resolve('scripts/linux-runtime.mjs')).href);
  const root = '/Users/user/project'; // privacy-check: allow home-path synthetic fixture
  const manifest = { version: 1, instance: 'crewos-resident', runtimeRoot: root, limactl: '/opt/homebrew/bin/limactl' };
  assert.equal(parseRuntimeManifest(JSON.stringify(manifest), root).instance, 'crewos-resident');
  for (const patch of [{ instance: '--help' }, { runtimeRoot: '/foreign' }, { limactl: 'limactl' }, { extra: 'ignored' }]) {
    assert.throws(() => parseRuntimeManifest(JSON.stringify({ ...manifest, ...patch }), root), /MANIFEST_INVALID/);
  }
  assert.deepEqual(linuxServiceArgs('business', 'stop'), ['systemctl', '--user', 'stop', 'crewos-business.service']);
  assert.throws(() => linuxServiceArgs('business', 'install'), /MANAGED_SERVICE/);
  assert.throws(() => linuxServiceArgs('arbitrary', 'start'), /SERVICE_INVALID/);
});

test('both installation and delegation reject public or symlinked migration markers', async () => {
  const fs = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { readLinuxRuntimeManifest } = await import(pathToFileURL(path.resolve('scripts/linux-runtime.mjs')).href);
  const root = await fs.mkdtemp(path.join(tmpdir(), 'crewos-runtime-marker-'));
  const marker = path.join(root, '.crewos-linux-runtime.json');
  const executable = path.join(root, 'limactl');
  try {
    await fs.writeFile(executable, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    const body = JSON.stringify({ version: 1, instance: 'crewos-resident', runtimeRoot: root, limactl: executable });
    assert.equal(readLinuxRuntimeManifest(root), undefined);
    await fs.writeFile(marker, body, { mode: 0o644 });
    await fs.chmod(marker, 0o644);
    assert.throws(() => readLinuxRuntimeManifest(root), /NOT_PRIVATE/);
    await fs.chmod(marker, 0o600);
    assert.equal(readLinuxRuntimeManifest(root).instance, 'crewos-resident');
    await fs.unlink(marker);
    await fs.symlink(path.join(root, 'missing'), marker);
    assert.throws(() => readLinuxRuntimeManifest(root), /NOT_PRIVATE/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
