import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const root = process.cwd();
const command = path.join(root, 'scripts', 'mermaid-runtime.mjs');
const check = (file: string) => spawnSync(process.execPath, [command, 'check', file], { cwd: root, encoding: 'utf8' });

test('resident Mermaid check preserves code fallback and rejects unusable configured runtimes', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'crewos-mermaid-check-'));
  const envFile = path.join(dir, '.env.local');
  const cli = path.join(dir, 'mmdc');
  const browser = path.join(dir, 'chrome');
  try {
    writeFileSync(envFile, '# no renderer configured\n');
    const fallback = check(envFile);
    assert.equal(fallback.status, 0);
    assert.deepEqual(JSON.parse(fallback.stdout), { mode: 'code-block-fallback' });

    writeFileSync(cli, `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) console.log('12.2.0');
else fs.writeFileSync(process.argv[process.argv.indexOf('-o') + 1], Buffer.from([137,80,78,71,13,10,26,10,1]));
`, { mode: 0o755 });
    chmodSync(cli, 0o755);
    writeFileSync(browser, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(browser, 0o755);
    writeFileSync(envFile, `CREWOS_MERMAID_CLI_PATH=${cli}\nPUPPETEER_EXECUTABLE_PATH=${browser}\n`);
    const ready = check(envFile);
    assert.equal(ready.status, 0, ready.stderr);
    assert.deepEqual(JSON.parse(ready.stdout), { mode: 'png', version: '12.2.0' });

    writeFileSync(envFile, `CREWOS_MERMAID_CLI_PATH=${cli}\n`);
    const missingBrowser = check(envFile);
    assert.notEqual(missingBrowser.status, 0);
    assert.match(missingBrowser.stderr, /MERMAID_BROWSER_NOT_ABSOLUTE/);

    writeFileSync(cli, '#!/usr/bin/env node\nconsole.log("12.3.0")\n', { mode: 0o755 });
    writeFileSync(envFile, `CREWOS_MERMAID_CLI_PATH=${cli}\nPUPPETEER_EXECUTABLE_PATH=${browser}\n`);
    const mismatch = check(envFile);
    assert.notEqual(mismatch.status, 0);
    assert.match(mismatch.stderr, /MERMAID_CLI_VERSION_MISMATCH/);

    writeFileSync(cli, '#!/usr/bin/env node\nif (process.argv.includes("--version")) console.log("12.2.0"); else process.exit(1);\n', { mode: 0o755 });
    const cannotRender = check(envFile);
    assert.notEqual(cannotRender.status, 0);
    assert.match(cannotRender.stderr, /MERMAID_CLI_RENDER_CHECK_FAILED/);

    writeFileSync(envFile, `CREWOS_MERMAID_CLI_PATH=${path.join(dir, 'missing')}\nPUPPETEER_EXECUTABLE_PATH=${browser}\n`);
    const missingCli = check(envFile);
    assert.notEqual(missingCli.status, 0);
    assert.match(missingCli.stderr, /MERMAID_CLI_NOT_EXECUTABLE/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resident Mermaid package lock pins the CLI release independently of service dependencies', () => {
  const manifest = JSON.parse(readFileSync(path.join(root, 'scripts/mermaid-runtime/package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(path.join(root, 'scripts/mermaid-runtime/package-lock.json'), 'utf8'));
  assert.equal(manifest.dependencies['@mermaid-js/mermaid-cli'], '12.2.0');
  assert.equal(lock.packages[''].dependencies['@mermaid-js/mermaid-cli'], '12.2.0');
  assert.equal(lock.packages['node_modules/@mermaid-js/mermaid-cli'].version, '12.2.0');
});
