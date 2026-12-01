import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DockerNodeSandbox } from '../dist/apps/server/src/sandbox/docker-node.js';
import { summarizePiSandboxRun } from './pi-sandbox-diagnostic.mjs';

// Zero-model reproduction of the Pi stage -> /work mount and a missing import.
const root = await mkdtemp(path.join(process.cwd(), 'data/pi-docker-diagnostic-'));
const stage = path.join(root, 'workspace/synthetic/scratch/.agent-tools/implement_app');
try {
  await mkdir(path.join(stage, 'app'), { recursive: true });
  await mkdir(path.join(stage, 'tests'), { recursive: true });
  await writeFile(path.join(stage, 'app/server.mjs'), 'export const status = () => 200;\n');
  await writeFile(path.join(stage, 'tests/server.test.mjs'),
    "import { test } from 'node:test'; import { strict as assert } from 'node:assert'; import { status } from '../app/server.mjs'; test('stage mount', () => assert.equal(status(), 200));\n");
  const docker = new DockerNodeSandbox();
  const passed = summarizePiSandboxRun(await docker.runTests(stage, ['node', '--test', 'tests/server.test.mjs']));
  assert.equal(passed.exitCode, 0);
  assert.equal(passed.tests, 1);
  assert.equal(passed.pass, 1);
  await writeFile(path.join(stage, 'tests/server.test.mjs'),
    "import { test } from 'node:test'; import { missing } from '../app/missing.mjs'; test('missing import', () => missing());\n");
  const failed = summarizePiSandboxRun(await docker.runTests(stage, ['node', '--test', 'tests/server.test.mjs']));
  assert.equal(failed.exitCode, 1);
  assert.ok(failed.classes.includes('ERR_MODULE_NOT_FOUND'));
  assert.equal(failed.missingSpecifier, '/work/app/missing.mjs');
  assert.equal(failed.importedFrom, '/work/tests/server.test.mjs');
  await writeFile(path.join(stage, 'tests/server.test.mjs'),
    "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url); require('../app/missing.js');\n");
  const requireFailed = summarizePiSandboxRun(await docker.runTests(stage, ['node', '--test', 'tests/server.test.mjs']));
  assert.equal(requireFailed.missingSpecifier, '/work/app/missing.js');
  assert.equal(requireFailed.importedFrom, '/work/tests/server.test.mjs');
  const redacted = summarizePiSandboxRun({ exitCode: 1, timedOut: false,
    output: "Cannot find module '/Users/private/.env.local' imported from /work/tests/server.test.mjs" });
  assert.equal(redacted.missingSpecifier, '[REDACTED]');
  console.log(JSON.stringify({ outcome: 'pass', modelCalls: 0, mount: '/work',
    command: 'node --test tests/server.test.mjs', missingSpecifier: failed.missingSpecifier,
    importedFrom: failed.importedFrom, relativeRequireSpecifier: requireFailed.missingSpecifier,
    redaction: 'pass' }));
} finally { await rm(root, { recursive: true, force: true }); }
