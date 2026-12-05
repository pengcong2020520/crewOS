// Run only on the Linux owner of a rootless Docker daemon. Only the ledger receives the supplier key.
import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultGatewayConfigDir, writeGatewayConfig } from './gateway-config.mjs';
import { checkGatewayCompose, checkGatewayFiles, checkLiveGateway } from './gateway-check.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const command = process.argv[2];
const allowed = new Set(['up', 'down', 'ps', 'check']);
function required(condition, code) { if (!condition) throw new Error(code); }
function docker(args, env) {
  const result = spawnSync('docker', args, { cwd: root, env, encoding: 'utf8', maxBuffer: 2_000_000 });
  required(!result.error && result.status === 0, 'GATEWAY_DOCKER_COMMAND_FAILED');
  return result.stdout;
}

try {
  required(allowed.has(command), 'GATEWAY_COMPOSE_COMMAND_INVALID');
  required(process.platform === 'linux', 'GATEWAY_LINUX_HOST_REQUIRED');
  const dockerHost = process.env.DOCKER_HOST;
  required(dockerHost?.startsWith('unix://'), 'GATEWAY_ROOTLESS_SOCKET_REQUIRED');
  const socket = dockerHost.slice('unix://'.length);
  required(path.isAbsolute(socket) && socket !== '/var/run/docker.sock', 'GATEWAY_ROOTLESS_SOCKET_REQUIRED');
  try { required(lstatSync(socket).isSocket() && realpathSync(socket) === socket, 'GATEWAY_ROOTLESS_SOCKET_REQUIRED'); }
  catch { throw new Error('GATEWAY_ROOTLESS_SOCKET_REQUIRED'); }
  const configDir = path.resolve(process.env.CREWOS_GATEWAY_CONFIG_DIR ?? defaultGatewayConfigDir);
  required(path.isAbsolute(configDir), 'GATEWAY_CONFIG_DIR_INVALID');
  const env = { ...process.env, CREWOS_GATEWAY_CONFIG_DIR: configDir };
  const security = JSON.parse(docker(['--host', dockerHost, 'info', '--format', '{{json .SecurityOptions}}'], env));
  required(Array.isArray(security) && security.includes('name=rootless'), 'GATEWAY_ROOTLESS_DAEMON_REQUIRED');
  const compose = ['--host', dockerHost, 'compose', '--env-file', '/dev/null', '-f', path.join(root, 'deploy/model-gateway.compose.yaml')];
  if (command === 'up') {
    await writeGatewayConfig(root, configDir);
    docker([...compose, 'up', '-d', '--build', '--wait'], env);
    const expected = await checkGatewayFiles(root, configDir);
    await checkLiveGateway(expected);
  } else if (command === 'check') {
    await checkGatewayCompose();
    const expected = await checkGatewayFiles(root, configDir);
    await checkLiveGateway(expected);
  } else {
    docker([...compose, command], env);
  }
  console.log(`GATEWAY_${command.toUpperCase()}_OK`);
} catch (error) {
  console.error(error.message?.startsWith('GATEWAY_') || error.message?.startsWith('INVALID_')
    ? error.message : 'GATEWAY_COMPOSE_FAILED');
  process.exitCode = 1;
}
