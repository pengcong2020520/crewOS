import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

test('admin entry rejects a notification chat outside the operations allowlist before opening storage', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'crewos-admin-config-'));
  const databasePath = path.join(dir, 'should-not-open.sqlite');
  try {
    const child = spawnSync(process.execPath, [path.resolve('dist/apps/server/src/admin-dev.js')], {
      cwd: path.resolve('.'), encoding: 'utf8', timeout: 5_000,
      env: {
        PATH: process.env.PATH ?? '',
        FEISHU_APP_ID: 'synthetic-business-app',
        FEISHU_ADMIN_APP_ID: 'synthetic-admin-app',
        FEISHU_ADMIN_APP_SECRET: 'synthetic-secret',
        FEISHU_ADMIN_NOTIFY_CHAT_ID: 'outside-chat',
        FEISHU_ADMIN_OPS_CHAT_IDS: 'inside-chat',
        FEISHU_ADMIN_UNION_IDS: 'synthetic-owner',
        CREWOS_DB_PATH: databasePath,
      },
    });
    assert.equal(child.error, undefined);
    assert.notEqual(child.status, 0);
    assert.match(child.stderr, /ADMIN_CHANNEL_CONFIG_INVALID/);
    assert.equal(existsSync(databasePath), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('loading role definitions and an inventory without Pi never loads the session SDK', () => {
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', [
    "import { registerHooks } from 'node:module';",
    "import assert from 'node:assert/strict';",
    "registerHooks({resolve(id, context, next) {",
    "  if (id === '@earendil-works/pi-coding-agent') throw new Error('SDK_UNAVAILABLE_FIXTURE');",
    "  return next(id, context);",
    "}});",
    "const {preflightPiSdk} = await import('./dist/apps/server/src/agents/pi-agent-executor.js');",
    "await preflightPiSdk(new Set(['codex']));",
    "await assert.rejects(preflightPiSdk(new Set(['pi'])), /SDK_UNAVAILABLE_FIXTURE/);",
  ].join('\n')], { encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH } });
  assert.equal(child.status, 0, child.stderr);
});
