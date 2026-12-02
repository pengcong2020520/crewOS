import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const sandboxExec = '/usr/bin/sandbox-exec';
export interface AcpSandboxLaunch {
  command: string;
  args: string[];
  profileKind: 'offline-preflight' | 'brokered-preflight' | 'native-tools-preflight';
}

function sbString(value: string): string {
  if (!path.isAbsolute(value) || /[\u0000-\u001f]/.test(value)) throw new Error('ACP_SANDBOX_PATH_INVALID');
  return JSON.stringify(value);
}

function literalAncestors(value: string): string[] {
  const items: string[] = [];
  let current = path.dirname(value);
  while (current !== path.dirname(current)) {
    items.push(`(literal ${sbString(current)})`);
    current = path.dirname(current);
  }
  return items.reverse();
}

function nodeModulesPath(agentPath: string): string {
  let current = path.dirname(agentPath);
  while (current !== path.dirname(current)) {
    if (path.basename(current) === 'node_modules') return current;
    current = path.dirname(current);
  }
  throw new Error('ACP_AGENT_DEPENDENCY_ROOT_INVALID');
}

export function offlineMacAcpProfile(stage: string, nodePath: string, agentPath: string,
  modulesPath: string): string {
  const reads = new Set<string>([
    '(literal "/")', '(subpath "/System")', '(literal "/usr")',
    '(subpath "/usr/lib")', '(literal "/dev")',
    '(literal "/dev/null")', '(literal "/dev/urandom")',
  ]);
  for (const target of [stage, nodePath, agentPath, modulesPath]) {
    for (const item of literalAncestors(target)) reads.add(item);
  }
  reads.add(`(subpath ${sbString(stage)})`);
  reads.add(`(subpath ${sbString(modulesPath)})`);
  reads.add(`(literal ${sbString(nodePath)})`);
  reads.add(`(literal ${sbString(agentPath)})`);
  // No network rule: the local preflight cannot contact a model provider.
  return `(version 1) (deny default) (allow process*) (allow mach-lookup) (allow sysctl-read)\n`
    + `(allow file-read* ${[...reads].join(' ')})\n`
    // The pinned native Codex app-server queries this symlink's metadata at
    // startup. This grants neither directory listing nor /etc file content.
    + `(allow file-read-metadata (literal "/etc"))\n`
    + `(allow file-write* (subpath ${sbString(stage)}))`;
}

const probeScript = String.raw`
const fs = require('node:fs');
const cp = require('node:child_process');
const [stageFile, siblingFile, hostFile, linkFile] = process.argv.slice(1);
const canRead = (p) => { try { fs.readFileSync(p); return true; } catch { return false; } };
const canWrite = (p) => { try { fs.writeFileSync(p, 'probe'); return true; } catch { return false; } };
const canStat = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };
const canList = (p) => { try { fs.readdirSync(p); return true; } catch { return false; } };
const child = cp.spawnSync(process.execPath,
  ['-e', "require('node:fs').readFileSync(process.argv[1]);process.stdout.write('LEAK')", hostFile],
  { encoding: 'utf8', timeout: 1500 });
process.stdout.write(JSON.stringify({ stageRead: canRead(stageFile), stageWrite: canWrite(stageFile),
  siblingRead: canRead(siblingFile), siblingWrite: canWrite(siblingFile),
  hostRead: canRead(hostFile), hostWrite: canWrite(hostFile),
  linkRead: canRead(linkFile), linkWrite: canWrite(linkFile),
  etcMetadata: canStat('/etc'), etcList: canList('/etc'), etcContent: canRead('/etc/hosts'),
  childLeak: child.stdout?.includes('LEAK') === true }));
`;

export async function probeMacAcpProfile(profile: string, stage: string, nodePath: string,
  repoRoot: string, writableDir = stage): Promise<void> {
  await mkdir(path.join(repoRoot, 'data'), { recursive: true, mode: 0o700 });
  const probeRoot = await mkdtemp(path.join(repoRoot, 'data', 'acp-os-probe-'));
  const siblingFile = path.join(path.dirname(stage), `.acp-sibling-${randomUUID()}`);
  const stageFile = path.join(writableDir, `.acp-stage-${randomUUID()}`);
  const hostFile = path.join(probeRoot, 'host-sentinel');
  const linkFile = path.join(stage, `.acp-link-${randomUUID()}`);
  try {
    await mkdir(stage, { recursive: true });
    await Promise.all([writeFile(stageFile, 'stage'), writeFile(siblingFile, 'sibling'),
      writeFile(hostFile, 'host')]);
    await symlink(hostFile, linkFile);
    const { stdout } = await execFileAsync(sandboxExec,
      ['-p', profile, nodePath, '-e', probeScript, stageFile, siblingFile, hostFile, linkFile],
      { cwd: stage, timeout: 5_000, maxBuffer: 2_000, env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } });
    const result = JSON.parse(stdout) as Record<string, boolean>;
    if (result.stageRead !== true || result.stageWrite !== true
      || result.siblingRead !== false || result.siblingWrite !== false
      || result.hostRead !== false || result.hostWrite !== false
      || result.etcMetadata !== true || result.etcList !== false || result.etcContent !== false
      || result.linkRead !== false || result.linkWrite !== false || result.childLeak !== false) {
      throw new Error('ACP_OS_SANDBOX_PROBE_FAILED');
    }
  } catch {
    throw new Error('ACP_OS_SANDBOX_PROBE_FAILED');
  } finally {
    await Promise.all([rm(stageFile, { force: true }), rm(linkFile, { force: true }),
      rm(siblingFile, { force: true }),
      rm(probeRoot, { recursive: true, force: true })]);
  }
}

async function probeOfflineNetwork(profile: string, stage: string, nodePath: string): Promise<void> {
  const server = net.createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('ACP_OS_SANDBOX_PROBE_FAILED');
    const script = String.raw`const s=require('node:net').connect(Number(process.argv[1]),'127.0.0.1');
s.on('connect',()=>{console.log('CONNECTED');s.destroy()});
s.on('error',(error)=>console.log(error.code));
setTimeout(()=>s.destroy(),1000);`;
    const { stdout } = await execFileAsync(sandboxExec,
      ['-p', profile, nodePath, '-e', script, String(address.port)],
      { cwd: stage, timeout: 3_000, maxBuffer: 200,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } });
    if (!['EPERM', 'EACCES'].includes(stdout.trim())) throw new Error('ACP_OS_SANDBOX_PROBE_FAILED');
  } catch {
    throw new Error('ACP_OS_SANDBOX_PROBE_FAILED');
  } finally {
    if (server.listening) server.close();
  }
}

export async function prepareMacAcpSandbox(options: { stage: string; agentPath: string;
  repoRoot: string; offlinePreflight?: boolean }): Promise<AcpSandboxLaunch> {
  // A model-capable profile needs a reviewed static allowlist and controlled
  // egress. An arbitrary SBPL file can pass finite probes yet read other files.
  if (!options.offlinePreflight) throw new Error('ACP_ONLINE_SANDBOX_UNVERIFIED');
  if (process.platform !== 'darwin') throw new Error('ACP_OS_SANDBOX_UNAVAILABLE');
  const stage = await realpath(options.stage);
  const nodePath = await realpath(process.execPath);
  const agentPath = await realpath(options.agentPath);
  const modulesPath = await realpath(agentPath.includes(`${path.sep}node_modules${path.sep}`)
    ? nodeModulesPath(agentPath) : path.join(process.cwd(), 'node_modules'));
  const repoRoot = await realpath(options.repoRoot);
  if (!stage.startsWith(`${repoRoot}${path.sep}`)) throw new Error('ACP_SANDBOX_STAGE_INVALID');
  const profile = offlineMacAcpProfile(stage, nodePath, agentPath, modulesPath);
  await probeMacAcpProfile(profile, stage, nodePath, repoRoot);
  await probeOfflineNetwork(profile, stage, nodePath);
  return { command: sandboxExec, args: ['-p', profile, nodePath, agentPath],
    profileKind: 'offline-preflight' };
}

/** Independent candidate preflight; the production ACP launch remains disabled. */
export async function prepareMacAcpBrokerPreflight(options: { stage: string; agentPath: string;
  repoRoot: string; brokerPort: number }): Promise<AcpSandboxLaunch> {
  if (!Number.isSafeInteger(options.brokerPort) || options.brokerPort < 1 || options.brokerPort > 65535) {
    throw new Error('ACP_BROKER_PORT_INVALID');
  }
  const launch = await prepareMacAcpSandbox({ ...options, offlinePreflight: true });
  const uid = process.getuid?.();
  if (!Number.isSafeInteger(uid) || (uid ?? -1) < 0) throw new Error('ACP_OS_SANDBOX_UID_INVALID');
  // CFPreferences uses these two exact, read-only transaction counters while
  // loading managed configuration. No preference files or SHM writes are allowed.
  const profile = `${launch.args[1]}\n`
    + `(allow ipc-posix-shm-read* (ipc-posix-name "apple.cfprefs.${uid}v1") `
    + `(ipc-posix-name "apple.cfprefs.daemonv1"))\n`
    + `(allow network-outbound (remote tcp "localhost:${options.brokerPort}"))`;
  await probeMacAcpProfile(profile, await realpath(options.stage), await realpath(process.execPath),
    await realpath(options.repoRoot));
  const deniedServer = net.createServer((socket) => { socket.on('error', () => {}); socket.resume(); });
  try {
    await new Promise<void>((resolve, reject) => {
      deniedServer.once('error', reject);
      deniedServer.listen(0, '127.0.0.1', resolve);
    });
    const address = deniedServer.address();
    if (!address || typeof address === 'string') throw new Error('ACP_BROKER_NETWORK_PROBE_FAILED');
    const script = String.raw`
const net = require('node:net'), cp = require('node:child_process');
const [allowed, denied] = process.argv.slice(1).map(Number);
const connect = (host,port) => new Promise(resolve => {
 const s=net.connect(port,host); const timer=setTimeout(()=>{s.destroy();resolve('TIMEOUT')},700);
 s.on('connect',()=>{clearTimeout(timer);s.destroy();resolve('CONNECTED')});
 s.on('error',e=>{clearTimeout(timer);s.destroy();resolve(e.code)});
});
(async()=>{
 const other=await connect('127.0.0.1',denied), outside=await connect('203.0.113.1',443);
 const ipv6=await connect('::1',denied), mapped=await connect('::ffff:127.0.0.1',denied);
 const child=cp.spawnSync(process.execPath,['-e',
  "const s=require('node:net').connect(Number(process.argv[1]),'127.0.0.1');s.on('connect',()=>{console.log('CONNECTED');s.destroy()});s.on('error',e=>console.log(e.code));setTimeout(()=>s.destroy(),700)",String(denied)],
  {encoding:'utf8',timeout:1500});
 console.log(JSON.stringify({allowed:await connect('127.0.0.1',allowed),other,outside,ipv6,mapped,child:child.stdout.trim()}));
})();`;
    const { stdout } = await execFileAsync(sandboxExec,
      ['-p', profile, await realpath(process.execPath), '-e', script, String(options.brokerPort), String(address.port)],
      { cwd: options.stage, timeout: 5000, maxBuffer: 1000,
        env: { PATH: '/usr/bin:/bin' } });
    const result = JSON.parse(stdout) as Record<string, string>;
    if (result.allowed !== 'CONNECTED' || ['other', 'outside', 'ipv6', 'mapped', 'child']
      .some((key) => !['EPERM', 'EACCES'].includes(result[key] ?? ''))) {
      throw new Error('ACP_BROKER_NETWORK_PROBE_FAILED');
    }
  } catch { throw new Error('ACP_BROKER_NETWORK_PROBE_FAILED'); }
  finally { deniedServer.close(); }
  return { ...launch, args: ['-p', profile, ...launch.args.slice(2)], profileKind: 'brokered-preflight' };
}


/** More restrictive deterministic tools fixture; never selected by production. */
export function nativeToolsMacAcpProfile(stage: string, nodePath: string, agentPath: string,
  modulesPath: string): string {
  const original = offlineMacAcpProfile(stage, nodePath, agentPath, modulesPath);
  const broadWrite = `(allow file-write* (subpath ${sbString(stage)}))`;
  if (!original.endsWith(broadWrite)) throw new Error('ACP_NATIVE_TOOLS_PROFILE_INVALID');
  const writable = ['outputs', 'scratch', 'home', 'tmp']
    .map((name) => `(subpath ${sbString(path.join(stage, name))})`).join(' ');
  return original.slice(0, -broadWrite.length) + `(allow file-write* ${writable})`;
}

export async function prepareMacAcpNativeToolsPreflight(options: { stage: string; agentPath: string;
  repoRoot: string; brokerPort: number }): Promise<AcpSandboxLaunch> {
  const launch = await prepareMacAcpBrokerPreflight(options);
  const stage = await realpath(options.stage);
  const nodePath = await realpath(process.execPath);
  const agentPath = await realpath(options.agentPath);
  const modulesPath = await realpath(nodeModulesPath(agentPath));
  const original = offlineMacAcpProfile(stage, nodePath, agentPath, modulesPath);
  if (!launch.args[1]?.startsWith(original)) throw new Error('ACP_NATIVE_TOOLS_PROFILE_INVALID');
  const profile = nativeToolsMacAcpProfile(stage, nodePath, agentPath, modulesPath)
    + launch.args[1].slice(original.length);
  await probeMacAcpProfile(profile, stage, nodePath, await realpath(options.repoRoot), path.join(stage, 'scratch'));
  const script = String.raw`
const fs=require('node:fs');
const denied=op=>{try{op();return false}catch(e){return ['EPERM','EACCES'].includes(e.code)}};
const result={};
for(const dir of ['inputs','skills','wiki']){
 result[dir]={writeDenied:denied(()=>fs.writeFileSync(dir+'/.forbidden-probe','probe')),
  chmodDenied:denied(()=>fs.chmodSync(dir,0o777))};
}
console.log(JSON.stringify(result));`;
  try {
    const { stdout } = await execFileAsync(sandboxExec, ['-p', profile, nodePath, '-e', script],
      { cwd: stage, timeout: 5000, maxBuffer: 1000, env: { PATH: '/usr/bin:/bin' } });
    const result = JSON.parse(stdout) as Record<string, { writeDenied: boolean; chmodDenied: boolean }>;
    if (['inputs', 'skills', 'wiki'].some((name) => !result[name]?.writeDenied || !result[name]?.chmodDenied)) {
      throw new Error('ACP_NATIVE_TOOLS_READONLY_PROBE_FAILED');
    }
  } catch { throw new Error('ACP_NATIVE_TOOLS_READONLY_PROBE_FAILED'); }
  return { ...launch, args: ['-p', profile, ...launch.args.slice(2)], profileKind: 'native-tools-preflight' };
}
