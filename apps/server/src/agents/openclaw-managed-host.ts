import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { OpenClawGatewayTransport, type GatewayRpc } from './openclaw-gateway-transport.js';
import { stageGatewayRoleBootstrap, type GatewayRoleBootstrap } from './openclaw-role-bootstrap.js';

export interface ManagedGatewayHost {
  gateway: GatewayRpc;
  stop(): Promise<void>;
}
export interface ManagedGatewayHostOptions {
  directory: string; nodePath: string; openclawEntry: string; dockerHost: string; sandboxImage: string;
  brokerBaseUrl: string; capability: string; maxOutputTokens?: number; signal: AbortSignal;
  roleBootstrap: GatewayRoleBootstrap;
}
export function boundGatewayOperation<T>(work: Promise<T>, ms: number, code: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(code)), ms);
    work.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

/** Config contains only a short-lived broker capability, never the supplier key. */
export function managedGatewayConfig(options: ManagedGatewayHostOptions, port: number, token: string) {
  return {
    logging: { file: path.join(options.directory, 'gateway.log') },
    gateway: { mode: 'local', bind: 'loopback', port, auth: { mode: 'token', token }, controlUi: { enabled: false } },
    browser: { enabled: false }, cron: { enabled: false }, discovery: { mdns: { mode: 'off' } },
    agents: { defaults: { workspace: path.join(options.directory, 'workspace'), skipOptionalBootstrapFiles: ['USER.md'],
      model: { primary: 'go/gpt-6-luna' }, models: { 'go/gpt-6-luna': { agentRuntime: { id: 'openclaw' }, params: { maxTokens: options.maxOutputTokens ?? 2048 } } },
      sandbox: { mode: 'all', backend: 'docker', scope: 'session', workspaceAccess: 'none',
        docker: { image: options.sandboxImage, user: '0:0', network: 'none', readOnlyRoot: true, capDrop: ['ALL'], pidsLimit: 64, memory: '256m' } } },
      entries: { crewos: { skills: options.roleBootstrap.skills.map(skill => skill.id) } } },
    tools: { allow: ['read', 'write', 'edit', 'apply_patch'], deny: ['skills_read', 'skills_search'], toolSearch: false, codeMode: false,
      sessions: { visibility: 'self' }, agentToAgent: { enabled: false } },
    models: { mode: 'replace', providers: { go: { baseUrl: options.brokerBaseUrl, api: 'openai-responses',
      apiKey: options.capability, agentRuntime: { id: 'openclaw' }, models: [{ id: 'gpt-6-luna', name: 'Bounded gpt-6-luna',
        reasoning: false, input: ['text'], cost: { input: .1, output: .5, cacheRead: .01, cacheWrite: .25 },
        contextWindow: 272000, maxTokens: options.maxOutputTokens ?? 2048, agentRuntime: { id: 'openclaw' } }] } } },
  };
}

async function unusedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('GATEWAY_HOST_PORT_INVALID');
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return address.port;
}
async function stopChild(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit').then(() => true, () => false);
  const kill = (signal: NodeJS.Signals) => {
    try { if (child.pid) process.kill(-child.pid, signal); } catch { child.kill(signal); }
  };
  kill('SIGTERM');
  if (!await Promise.race([exited, delay(5_000).then(() => false)])) {
    kill('SIGKILL');
    if (!await Promise.race([exited, delay(2_000).then(() => false)])) throw new Error('GATEWAY_HOST_STOP_UNCONFIRMED');
  }
}

export async function launchManagedGateway(options: ManagedGatewayHostOptions): Promise<ManagedGatewayHost> {
  const outputTokens = options.maxOutputTokens ?? 2048;
  if (process.platform !== 'linux' || !/^sha256:[a-f0-9]{64}$/.test(options.sandboxImage)
    || !Number.isSafeInteger(outputTokens) || outputTokens < 1 || outputTokens > 4096
    || !path.isAbsolute(options.nodePath) || !path.isAbsolute(options.openclawEntry)
    || !options.dockerHost.startsWith('unix:///')) throw new Error('GATEWAY_HOST_CONFIG_INVALID');
  options.signal.throwIfAborted();
  const node = await realpath(options.nodePath); const entry = await realpath(options.openclawEntry);
  const directories = ['home', 'state', 'tmp'];
  for (const dir of directories) await mkdir(path.join(options.directory, dir), { mode: 0o700 });
  await stageGatewayRoleBootstrap(options.directory, options.roleBootstrap);
  const port = await unusedPort(); const token = randomBytes(32).toString('hex');
  const configFile = path.join(options.directory, 'config.json');
  await writeFile(configFile, JSON.stringify(managedGatewayConfig(options, port, token)), { mode: 0o600, flag: 'wx' });
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const identityFile = path.join(options.directory, 'identity.json');
  await writeFile(identityFile, JSON.stringify({ deviceId: createHash('sha256').update(raw).digest('hex'),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }), privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) }),
  { mode: 0o600, flag: 'wx' });
  const env: NodeJS.ProcessEnv = { PATH: `${path.dirname(node)}:/usr/local/bin:/usr/bin:/bin`, LANG: 'C.UTF-8',
    HOME: path.join(options.directory, 'home'), TMPDIR: path.join(options.directory, 'tmp'),
    OPENCLAW_HOME: path.join(options.directory, 'home'), OPENCLAW_STATE_DIR: path.join(options.directory, 'state'),
    OPENCLAW_CONFIG_PATH: configFile, OPENCLAW_CONFIG_READONLY: '1', OPENCLAW_OFFLINE: '1', DOCKER_HOST: options.dockerHost };
  const security = await promisify(execFile)('docker', ['info', '--format', '{{json .SecurityOptions}}'],
    { env, timeout: 5_000, maxBuffer: 8192 });
  const optionsList: unknown = JSON.parse(security.stdout);
  if (!Array.isArray(optionsList) || !optionsList.includes('name=rootless')) throw new Error('GATEWAY_ROOTLESS_DOCKER_REQUIRED');
  const child = spawn(node, [entry, 'gateway', 'run', '--port', String(port), '--bind', 'loopback'],
    { cwd: options.directory, env, detached: true, stdio: ['ignore', 'ignore', 'ignore'] });
  let spawnError = false; child.once('error', () => { spawnError = true; });
  const transport = new OpenClawGatewayTransport({ url: `ws://127.0.0.1:${port}`, bootstrapToken: token,
    identityFile, deviceTokenFile: path.join(options.directory, 'device-token.json') });
  let stopPromise: Promise<void> | undefined;
  const stop = () => stopPromise ??= (async () => {
    let closeFailed = false;
    const closing = boundGatewayOperation(transport.close(), 5_000, 'GATEWAY_TRANSPORT_STOP_UNCONFIRMED')
      .catch(() => { closeFailed = true; });
    await Promise.all([closing, stopChild(child)]); // SIGTERM is sent immediately, without waiting for the socket.
    // Only this attempt's private registry is selected; never prune the daemon.
    const cli = async (args: string[]) => promisify(execFile)(node, [entry, 'sandbox', ...args],
      { cwd: options.directory, env, timeout: 15_000, maxBuffer: 32_768 });
    await cli(['recreate', '--all', '--force']);
    const listed = JSON.parse((await cli(['list', '--json'])).stdout) as { containers?: unknown; browsers?: unknown };
    if (!Array.isArray(listed.containers) || listed.containers.length
      || !Array.isArray(listed.browsers) || listed.browsers.length) throw new Error('GATEWAY_SANDBOX_CLEANUP_UNCONFIRMED');
    if (closeFailed) throw new Error('GATEWAY_TRANSPORT_STOP_UNCONFIRMED');
  })();
  try {
    const deadline = Date.now() + 25_000;
    while (true) {
      options.signal.throwIfAborted();
      if (spawnError || child.exitCode !== null || child.signalCode !== null) throw new Error('GATEWAY_HOST_START_FAILED');
      const ready = await new Promise<boolean>(resolve => {
        const socket = net.connect(port, '127.0.0.1');
        const done = (result: boolean) => { socket.destroy(); resolve(result); };
        socket.once('connect', () => done(true)); socket.once('error', () => done(false)); socket.setTimeout(200, () => done(false));
      });
      if (ready) break;
      if (Date.now() >= deadline) throw new Error('GATEWAY_HOST_START_TIMEOUT');
      await delay(100, undefined, { signal: options.signal });
    }
    await transport.request('health', {}, { signal: options.signal, timeoutMs: 20_000 });
    return { gateway: transport, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
