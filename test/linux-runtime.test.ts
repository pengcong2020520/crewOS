import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

test('migrated service commands cannot escape the fixed instance or restart a native consumer', async () => {
  const { parseRuntimeManifest, linuxServiceArgs } = await import(pathToFileURL(path.resolve('scripts/linux-runtime.mjs')).href);
  const root = '/Users/user/project';
  const manifest = { version: 1, instance: 'crewos-resident', runtimeRoot: root, limactl: '/opt/homebrew/bin/limactl' };
  assert.equal(parseRuntimeManifest(JSON.stringify(manifest), root).instance, 'crewos-resident');
  for (const patch of [{ instance: '--help' }, { runtimeRoot: '/foreign' }, { limactl: 'limactl' }, { extra: 'ignored' }]) {
    assert.throws(() => parseRuntimeManifest(JSON.stringify({ ...manifest, ...patch }), root), /MANIFEST_INVALID/);
  }
  assert.deepEqual(linuxServiceArgs('business', 'stop'), ['systemctl', '--user', 'stop', 'crewos-business.service']);
  assert.throws(() => linuxServiceArgs('business', 'install'), /MANAGED_SERVICE/);
  assert.throws(() => linuxServiceArgs('arbitrary', 'start'), /SERVICE_INVALID/);
});
