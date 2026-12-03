import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

const command = process.argv[2];
const allowed = new Set(['up', 'down', 'ps', 'logs', 'config', 'launch', 'release', 'sweep']);
if (!allowed.has(command)) throw new Error('PREVIEW_COMPOSE_COMMAND_INVALID');
// Docker resolves bind sources on the daemon host. A macOS Lima-forwarded
// socket is not the guest socket path mounted into socket-proxy.
if (process.platform !== 'linux') throw new Error('PREVIEW_COMPOSE_LINUX_HOST_REQUIRED');

const socket = process.env.CREWOS_PREVIEW_ROOTLESS_SOCKET;
let validSocket = false;
if (socket && path.isAbsolute(socket) && socket !== '/var/run/docker.sock') {
  try { validSocket = lstatSync(socket).isSocket() && realpathSync(socket) === socket; }
  catch { /* A missing or unreadable path is not a dedicated socket. */ }
}
if (!validSocket) {
  throw new Error('PREVIEW_DEDICATED_SOCKET_REQUIRED');
}
const runtimeRoot = process.env.CREWOS_RUNTIME_ROOT;
if (!runtimeRoot || !path.isAbsolute(runtimeRoot)) throw new Error('PREVIEW_RUNTIME_ROOT_REQUIRED');
const configuredConsolePort = process.env.CREWOS_CONSOLE_PORT;
if (configuredConsolePort !== undefined) {
  const port = Number(configuredConsolePort);
  if (!Number.isInteger(port) || String(port) !== configuredConsolePort || port < 1024 || port > 65535) {
    throw new Error('CREWOS_CONSOLE_PORT_INVALID');
  }
}
const dockerBin = process.env.CREWOS_PREVIEW_DOCKER_BIN ?? '/usr/local/bin/docker';
if (!path.isAbsolute(dockerBin)) throw new Error('PREVIEW_DOCKER_BIN_INVALID');
const dockerHost = `unix://${socket}`;
// The daemon must be rootless (checked below), so container 0:0 is the deploying user that owns
// data/. A non-zero container UID maps to an unrelated subordinate UID that cannot write SQLite.
const env = { ...process.env,
  DOCKER_HOST: dockerHost,
  CREWOS_PREVIEW_UID: '0',
  CREWOS_PREVIEW_GID: '0',
};

function docker(args) {
  const result = spawnSync(dockerBin, ['--host', dockerHost, ...args], { encoding: 'utf8', env, stdio: ['inherit', 'pipe', 'inherit'] });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`PREVIEW_DOCKER_FAILED: ${args[0]}`);
  return result.stdout.trim();
}

const security = JSON.parse(docker(['info', '--format', '{{json .SecurityOptions}}']));
if (!Array.isArray(security) || !security.includes('name=rootless')) throw new Error('PREVIEW_ROOTLESS_DAEMON_REQUIRED');
const daemonLabels = JSON.parse(docker(['info', '--format', '{{json .Labels}}']));
if (!Array.isArray(daemonLabels) || !daemonLabels.includes('crewos.preview.dedicated=true')) {
  throw new Error('PREVIEW_DEDICATED_DAEMON_REQUIRED');
}
const compose = ['compose', '-f', path.resolve('deploy/preview.compose.yaml')];
if (command === 'up') {
  docker(['pull', 'node@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54']);
  docker([...compose, 'up', '-d', '--build']);
} else if (command === 'launch' || command === 'release' || command === 'sweep') {
  const identifier = process.argv[3];
  if (command !== 'sweep' && !identifier) throw new Error('PREVIEW_IDENTIFIER_REQUIRED');
  const output = docker([...compose, 'exec', '-T', 'preview-gateway', 'node',
    '/opt/crewos/dist/apps/server/src/preview/cli.js', command, ...(identifier ? [identifier] : [])]);
  process.stdout.write(`${output}\n`);
} else {
  const output = docker([...compose, command, ...process.argv.slice(3)]);
  if (output) process.stdout.write(`${output}\n`);
}
