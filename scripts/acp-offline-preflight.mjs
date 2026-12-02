import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { prepareMacAcpSandbox } from '../dist/apps/server/src/agents/acp-os-sandbox.js';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = process.argv.includes('--fixture');
const agentPath = fixture ? path.join(repoRoot, 'test/fixtures/fake-acp-agent.mjs')
  : require.resolve('@agentclientprotocol/codex-acp');
await mkdir(path.join(repoRoot, 'data'), { recursive: true, mode: 0o700 });
const stage = await mkdtemp(path.join(repoRoot, 'data/acp-offline-preflight-'));
let child;
let connection;
let phase = 'sandbox';
let stderrSample = '';
try {
  await Promise.all([mkdir(path.join(stage, 'home', '.codex'), { recursive: true }),
    mkdir(path.join(stage, 'tmp'))]);
  const launch = await prepareMacAcpSandbox({ stage, agentPath, repoRoot, offlinePreflight: true });
  phase = 'spawn';
  // Deliberately omit Codex/ChatGPT auth, model keys, Feishu secrets and network.
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: path.join(stage, 'home'),
    CODEX_HOME: path.join(stage, 'home', '.codex'),
    TMPDIR: path.join(stage, 'tmp'), NO_BROWSER: '1', INITIAL_AGENT_MODE: 'workspace-write',
    CODEX_CONFIG: JSON.stringify({ sandbox_mode: 'workspace-write', approval_policy: 'never' }) };
  child = spawn(launch.command, [...launch.args, ...(fixture ? ['success'] : [])], { cwd: stage, env,
    stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  child.stderr.on('data', (chunk) => {
    // Native startup diagnostics may contain paths or request material. Keep
    // only a bounded in-memory sample and emit fixed categories below.
    stderrSample = (stderrSample + chunk.toString()).slice(-4096);
  });
  const acp = client({ name: 'CrewOS offline ACP preflight' });
  connection = acp.connect(ndJsonStream(Writable.toWeb(child.stdin),
    Readable.toWeb(child.stdout)));
  phase = 'initialize';
  const initialized = await connection.agent.request(methods.agent.initialize,
    { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {},
      clientInfo: { name: 'CrewOS offline ACP preflight', version: '0.2.0' } },
    { cancellationSignal: AbortSignal.timeout(12_000), stopWaitingOnCancel: true });
  assert.equal(initialized.protocolVersion, PROTOCOL_VERSION, 'ACP_PROTOCOL_MISMATCH');
  console.log(JSON.stringify({ outcome: 'pass', protocolVersion: initialized.protocolVersion,
    sandbox: 'macos-deny-default-offline', hostAndChildReadWriteProbe: 'denied',
    loopbackNetworkProbe: 'denied',
    systemMetadataProbe: 'etc-metadata-only', systemContentProbe: 'denied',
    agent: fixture ? 'protocol-fixture' : 'pinned-codex-acp', auth: 'none', modelRequests: 0 }));
} catch (error) {
  const code = error instanceof Error ? error.message.match(/^([A-Z][A-Z0-9_]+)(?::|$)/)?.[1] : undefined;
  const nativeExit = stderrSample.match(/Codex app-server exited with code (\d+)/);
  console.error(JSON.stringify({ outcome: 'fail', code: code ?? 'ACP_OFFLINE_PREFLIGHT_FAILED',
    phase, agent: fixture ? 'protocol-fixture' : 'pinned-codex-acp', auth: 'none', modelRequests: 0,
    diagnostics: { nativeExitCode: nativeExit ? Number(nativeExit[1]) : null,
      permissionDenied: /Operation not permitted|Permission denied|os error [13]\b/.test(stderrSample) } }));
  process.exitCode = 1;
} finally {
  connection?.close();
  if (child?.pid) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }
  await rm(stage, { recursive: true, force: true });
}
