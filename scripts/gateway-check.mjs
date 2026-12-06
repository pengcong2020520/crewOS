import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { selectModel } from '../dist/packages/protocol/src/model-manifest.js';
import { BIFROST_IMAGE, MODEL_GATEWAY_FILES } from '../dist/packages/protocol/src/model-gateway-config.js';
import { defaultGatewayConfigDir, expectedGatewayFiles, resolveGatewayManifest } from './gateway-config.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const composeFile = path.join(root, 'deploy/model-gateway.compose.yaml');
function required(condition, code) { if (!condition) throw new Error(code); }
function sha(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

export async function checkGatewayFiles(projectRoot = root, configDir = defaultGatewayConfigDir, env = process.env) {
  const expected = await expectedGatewayFiles(projectRoot, env);
  for (const name of MODEL_GATEWAY_FILES) {
    let actual;
    try { actual = await readFile(path.join(configDir, name), 'utf8'); }
    catch { throw new Error(`GATEWAY_CONFIG_MISSING_${name}`); }
    required(actual === expected[name], `GATEWAY_CONFIG_STALE_${name}`);
  }
  return expected;
}

const allowedLedgerEnvKeys = [
  'CREWOS_EGRESS_ADMIN_TOKEN',
  'CREWOS_EGRESS_DB_PATH',
  'CREWOS_EGRESS_INTERNAL_TOKEN',
  'MODEL_API_KEY',
  'MODEL_BASE_URL',
  'MODEL_CACHE_READ_COST_PER_MILLION',
  'MODEL_INPUT_COST_PER_MILLION',
  'MODEL_NAME',
  'MODEL_OUTPUT_COST_PER_MILLION',
  'OPENCODE_GO_API_KEY',
].join(',');

export async function checkGatewayCompose(file = composeFile) {
  const compose = YAML.parse(await readFile(file, 'utf8'));
  required(compose?.services?.gateway?.image === BIFROST_IMAGE, 'GATEWAY_IMAGE_DRIFT');
  required(Object.keys(compose.services).sort().join(',') === 'gateway,gateway-loopback,model-ledger-egress', 'GATEWAY_SERVICE_DRIFT');
  required(compose.services.gateway.ports === undefined
    && Array.isArray(compose.services['gateway-loopback'].ports)
    && compose.services['gateway-loopback'].ports.length === 1
    && String(compose.services['gateway-loopback'].ports[0]).startsWith('127.0.0.1:')
    && String(compose.services['gateway-loopback'].ports[0]).endsWith(':8080'),
  'GATEWAY_HOST_PORT_DRIFT');
  required(JSON.stringify(compose.services.gateway.networks) === JSON.stringify(['model-internal'])
    && JSON.stringify(compose.services['gateway-loopback'].networks) === JSON.stringify(['model-ingress', 'model-internal'])
    && JSON.stringify(compose.services['model-ledger-egress'].networks) === JSON.stringify(['model-internal', 'model-egress'])
    && compose.networks?.['model-internal']?.internal === true
    && compose.networks?.['model-ingress']?.internal !== true
    && compose.networks?.['model-egress']?.internal !== true, 'GATEWAY_NETWORK_DRIFT');
  const volumes = compose.services.gateway.volumes;
  required(Array.isArray(volumes) && volumes.length === 2
    && volumes.some(volume => volume.type === 'volume' && volume.target === '/app/data')
    && volumes.some(volume => volume.type === 'bind' && volume.target === '/gateway-config' && volume.read_only === true),
  'GATEWAY_PERSISTENCE_DRIFT');
  required(Object.keys(compose.services.gateway.environment).sort().join(',') === 'BIFROST_SETUP_TOKEN,CREWOS_EGRESS_INTERNAL_TOKEN'
    && Object.keys(compose.services['gateway-loopback'].environment ?? {}).length === 0
    && compose.services['gateway-loopback'].volumes === undefined
    && Object.keys(compose.services['model-ledger-egress'].environment).sort().join(',') === allowedLedgerEnvKeys,
  'GATEWAY_SECRET_SCOPE_DRIFT');
  required(compose.services['gateway-loopback'].read_only === true
    && compose.services['gateway-loopback'].build?.dockerfile === 'deploy/gateway-loopback.Dockerfile'
    && compose.services['gateway-loopback'].build?.context === '..', 'GATEWAY_LOOPBACK_DRIFT');
  required(compose.services['model-ledger-egress'].read_only === true
    && compose.services['model-ledger-egress'].volumes?.some(v => v.type === 'volume' && v.target === '/home/node/data')
    && compose.services['model-ledger-egress'].ports?.length === 1
    && String(compose.services['model-ledger-egress'].ports[0]).startsWith('127.0.0.1:'),
  'GATEWAY_LEDGER_DRIFT');
}

function docker(args) {
  try { return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 2_000_000 }); }
  catch { throw new Error('GATEWAY_DOCKER_CHECK_FAILED'); }
}

export async function checkLiveGateway(expected, project = 'crewos-model-gateway', runDocker = docker) {
  required(/^[a-z][a-z0-9-]{0,62}$/.test(project), 'GATEWAY_PROJECT_INVALID');
  const ids = runDocker(['ps', '--filter', `label=com.docker.compose.project=${project}`,
    '--filter', 'label=com.docker.compose.service=gateway', '--format', '{{.ID}}']).trim().split('\n').filter(Boolean);
  required(ids.length === 1, 'GATEWAY_CONTAINER_NOT_UNIQUE');
  const id = ids[0];
  required(runDocker(['inspect', '--format', '{{.Config.Image}}', id]).trim() === BIFROST_IMAGE, 'GATEWAY_RUNNING_IMAGE_DRIFT');
  required(runDocker(['inspect', '--format', '{{.State.Health.Status}}', id]).trim() === 'healthy', 'GATEWAY_UNHEALTHY');
  runDocker(['exec', id, 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1:8080/health']);
  const gatewayPorts = JSON.parse(runDocker(['inspect', '--format', '{{json .NetworkSettings.Ports}}', id]));
  required(Object.values(gatewayPorts).every(bindings => !bindings?.length), 'GATEWAY_RUNNING_HOST_PORT_DRIFT');
  const mounts = JSON.parse(runDocker(['inspect', '--format', '{{json .Mounts}}', id]));
  required(mounts.some(mount => mount.Destination === '/app/data' && mount.Type === 'volume')
    && mounts.some(mount => mount.Destination === '/gateway-config' && mount.Type === 'bind' && mount.RW === false),
  'GATEWAY_RUNNING_PERSISTENCE_DRIFT');
  const networks = Object.keys(JSON.parse(runDocker(['inspect', '--format', '{{json .NetworkSettings.Networks}}', id])));
  required(networks.length === 1 && networks.includes(`${project}_model-internal`), 'GATEWAY_RUNNING_NETWORK_DRIFT');
  required(runDocker(['network', 'inspect', '--format', '{{.Internal}}', `${project}_model-internal`]).trim() === 'true',
    'GATEWAY_INTERNAL_NETWORK_DRIFT');
  const gatewayEnv = JSON.parse(runDocker(['inspect', '--format', '{{json .Config.Env}}', id]));
  required(!gatewayEnv.some(value => /^(OPENCODE_GO_API_KEY|MODEL_API_KEY)=/.test(value)), 'GATEWAY_REAL_KEY_EXPOSED');
  const ingressIds = runDocker(['ps', '--filter', `label=com.docker.compose.project=${project}`,
    '--filter', 'label=com.docker.compose.service=gateway-loopback', '--format', '{{.ID}}']).trim().split('\n').filter(Boolean);
  required(ingressIds.length === 1, 'GATEWAY_LOOPBACK_NOT_UNIQUE');
  const ingressId = ingressIds[0];
  required(runDocker(['inspect', '--format', '{{.State.Health.Status}}', ingressId]).trim() === 'healthy',
    'GATEWAY_LOOPBACK_UNHEALTHY');
  const published = JSON.parse(runDocker(['inspect', '--format', '{{json .NetworkSettings.Ports}}', ingressId]));
  const boundPorts = Object.entries(published).filter(([, bindings]) => Array.isArray(bindings) && bindings.length > 0);
  required(boundPorts.length === 1 && published['8080/tcp']?.length === 1
    && published['8080/tcp'][0].HostIp === '127.0.0.1'
    && /^[0-9]+$/.test(published['8080/tcp'][0].HostPort), 'GATEWAY_RUNNING_HOST_PORT_DRIFT');
  const ingressNetworks = Object.keys(JSON.parse(runDocker(['inspect', '--format', '{{json .NetworkSettings.Networks}}', ingressId])));
  required(ingressNetworks.length === 2 && ingressNetworks.includes(`${project}_model-internal`)
    && ingressNetworks.includes(`${project}_model-ingress`), 'GATEWAY_LOOPBACK_NETWORK_DRIFT');
  const ingressEnv = JSON.parse(runDocker(['inspect', '--format', '{{json .Config.Env}}', ingressId]));
  required(!ingressEnv.some(value => /^(OPENCODE_GO_API_KEY|MODEL_API_KEY|BIFROST_SETUP_TOKEN|CREWOS_EGRESS_)/.test(value)),
    'GATEWAY_LOOPBACK_SECRET_EXPOSED');
  const ledgerIds = runDocker(['ps', '--filter', `label=com.docker.compose.project=${project}`,
    '--filter', 'label=com.docker.compose.service=model-ledger-egress', '--format', '{{.ID}}']).trim().split('\n').filter(Boolean);
  required(ledgerIds.length === 1, 'GATEWAY_LEDGER_NOT_UNIQUE');
  required(runDocker(['inspect', '--format', '{{.State.Health.Status}}', ledgerIds[0]]).trim() === 'healthy',
    'GATEWAY_LEDGER_UNHEALTHY');
  for (const name of MODEL_GATEWAY_FILES) {
    const deployed = runDocker(['exec', id, 'cat', `/app/data/${name}`]);
    required(sha(deployed) === sha(expected[name]),
      `GATEWAY_RUNNING_CONFIG_DRIFT_${name}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    let offline = false, configDir = defaultGatewayConfigDir, project = 'crewos-model-gateway';
    while (args.length) {
      const flag = args.shift();
      if (flag === '--offline') offline = true;
      else if (flag === '--config-dir' && args[0] && path.isAbsolute(args[0])) configDir = args.shift();
      else if (flag === '--project' && args[0]) project = args.shift();
      else throw new Error('GATEWAY_CHECK_ARGUMENTS_INVALID');
    }
    await checkGatewayCompose();
    const resolved = await resolveGatewayManifest(root);
    const expected = await checkGatewayFiles(root, configDir);
    if (!offline) await checkLiveGateway(expected, project);
    const primary = selectModel(resolved.manifest, { purpose: 'chat' }).id;
    console.log(`GATEWAY_CHECK_OK ${offline ? 'offline' : 'live'} ${primary}`);
  } catch (error) {
    console.error(error.message?.startsWith('GATEWAY_') || error.message?.startsWith('INVALID_')
      ? error.message : 'GATEWAY_CHECK_FAILED');
    process.exitCode = 1;
  }
}
