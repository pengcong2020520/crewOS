import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { nativeToolsMacAcpProfile, offlineMacAcpProfile } from '../apps/server/src/agents/acp-os-sandbox.js';

const run = promisify(execFile);
const script = path.join(process.cwd(), 'scripts/acp-native-tools-preflight.mjs');

test('native tools profile narrows staging writes without changing the offline profile', () => {
  const stage = '/repo/data/native-stage';
  const node = '/usr/local/bin/node';
  const agent = '/repo/node_modules/agent/index.js';
  const modules = '/repo/node_modules';
  const offline = offlineMacAcpProfile(stage, node, agent, modules);
  const scoped = nativeToolsMacAcpProfile(stage, node, agent, modules);
  assert.ok(offline.includes('(allow file-write* (subpath "/repo/data/native-stage"))'));
  assert.equal(scoped.includes('(allow file-write* (subpath "/repo/data/native-stage"))'), false);
  for (const name of ['outputs', 'scratch', 'home', 'tmp']) {
    assert.ok(scoped.includes('(subpath "/repo/data/native-stage/' + name + '")'));
  }
  for (const name of ['inputs', 'skills', 'wiki']) {
    assert.equal(scoped.includes('(subpath "/repo/data/native-stage/' + name + '")'), false);
  }
  assert.equal(scoped.slice(0, scoped.indexOf('(allow file-write*')),
    offline.slice(0, offline.indexOf('(allow file-write*')));
  assert.equal(scoped.includes('network-outbound'), false);
});

test('native tools fixture rejects --live before opening a service or loading credentials', async () => {
  await assert.rejects(run(process.execPath, [script, '--live'], {
    cwd: process.cwd(), timeout: 3000, env: { PATH: '/usr/bin:/bin' }, maxBuffer: 4000,
  }), error => /ACP_NATIVE_TOOLS_ARGUMENT_INVALID/.test(String((error as { stderr?: string }).stderr)));
});

test('macOS pinned native tools read, write, edit and test behind the scoped OS boundary',
  { skip: process.platform !== 'darwin', timeout: 65_000 }, async () => {
    const result = await run(process.execPath, [script], {
      cwd: process.cwd(), timeout: 63_000, maxBuffer: 6000, env: { PATH: '/usr/bin:/bin' },
    });
    const summary = JSON.parse(result.stdout.trim());
    assert.equal(summary.outcome, 'pass');
    assert.equal(summary.agent, 'pinned-codex-acp@2.12.1');
    assert.equal(summary.upstream, 'local-responses-fixture');
    assert.equal(summary.modelRequests, 0);
    assert.equal(summary.fixtureModel, 'gpt-5.5');
    assert.ok(['shell_command', 'exec_command'].includes(summary.nativeTool));
    assert.equal(summary.mode, 'agent-full-access');
    assert.equal(summary.nativePolicy, 'dangerFullAccess');
    assert.equal(summary.externalSandbox, false);
    assert.equal(summary.fixtureRequests, 4);
    assert.equal(summary.completedToolCalls, 3);
    assert.deepEqual(summary.toolExitCodes, [0, 0, 0]);
    assert.equal(summary.tests, 2);
    assert.equal(summary.passed, 2);
    assert.equal(summary.failed, 0);
    assert.equal(summary.negativeAssertions, 18);
    assert.equal(summary.readonlyInputsSkillsWiki, 'denied');
    assert.match(summary.outputSha256, /^[0-9a-f]{64}$/);
  });

test('macOS pinned Luna Code Mode executes nested native tools through its V8 host',
  { skip: process.platform !== 'darwin', timeout: 65_000 }, async () => {
    const result = await run(process.execPath, [script, '--code-mode'], {
      cwd: process.cwd(), timeout: 63_000, maxBuffer: 6000, env: { PATH: '/usr/bin:/bin' },
    });
    const summary = JSON.parse(result.stdout.trim());
    assert.equal(summary.outcome, 'pass');
    assert.equal(summary.agent, 'pinned-codex-acp@2.12.1');
    assert.equal(summary.upstream, 'local-responses-fixture');
    assert.equal(summary.modelRequests, 0);
    assert.equal(summary.fixtureModel, 'gpt-6-luna');
    assert.equal(summary.codeModeUnits, 1);
    assert.equal(summary.codeModeBackend, 'codex-code-mode-host');
    assert.equal(summary.codeOutputVerified, true);
    assert.equal(summary.fixtureRequests, 2);
    assert.equal(summary.completedToolCalls, 3);
    assert.deepEqual(summary.toolExitCodes, [0, 0, 0]);
    assert.equal(summary.mode, 'agent-full-access');
    assert.equal(summary.externalSandbox, false);
    assert.equal(summary.tests, 2);
    assert.equal(summary.passed, 2);
    assert.equal(summary.failed, 0);
    assert.equal(summary.negativeAssertions, 18);
    assert.equal(summary.readonlyInputsSkillsWiki, 'denied');
    assert.equal(summary.permissionRequests, 0);
    assert.equal(summary.outputSha256, 'a2098bd92b10bf8b816d24b7556b1ce8c49a879d130489065ef1051c17e042f6');
  });
