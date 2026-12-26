import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import { hashSourceArtifacts } from '../../../../packages/protocol/src/source-hash.js';
import type { BlackBoxProbeInput, BlackBoxProbeRunner } from '../engine/workflow.js';
import { DEFAULT_NODE_IMAGE } from '../sandbox/docker-node.js';
import { runAuditHttpChecks, type ContainerProbeDockerCommand } from './container-acceptance.js';
import { validateAcceptanceSpec, type AcceptanceSpec, type AcceptanceRequest } from './delivery-acceptance.js';

const exec = promisify(execFile);
const limits = ['--read-only', '--pull=never', '--cap-drop=ALL', '--security-opt=no-new-privileges',
  '--user=65534:65534', '--memory=256m', '--pids-limit=64', '--cpus=1', '--log-driver=none'];
const ready = [
  "const net = require('node:net');",
  "const limit = Date.now() + 5000;",
  "function check() { const s = net.connect(8080, '127.0.0.1');",
  "s.on('connect', () => { s.destroy(); process.exit(0); });",
  "s.on('error', () => { if (Date.now() > limit) process.exit(1); else setTimeout(check, 80); }); } check();",
].join('\n');

function checksValue({ expect }: AcceptanceRequest) {
  const j = expect.json;
  return Boolean(expect.textIncludes?.trim() || j?.equals !== undefined || j?.includes?.trim() || j?.length !== undefined);
}

/** The public evaluation CLI also supports simple health checks. A release needs stronger evidence. */
export function validateAuditSpec(spec: AcceptanceSpec, persistent: boolean): void {
  validateAcceptanceSpec(spec);
  const reject = () => { throw new Error('ACCEPTANCE_SPEC_INVALID'); };
  if (spec.phases.length > 6 || Buffer.byteLength(JSON.stringify(spec)) > 96 * 1024) reject();
  let count = 0;
  let written = false, restarted = false, read = false, restored = false, denied = false;
  for (const phase of spec.phases) {
    if (phase.restart !== undefined && typeof phase.restart !== 'boolean') reject();
    if (phase.restart && written) restarted = true;
    for (const req of phase.requests) {
      if (++count > 64 || typeof req.path !== 'string' || /^\/\/|[\x00-\x20#]/.test(req.path)
        || (req.method === 'GET' && req.body !== undefined)
        || (req.requiresRestart !== undefined && typeof req.requiresRestart !== 'boolean')) reject();
      if (req.headers !== undefined && (!req.headers || typeof req.headers !== 'object' || Array.isArray(req.headers)
        || Object.entries(req.headers).some(([key, value]) => !/^[a-z0-9-]{1,80}$/i.test(key)
          || /^(?:host|connection|transfer-encoding|content-length|upgrade|expect)$/i.test(key)
          || typeof value !== 'string' || /[\x00-\x1f]/.test(value)))) reject();
      if (req.required === false) continue;
      const status = req.expect.status !== undefined ? [req.expect.status] : req.expect.statusIn ?? [];
      const success = status.length > 0 && status.every(code => code >= 200 && code < 300);
      if (status.length && status.every(code => code >= 400 && code < 500)) denied = true;
      if (success && req.method !== 'GET') written = true;
      if (success && req.method === 'GET' && checksValue(req)) {
        read = true;
        if (restarted && req.requiresRestart !== false && req.path !== '/') restored = true;
      }
    }
  }
  if (!read || (persistent && !(written && restored && denied))) throw new Error('ACCEPTANCE_COVERAGE_MISSING');
}

function cli(binary: string): ContainerProbeDockerCommand {
  return {
    async run(args, signal) {
      const { stdout } = await exec(binary, args, { signal, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
      return stdout.trim();
    },
  };
}

// Copy only published application bytes. The test suite, acceptance plan, workspace and runtime
// credentials are never mounted into the application or the network-only HTTP client.
async function stageApp(input: BlackBoxProbeInput, dir: string) {
  const ids = input.node.validatorConfig?.auditor_verified_real_files?.sourceArtifacts;
  if (!ids?.length || !input.sourceHash) throw new Error('ACCEPTANCE_SOURCE_UNBOUND');
  const items = await Promise.all(ids.map(async id => {
    const file = input.pack.manifest.artifacts.find(a => a.id === id)?.path;
    if (!file) throw new Error('ACCEPTANCE_SOURCE_UNBOUND');
    return { id, file, bytes: await readFile(await assertSafePath(input.artifactsDir, file)) };
  }));
  if (hashSourceArtifacts(items) !== input.sourceHash) throw new Error('ACCEPTANCE_SOURCE_CHANGED');
  for (const file of ['app/server.mjs', 'app/public/index.html']) {
    const item = items.find(i => i.file === file);
    if (!item) throw new Error('ACCEPTANCE_SOURCE_UNBOUND');
    const target = path.join(dir, file);
    await mkdir(path.dirname(target), { recursive: true });
    await chmod(path.dirname(target), 0o755);
    await writeFile(target, item.bytes, { flag: 'wx' });
    await chmod(target, 0o644);
  }
}

export class DockerAuditProbe implements BlackBoxProbeRunner {
  constructor(readonly image = DEFAULT_NODE_IMAGE, readonly docker = cli(process.env.CREWOS_DOCKER_BIN || 'docker')) {
    if (!/^node@sha256:[a-f0-9]{64}$/.test(image)) throw new Error('ACCEPTANCE_IMAGE_NOT_PINNED');
  }

  async run(input: BlackBoxProbeInput) {
    validateAuditSpec(input.spec, Boolean(input.pack.workflow.nodes.some(n => n.releaseEvidence?.auditNodeId === input.node.id)));
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(120_000)]);
    const run = (args: string[]) => this.docker.run(args, signal);
    const app = 'crewos-audit-' + randomUUID();
    const hold = app + '-data';
    const volume = app + '-tmpfs';
    const dir = await mkdtemp(path.join(path.dirname(input.artifactsDir), '.audit-'));
    let volumeCreated = false;
    const cleanup = async (args: string[]) => this.docker.run(args).catch(() => undefined);
    try {
      signal.throwIfAborted();
      await stageApp(input, dir);
      if (/[,\x00-\x1f]/.test(dir)) throw new Error('ACCEPTANCE_SOURCE_UNBOUND');
      const security = JSON.parse(await run(['info', '--format', '{{json .SecurityOptions}}'])) as unknown;
      if (!Array.isArray(security) || !security.includes('name=rootless')) throw new Error('ACCEPTANCE_ROOTLESS_REQUIRED');
      await run(['volume', 'create', '--driver', 'local', '--opt', 'type=tmpfs', '--opt', 'device=tmpfs',
        '--opt', 'o=size=32m,nodev,nosuid,noexec,uid=65534,gid=65534,mode=0700', volume]);
      volumeCreated = true;
      const mount = 'type=volume,source=' + volume + ',target=/data,volume-nocopy';
      const runArgs = ['run', '--detach', '--rm', '--network=none', ...limits];
      if (input.spec.phases.some(p => p.restart)) {
        // Docker unmounts a tmpfs volume when its last consumer stops. A read-only holder
        // keeps the same data alive through a real application container restart.
        await run([...runArgs, '--name', hold, '--mount', mount + ',readonly', this.image,
          'node', '-e', 'setTimeout(() => {}, 150000)']);
      }
      await run([...runArgs, '--name', app, '--mount', mount,
        '--mount', 'type=bind,source=' + path.join(dir, 'app') + ',target=/work/app,readonly',
        '--tmpfs=/tmp:rw,nosuid,nodev,size=16m', '--workdir=/work', '--env=HOST=127.0.0.1',
        '--env=PORT=8080', '--env=CREWOS_DATA_DIR=/data', this.image, 'node', '/work/app/server.mjs']);
      const wait = () => run(['exec', app, 'node', '-e', ready]);
      await wait();
      const result = await runAuditHttpChecks({ docker: this.docker, image: this.image,
        appName: app, spec: input.spec, signal, requestTimeoutMs: 3000, restartTarget: async () => {
          await run(['restart', '--time=1', app]);
          await wait();
        } });
      signal.throwIfAborted();
      return result;
    } finally {
      if (volumeCreated) {
        await cleanup(['rm', '-f', app]);
        if (input.spec.phases.some(p => p.restart)) await cleanup(['rm', '-f', hold]);
      }
      await rm(dir, { recursive: true, force: true });
      if (volumeCreated && await cleanup(['volume', 'rm', volume]) === undefined) {
        throw new Error('ACCEPTANCE_CLEANUP_FAILED');
      }
    }
  }
}
