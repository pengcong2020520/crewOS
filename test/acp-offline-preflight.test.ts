import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

test('pinned real Codex ACP initializes offline with only /etc metadata and no auth',
  { skip: process.platform !== 'darwin', timeout: 20_000 }, async () => {
    const { stdout, stderr } = await execFileAsync(process.execPath,
      [path.join(process.cwd(), 'scripts/acp-offline-preflight.mjs')],
      { cwd: process.cwd(), timeout: 18_000, maxBuffer: 2000,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } });
    assert.equal(stderr, '');
    assert.deepEqual(JSON.parse(stdout), {
      outcome: 'pass', protocolVersion: 1, sandbox: 'macos-deny-default-offline',
      hostAndChildReadWriteProbe: 'denied', loopbackNetworkProbe: 'denied',
      systemMetadataProbe: 'etc-metadata-only', systemContentProbe: 'denied',
      agent: 'pinned-codex-acp', auth: 'none', modelRequests: 0,
    });
  });
