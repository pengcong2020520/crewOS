import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

test('real resident entries exit nonzero on startup failure despite a referenced timer', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crewos-fatal-startup-'));
  const preload = path.join(root, 'referenced-timer.mjs');
  await writeFile(preload, 'setInterval(() => {}, 1000);\n');
  const common = { PATH: process.env.PATH ?? '', CREWOS_DB_PATH: path.join(root, 'business.sqlite') };
  try {
    const business = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href,
      path.resolve('dist/apps/server/src/feishu-dev.js')], {
      cwd: root, encoding: 'utf8', timeout: 8_000, maxBuffer: 100_000,
      env: { ...common, FEISHU_APP_ID: 'synthetic-business-app', FEISHU_APP_SECRET: 'synthetic-secret',
        FEISHU_TEST_CHAT_ID: 'synthetic-chat', MODEL_BASE_URL: 'https://example.invalid',
        MODEL_API_KEY: 'synthetic-key', MODEL_NAME: 'synthetic-model',
        CREWOS_DEFAULT_PACK_ID: 'invalid/pack' },
    });
    assert.equal(business.error, undefined);
    assert.equal(business.signal, null);
    assert.equal(business.status, 1);
    assert.match(business.stderr, /CrewOS startup failed: CREWOS_DEFAULT_PACK_ID_INVALID/);
    assert.equal(existsSync(common.CREWOS_DB_PATH), true, 'failure occurred after opening storage');

    const adminDb = path.join(root, 'admin.sqlite');
    const admin = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href,
      path.resolve('dist/apps/server/src/admin-dev.js')], {
      cwd: root, encoding: 'utf8', timeout: 8_000, maxBuffer: 100_000,
      env: { PATH: common.PATH, CREWOS_DB_PATH: adminDb,
        FEISHU_APP_ID: 'synthetic-business-app', FEISHU_ADMIN_APP_ID: 'synthetic-admin-app',
        FEISHU_ADMIN_APP_SECRET: 'synthetic-secret', FEISHU_ADMIN_NOTIFY_CHAT_ID: 'outside-chat',
        FEISHU_ADMIN_OPS_CHAT_IDS: 'inside-chat', FEISHU_ADMIN_UNION_IDS: 'synthetic-owner' },
    });
    assert.equal(admin.error, undefined);
    assert.equal(admin.signal, null);
    assert.equal(admin.status, 1);
    assert.match(admin.stderr, /CrewOS startup failed: ADMIN_CHANNEL_CONFIG_INVALID/);
    assert.equal(existsSync(adminDb), false, 'invalid admin configuration stops before storage');
  } finally { await rm(root, { recursive: true, force: true }); }
});
