import { execFileSync } from 'node:child_process';
import { accessSync, constants, lstatSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function parseRuntimeManifest(body, repoRoot) {
  const value = JSON.parse(body);
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !['version', 'instance', 'runtimeRoot', 'limactl'].includes(key))
    || value.version !== 1 || !/^[a-z][a-z0-9-]{0,39}$/.test(value.instance)
    || value.runtimeRoot !== repoRoot || !path.isAbsolute(value.limactl)
    || !value.limactl.endsWith('/limactl')) throw new Error('LINUX_RUNTIME_MANIFEST_INVALID');
  return value;
}
export function linuxServiceArgs(service, command) {
  if (!['business', 'admin'].includes(service)) throw new Error('LINUX_RUNTIME_SERVICE_INVALID');
  const unit = `crewos-${service}.service`;
  if (command === 'start') return ['systemctl', '--user', 'restart', unit];
  if (command === 'stop') return ['systemctl', '--user', 'stop', unit];
  if (command === 'status') return ['systemctl', '--user', 'show', unit,
    '--property=ActiveState,SubState,MainPID,ExecMainStatus'];
  throw new Error('LINUX_RUNTIME_MANAGED_SERVICE: use the Linux deployment guide to update or uninstall');
}
export function readLinuxRuntimeManifest(repoRoot) {
  const manifestPath = path.join(repoRoot, '.crewos-linux-runtime.json');
  let stat;
  try { stat = lstatSync(manifestPath); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077))
    throw new Error('LINUX_RUNTIME_MANIFEST_NOT_PRIVATE');
  const manifest = parseRuntimeManifest(readFileSync(manifestPath, 'utf8'), repoRoot);
  if (!statSync(manifest.limactl).isFile()) throw new Error('LINUX_RUNTIME_CLI_INVALID');
  accessSync(manifest.limactl, constants.X_OK);
  return manifest;
}
export function delegateLinuxService(repoRoot, service, command) {
  const manifest = readLinuxRuntimeManifest(repoRoot);
  if (!manifest) return false;
  execFileSync(manifest.limactl, ['shell', manifest.instance, '--', ...linuxServiceArgs(service, command)],
    { stdio: 'inherit', timeout: 60_000 });
  return true;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  if (!delegateLinuxService(repoRoot, process.argv[2], process.argv[3])) throw new Error('LINUX_RUNTIME_NOT_CONFIGURED');
}
