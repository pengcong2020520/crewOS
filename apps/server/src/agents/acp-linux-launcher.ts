import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { ACP_ROLE_BOOTSTRAP_MAX_BYTES, type AcpRoleBootstrapFile } from './acp-role-bootstrap.js';

const execute = promisify(execFile);
export async function stopAcpResources(operations:{closeBroker():Promise<void>;stopContainer():Promise<void>;notifyCancel?():Promise<unknown>}):Promise<{brokerClosed:boolean;containerClean:boolean}> {
  const closing=Promise.resolve().then(operations.closeBroker);
  const stopping=(async()=>{
    if(operations.notifyCancel){const notified=Promise.resolve().then(operations.notifyCancel).catch(()=>undefined);
      await new Promise<void>(resolve=>{const timer=setTimeout(resolve,250);void notified.then(()=>{clearTimeout(timer);resolve();});});}
    await operations.stopContainer();
  })();
  const [broker,container]=await Promise.allSettled([closing,stopping]);
  return {brokerClosed:broker.status==='fulfilled',containerClean:container.status==='fulfilled'};
}
export const ACP_NODE_IMAGE = 'node@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54';
export const ACP_NATIVE_PIDS = 128;
export interface LinuxAcpMounts {
  inputs: string; skills: string; wiki: string; outputs: string; scratch: string;
}
export interface LinuxAcpOptions {
  /** Explicit native profile; outer OS fencing is inspected before a task prompt. */
  profile?: 'workspace-write' | 'verified-outer-container-code-mode';
  mounts: LinuxAcpMounts;
  nodeModulesPath: string;
  bridgeScript: string;
  bridgeSha256?: string;
  socketPath: string;
  capability: string;
  /** Parent-owned pinned role rules; mandatory for the production native profile. */
  roleBootstrap?: AcpRoleBootstrapFile;
  dockerBin?: string;
  /** Trusted offline probes may replace the agent with a mounted fixed script. */
  probeScript?: string;
}

async function safeExisting(file: string, kind: 'file' | 'directory' | 'socket'): Promise<string> {
  if (!path.isAbsolute(file) || /[,\x00-\x1f\x7f]/.test(file)) throw new Error('ACP_LINUX_PATH_INVALID');
  const info = await lstat(file);
  if (info.isSymbolicLink() || (kind === 'file' ? !info.isFile() : kind === 'directory' ? !info.isDirectory() : !info.isSocket())
    || await realpath(file) !== file) throw new Error('ACP_LINUX_PATH_UNSAFE');
  return file;
}

export async function linuxAcpArguments(options: LinuxAcpOptions, name: string): Promise<string[]> {
  if (!/^crewos-acp-[a-f0-9-]{36}$/.test(name) || !/^[a-f0-9]{64}$/.test(options.capability)) {
    throw new Error('ACP_LINUX_CONFIG_INVALID');
  }
  if (options.profile === 'verified-outer-container-code-mode' && !options.probeScript && !options.roleBootstrap) {
    throw new Error('ACP_ROLE_BOOTSTRAP_REQUIRED');
  }
  if (options.profile === 'verified-outer-container-code-mode' && !options.probeScript && !options.bridgeSha256) {
    throw new Error('ACP_BRIDGE_COPY_REQUIRED');
  }
  if (options.bridgeSha256) {
    const file = await safeExisting(options.bridgeScript, 'file'); const info = await lstat(file);
    const bytes = await readFile(file);
    if (info.nlink !== 1 || (info.mode & 0o7777) !== 0o444 || !bytes.length || bytes.length > 64 * 1024
      || !/^[a-f0-9]{64}$/.test(options.bridgeSha256)
      || createHash('sha256').update(bytes).digest('hex') !== options.bridgeSha256) throw new Error('ACP_BRIDGE_COPY_UNVERIFIED');
  }
  if (options.roleBootstrap) {
    const file = await safeExisting(options.roleBootstrap.file, 'file');
    const bytes = await readFile(file);
    if (!bytes.length || bytes.length > ACP_ROLE_BOOTSTRAP_MAX_BYTES || !/^[a-f0-9]{64}$/.test(options.roleBootstrap.sha256)
      || createHash('sha256').update(bytes).digest('hex') !== options.roleBootstrap.sha256) throw new Error('ACP_ROLE_BOOTSTRAP_UNVERIFIED');
  }
  const args = ['run', '--interactive', '--rm', '--pull=never', '--name', name, '--label', 'crewos.acp.candidate=true',
    '--network=none', '--read-only', '--user=65534:65534', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', `--pids-limit=${ACP_NATIVE_PIDS}`, '--memory=256m', '--cpus=1',
    '--tmpfs=/tmp:rw,nosuid,nodev,size=64m',
    '--tmpfs=/home/agent:rw,nosuid,nodev,size=16m,uid=65534,gid=65534,mode=700',
    '--env=HOME=/home/agent', '--env=CODEX_HOME=/home/agent/.codex', '--env=TMPDIR=/tmp',
    '--env=NO_BROWSER=1', '--env=INITIAL_AGENT_MODE=workspace-write',
    '--env=CREWOS_ACP_PROFILE=' + (options.profile ?? 'workspace-write'),
    '--env=CREWOS_ACP_CAPABILITY=' + options.capability,
    '--env=CREWOS_ACP_SOCKET=/run/crewos-broker.sock', '--workdir=/work'];
  for (const scope of ['inputs', 'skills', 'wiki', 'outputs', 'scratch'] as const) {
    const source = await safeExisting(options.mounts[scope], 'directory');
    args.push('--mount', `type=bind,source=${source},target=/work/${scope}${scope === 'outputs' || scope === 'scratch' ? '' : ',readonly'}`);
  }
  if (options.roleBootstrap) args.push('--mount', `type=bind,source=${options.roleBootstrap.file},target=/work/AGENTS.md,readonly`);
  args.push('--mount', `type=bind,source=${await safeExisting(options.nodeModulesPath, 'directory')},target=/opt/runtime/node_modules,readonly`,
    '--mount', `type=bind,source=${await safeExisting(options.bridgeScript, 'file')},target=/opt/crewos/acp-bridge.mjs,readonly`,
    '--mount', `type=bind,source=${await safeExisting(options.socketPath, 'socket')},target=/run/crewos-broker.sock,readonly`);
  if (options.probeScript) args.push('--mount', `type=bind,source=${await safeExisting(options.probeScript, 'file')},target=/opt/crewos/probe.mjs,readonly`);
  args.push(ACP_NODE_IMAGE, 'node', '/opt/crewos/acp-bridge.mjs',
    options.probeScript ? '/opt/crewos/probe.mjs' : '/opt/runtime/node_modules/@agentclientprotocol/codex-acp/dist/index.js');
  return args;
}

export class LinuxAcpContainer {
  readonly name = `crewos-acp-${randomUUID()}`;
  private child?: ChildProcessWithoutNullStreams;
  constructor(readonly options: LinuxAcpOptions) {}
  private environment(): NodeJS.ProcessEnv {
    const socket = `unix:///run/user/${process.getuid?.()}/docker.sock`;
    if (!process.getuid?.() || process.env.DOCKER_HOST && process.env.DOCKER_HOST !== socket) throw new Error('ACP_DOCKER_SOCKET_UNVERIFIED');
    return { PATH: '/usr/local/bin:/usr/bin:/bin', DOCKER_HOST: socket };
  }
  async start(signal: AbortSignal): Promise<ChildProcessWithoutNullStreams> {
    signal.throwIfAborted();
    if (process.platform !== 'linux') throw new Error('ACP_LINUX_REQUIRED');
    const docker = this.options.dockerBin ?? 'docker';
    const env = this.environment();
    const { stdout } = await execute(docker, ['info', '--format', '{{json .}}'], { timeout: 5_000, signal, env });
    const info = JSON.parse(stdout) as { SecurityOptions?: string[]; CgroupVersion?: string; CgroupDriver?: string; Warnings?: string[] };
    if (!info.SecurityOptions?.includes('name=rootless') || info.CgroupVersion !== '2'
      || info.CgroupDriver !== 'systemd' || info.Warnings?.some(w => /limit.*not supported|no.*limit support/i.test(w))) {
      throw new Error('ACP_LINUX_DOCKER_UNVERIFIED');
    }
    const args = await linuxAcpArguments(this.options, this.name);
    if (!this.options.probeScript) {
      for (const [pkg,version] of [['@agentclientprotocol/sdk','2.12.0'],['@agentclientprotocol/codex-acp','2.12.1'],['@openai/codex','0.172.0']]) {
        const metadata = await safeExisting(path.join(this.options.nodeModulesPath,pkg!,'package.json'),'file');
        if ((JSON.parse(await readFile(metadata,'utf8')) as {version?:string}).version !== version) throw new Error('ACP_LINUX_RUNTIME_VERSION_UNVERIFIED');
      }
    }
    signal.throwIfAborted();
    this.child = spawn(docker, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    await new Promise<void>((resolve, reject) => {
      this.child!.once('spawn', resolve); this.child!.once('error', reject);
    });
    if (this.options.profile === 'verified-outer-container-code-mode') {
      let verified = false;
      for (let i = 0; i < 30 && !verified; i++) {
        signal.throwIfAborted();
        try {
          const {stdout} = await execute(docker,['inspect',this.name],{timeout:2_000,signal,env});
          const info = JSON.parse(stdout)[0]; const h = info.HostConfig;
          if (info.Config.User !== '65534:65534' || h.NetworkMode !== 'none' || h.ReadonlyRootfs !== true
            || !h.CapDrop?.includes('ALL') || !h.SecurityOpt?.includes('no-new-privileges')
            || h.Memory !== 256*1024*1024 || h.PidsLimit !== ACP_NATIVE_PIDS || h.NanoCpus !== 1_000_000_000) throw new Error('ACP_LINUX_OUTER_PROFILE_UNVERIFIED');
          const expected=new Map(Object.entries(this.options.mounts).map(([scope,source])=>[`/work/${scope}`,{source,rw:scope==='outputs'||scope==='scratch'}]));
          expected.set('/opt/runtime/node_modules',{source:this.options.nodeModulesPath,rw:false});
          expected.set('/opt/crewos/acp-bridge.mjs',{source:this.options.bridgeScript,rw:false});
          expected.set('/run/crewos-broker.sock',{source:this.options.socketPath,rw:false});
          if(this.options.roleBootstrap)expected.set('/work/AGENTS.md',{source:this.options.roleBootstrap.file,rw:false});
          if(this.options.probeScript)expected.set('/opt/crewos/probe.mjs',{source:this.options.probeScript,rw:false});
          const binds=info.Mounts.filter((m:{Type:string})=>m.Type==='bind');
          if(binds.length!==expected.size||binds.some((m:{Destination:string;Source:string;RW:boolean})=>{
            const e=expected.get(m.Destination);return !e||e.source!==m.Source||e.rw!==m.RW;
          })||Object.keys(h.Tmpfs??{}).some(t=>!['/tmp','/home/agent'].includes(t)))throw new Error('ACP_LINUX_OUTER_PROFILE_UNVERIFIED');
          if(info.Config.Env.some((v:string)=>/^(MODEL_|FEISHU_|OPENCLAW_|DOCKER_HOST=|.*API_KEY=|.*APP_SECRET=|.*HMAC)/.test(v)))throw new Error('ACP_LINUX_OUTER_PROFILE_UNVERIFIED');
          verified = true;
        } catch(error) {
          if (/ACP_LINUX_OUTER_PROFILE_UNVERIFIED/.test(String(error))) throw error;
          await new Promise(resolve=>setTimeout(resolve,100));
        }
      }
      if (!verified) throw new Error('ACP_LINUX_OUTER_PROFILE_UNVERIFIED');
    }
    if (this.child.exitCode !== null || this.child.signalCode !== null) throw new Error('ACP_LINUX_CONTAINER_EXITED');
    return this.child;
  }
  async stop(): Promise<void> {
    // Configuration/info/path checks cannot have created a container before
    // the docker CLI was spawned; keep those failures genuinely not_started.
    if (!this.child?.pid) return;
    // docker CLI termination alone leaves descendants in the container alive.
    const env = this.environment();
    try { await execute(this.options.dockerBin ?? 'docker', ['rm', '-f', this.name], { timeout: 10_000, env }); }
    catch { /* Probe absence below; daemon failure must never be labelled clean. */ }
    this.child?.kill('SIGKILL');
    let exists = false;
    try { await execute(this.options.dockerBin ?? 'docker', ['inspect', this.name], { timeout: 5_000, env }); exists = true; }
    catch (error) {
      if (!/No such (object|container)/i.test(String((error as { stderr?: string }).stderr))) throw new Error('ACP_LINUX_CLEANUP_UNVERIFIED');
    }
    if (exists) throw new Error('ACP_LINUX_CLEANUP_UNVERIFIED');
  }
}
