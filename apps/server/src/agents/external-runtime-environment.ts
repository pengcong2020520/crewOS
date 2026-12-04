import { execFile } from 'node:child_process';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';

export const OPENCLAW_VERSION = '2026.11.12';
export const OPENCLAW_SANDBOX_IMAGE = 'sha256:663d12b367ba9e5c02d82d0c30d3265c77db7d5a0d410f6c6abac2d9ab9fbde1';
const run = promisify(execFile);
// The fixed OpenClaw package exports manifest is 161 KB; metadata remains bounded.
const maxMetadataBytes = 256 * 1024;

export function externalRuntimeSelection(env: NodeJS.ProcessEnv): ReadonlySet<string> {
  const ids = (env.CREWOS_EXTERNAL_RUNTIMES ?? '').split(',').map(v => v.trim()).filter(Boolean);
  if (new Set(ids).size !== ids.length || ids.some(id => !['openclaw', 'acp:codex'].includes(id))) {
    throw new Error('EXTERNAL_RUNTIME_SELECTION_INVALID');
  }
  if (ids.length) {
    let base: URL;
    try { base = new URL(env.MODEL_BASE_URL ?? ''); } catch { throw new Error('EXTERNAL_MODEL_ROUTE_UNVERIFIED'); }
    if (base.protocol !== 'https:' || base.hostname !== 'opencode.ai' || base.port || base.username || base.password
      || base.search || base.hash || !['/inference/go/anthropic', '/inference/go/v1', '/inference/go/openai/v1'].includes(base.pathname.replace(/\/$/, ''))
      || env.MODEL_NAME !== 'gpt-6-luna' || !env.MODEL_API_KEY?.trim()) throw new Error('EXTERNAL_MODEL_ROUTE_UNVERIFIED');
  }
  return new Set(ids);
}

export async function externalRuntimePath(file: string | undefined, kind: 'file' | 'directory'): Promise<string> {
  if (!file || !path.isAbsolute(file) || /[,\x00-\x1f\x7f]/.test(file)) throw new Error('EXTERNAL_RUNTIME_PATH_INVALID');
  const info = await lstat(file);
  if (info.isSymbolicLink() || (kind === 'file' ? !info.isFile() : !info.isDirectory())
    || await realpath(file) !== file || (info.mode & 0o022)) throw new Error('EXTERNAL_RUNTIME_PATH_UNSAFE');
  return file;
}

export async function assertRuntimePackage(root: string, name: string, version: string): Promise<void> {
  const file = await externalRuntimePath(path.join(root, name, 'package.json'), 'file');
  const info = await lstat(file);
  if (info.size > maxMetadataBytes || JSON.parse(await readFile(file, 'utf8')).version !== version) {
    throw new Error('EXTERNAL_RUNTIME_VERSION_UNVERIFIED');
  }
}

export async function assertRuntimeDependency(root: string, from: string, dependency: string, version: string): Promise<void> {
  const file = createRequire(path.join(root,from,'package.json')).resolve(`${dependency}/package.json`);
  const relative = path.relative(root,file);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('EXTERNAL_RUNTIME_DEPENDENCY_UNVERIFIED');
  await externalRuntimePath(file,'file');
  if ((await lstat(file)).size > maxMetadataBytes || JSON.parse(await readFile(file,'utf8')).version !== version) {
    throw new Error('EXTERNAL_RUNTIME_DEPENDENCY_UNVERIFIED');
  }
}

/** Startup inventory probe only: never opens a model or native agent session. */
export async function preflightExternalDocker(images: readonly string[]): Promise<string> {
  if (process.platform !== 'linux' || !process.getuid?.()) throw new Error('EXTERNAL_RUNTIME_LINUX_REQUIRED');
  const dockerHost = `unix:///run/user/${process.getuid()}/docker.sock`;
  if (process.env.DOCKER_HOST && process.env.DOCKER_HOST !== dockerHost) throw new Error('EXTERNAL_RUNTIME_DOCKER_UNVERIFIED');
  const env = { PATH:'/usr/local/bin:/usr/bin:/bin', DOCKER_HOST:dockerHost };
  const info = JSON.parse((await run('docker', ['info','--format','{{json .}}'], {env,timeout:5_000,maxBuffer:64_000})).stdout);
  if (!info.SecurityOptions?.includes('name=rootless') || info.CgroupVersion !== '2' || info.CgroupDriver !== 'systemd'
    || info.Warnings?.some((v: string) => /limit.*not supported|no.*limit support/i.test(v))) {
    throw new Error('EXTERNAL_RUNTIME_DOCKER_UNVERIFIED');
  }
  for (const image of new Set(images)) {
    if (!/^(?:node@)?sha256:[a-f0-9]{64}$/.test(image)) throw new Error('EXTERNAL_RUNTIME_IMAGE_UNVERIFIED');
    const inspected = JSON.parse((await run('docker', ['image','inspect',image], {env,timeout:5_000,maxBuffer:64_000})).stdout);
    if (!Array.isArray(inspected) || inspected.length !== 1 || !/^sha256:[a-f0-9]{64}$/.test(inspected[0]?.Id)) {
      throw new Error('EXTERNAL_RUNTIME_IMAGE_UNVERIFIED');
    }
  }
  return dockerHost;
}

export async function assertOpenClawNode(file: string): Promise<void> {
  await externalRuntimePath(file, 'file');
  const { stdout } = await run(file, ['--version'], {env:{PATH:'/usr/local/bin:/usr/bin:/bin'},timeout:5_000,maxBuffer:256});
  if (stdout.trim() !== 'v24.22.3') throw new Error('EXTERNAL_RUNTIME_NODE_VERSION_UNVERIFIED');
}
