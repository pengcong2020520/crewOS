import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

interface AdminServiceModule {
  adminServiceLabel: string;
  validateAdminServiceEnv(body: string): void;
  checkAdminServicePreflight(configFile: string, compiledEntry: string): void;
  renderAdminServicePlist(input: { root: string; envFile: string; entry: string; node: string; dataDir: string }): string;
}

const service = await import(pathToFileURL(path.resolve('scripts/admin-service.mjs')).href) as AdminServiceModule;
const validEnv = [
  'FEISHU_APP_ID=cli_business_test',
  'FEISHU_ADMIN_APP_ID=cli_admin_test',
  'FEISHU_ADMIN_APP_SECRET=synthetic-test-secret',
  'FEISHU_ADMIN_UNION_IDS=on_test_owner',
  'FEISHU_ADMIN_OPS_CHAT_IDS=oc_test_ops,oc_test_other',
  'FEISHU_ADMIN_NOTIFY_CHAT_ID=oc_test_ops',
].join('\n');

test('admin resident preflight rejects shared app, missing owners, and out-of-allowlist alert chat', () => {
  assert.doesNotThrow(() => service.validateAdminServiceEnv(validEnv));
  assert.throws(() => service.validateAdminServiceEnv(validEnv.replace('cli_admin_test', 'cli_business_test')),
    /ADMIN_APP_MUST_BE_INDEPENDENT/);
  assert.throws(() => service.validateAdminServiceEnv(validEnv.replace('on_test_owner', '')),
    /ADMIN_SERVICE_CONFIG_INVALID/);
  assert.throws(() => service.validateAdminServiceEnv(validEnv.replace('oc_test_ops,oc_test_other', '')),
    /ADMIN_SERVICE_CONFIG_INVALID/);
  assert.throws(() => service.validateAdminServiceEnv(validEnv.replace('FEISHU_ADMIN_NOTIFY_CHAT_ID=oc_test_ops',
    'FEISHU_ADMIN_NOTIFY_CHAT_ID=oc_unlisted')),
    /ADMIN_NOTIFY_CHAT_NOT_ALLOWED/);
});

test('admin resident preflight requires a private owned config and compiled entry', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crewos-admin-service-'));
  try {
    const config = path.join(dir, '.env.local');
    const entry = path.join(dir, 'admin-dev.js');
    writeFileSync(config, validEnv, { mode: 0o600 });
    writeFileSync(entry, 'export {};\n');
    assert.doesNotThrow(() => service.checkAdminServicePreflight(config, entry));
    chmodSync(config, 0o644);
    assert.throws(() => service.checkAdminServicePreflight(config, entry), /ADMIN_SERVICE_CONFIG_NOT_PRIVATE/);
    chmodSync(config, 0o600);
    const link = path.join(dir, '.env.link');
    symlinkSync(config, link);
    assert.throws(() => service.checkAdminServicePreflight(link, entry), /ADMIN_SERVICE_CONFIG_NOT_PRIVATE/);
    assert.throws(() => service.checkAdminServicePreflight(config, path.join(dir, 'missing.js')),
      /ADMIN_SERVICE_BUILD_OR_CONFIG_MISSING/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('admin LaunchAgent targets only the independent admin entry and never embeds credentials', () => {
  const plist = service.renderAdminServicePlist({ root: '/tmp/crew&os', envFile: '/tmp/crew&os/.env.local',
    entry: '/tmp/crew&os/dist/apps/server/src/admin-dev.js', node: '/opt/node/bin/node', dataDir: '/tmp/crew&os/data' });
  assert.equal(service.adminServiceLabel, 'cn.crewos.feishu-admin');
  assert.match(plist, /cn\.crewos\.feishu-admin/);
  assert.match(plist, /admin-dev\.js/);
  assert.match(plist, /--env-file=\/tmp\/crew&amp;os\/\.env\.local/);
  assert.match(plist, /admin-service\.stdout\.log/);
  assert.match(plist, /<key>KeepAlive<\/key>/);
  assert.doesNotMatch(plist, /cn\.crewos\.feishu-business|feishu-dev\.js|synthetic-test-secret/);
});
