import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { CrewPack } from '../../../../packages/protocol/src/crew.js';
import type { CrewDb } from '../store/db.js';
import { DEFAULT_NODE_IMAGE } from '../sandbox/docker-node.js';
import { hashSourceArtifacts } from '../../../../packages/protocol/src/source-hash.js';
import { PreviewLeaseStore, type PreviewLease } from './lease-store.js';

const exec = promisify(execFile);
const gatewayContainer = 'crewos-preview-gateway';
const imagePattern = /^node@sha256:[a-f0-9]{64}$/;
const volumeName = (lease: PreviewLease) => `crewos-preview-data-${lease.lease_id}`;
const loaderName = (lease: PreviewLease) => `crewos-preview-loader-${lease.lease_id}`;
const networkName = (lease: PreviewLease) => `crewos-preview-net-${lease.lease_id}`;

export interface PreviewDockerCommand { run(args: string[], signal?: AbortSignal): Promise<string> }

export class DockerCliCommand implements PreviewDockerCommand {
  constructor(readonly binary: string, readonly host: string) {
    if (!path.isAbsolute(binary) || !((host.startsWith('unix:///') && !host.endsWith('/var/run/docker.sock')) ||
      host === 'tcp://socket-proxy:2375')) throw new Error('PREVIEW_DOCKER_ENDPOINT_INVALID');
  }
  async run(args: string[], signal?: AbortSignal): Promise<string> {
    const { stdout } = await exec(this.binary, ['--host', this.host, ...args],
      { signal, timeout: 20_000, maxBuffer: 2_000_000 });
    return stdout.trim();
  }
}

function artifactPath(pack: CrewPack, id: string): string {
  const declared = pack.manifest.artifacts.find((item) => item.id === id);
  if (!declared) throw new Error(`PREVIEW_ARTIFACT_UNDECLARED: ${id}`);
  return declared.path;
}

async function publishedFile(root: string, relative: string, maxBytes: number): Promise<Buffer> {
  if (path.isAbsolute(relative) || relative.includes('\\') || relative.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('PREVIEW_ARTIFACT_PATH_INVALID');
  }
  const full = path.join(root, relative);
  const realRoot = await realpath(root);
  const realFile = await realpath(full);
  if (!realFile.startsWith(`${realRoot}${path.sep}`)) throw new Error('PREVIEW_ARTIFACT_PATH_INVALID');
  const info = await lstat(full);
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > maxBytes) throw new Error('PREVIEW_ARTIFACT_INVALID');
  const bytes = await readFile(full);
  if (bytes.length !== info.size) throw new Error('PREVIEW_ARTIFACT_CHANGED');
  return bytes;
}

export interface PreviewLaunchResult { lease: PreviewLease; url: string }

export class DockerPreviewManager {
  readonly leases: PreviewLeaseStore;
  constructor(readonly db: CrewDb, readonly repoRoot: string, readonly docker: PreviewDockerCommand,
    readonly image = DEFAULT_NODE_IMAGE,
    readonly healthProbe?: (containerName: string, signal?: AbortSignal) => Promise<void>) {
    if (!imagePattern.test(image)) throw new Error('PREVIEW_IMAGE_NOT_PINNED');
    this.leases = new PreviewLeaseStore(db);
  }

  async verifyEnvironment(): Promise<void> {
    const security = JSON.parse(await this.docker.run(['info', '--format', '{{json .SecurityOptions}}'])) as unknown;
    if (!Array.isArray(security) || !security.includes('name=rootless')) throw new Error('PREVIEW_ROOTLESS_DAEMON_REQUIRED');
    const daemonLabels = JSON.parse(await this.docker.run(['info', '--format', '{{json .Labels}}'])) as unknown;
    if (!Array.isArray(daemonLabels) || !daemonLabels.includes('crewos.preview.dedicated=true')) {
      throw new Error('PREVIEW_DEDICATED_DAEMON_REQUIRED');
    }
    const labels = JSON.parse(await this.docker.run(['container', 'inspect', '--format', '{{json .Config.Labels}}', gatewayContainer])) as Record<string, unknown>;
    if (labels?.['crewos.kind'] !== 'preview_gateway') throw new Error('PREVIEW_GATEWAY_CONTAINER_REQUIRED');
  }

  async launch(projectId: string, pack: CrewPack, ttlMs = 30 * 60_000, signal?: AbortSignal): Promise<PreviewLaunchResult> {
    signal?.throwIfAborted();
    await this.verifyEnvironment();
    const approved = await this.leases.requireApprovedRelease(projectId, pack);
    if (this.leases.activeForProject(projectId).length) throw new Error('PREVIEW_LEASE_ALREADY_ACTIVE');
    if (!approved.sourceArtifacts.includes('app_server') || !approved.sourceArtifacts.includes('app_html')) {
      throw new Error('PREVIEW_APP_NOT_IN_APPROVED_SOURCES');
    }
    const root = path.join(this.repoRoot, 'workspace', projectId, 'artifacts');
    const sourceBytes = await Promise.all(approved.sourceArtifacts.map((id) => publishedFile(root,
      artifactPath(pack, id), id === 'app_server' ? 256 * 1024 : 1024 * 1024)));
    const sourceHash = hashSourceArtifacts(approved.sourceArtifacts.map((id, index) => ({ id, bytes: sourceBytes[index]! })));
    if (sourceHash !== approved.sourceHash) throw new Error('PREVIEW_APPROVED_SOURCE_CHANGED');
    const server = sourceBytes[approved.sourceArtifacts.indexOf('app_server')]!;
    const html = sourceBytes[approved.sourceArtifacts.indexOf('app_html')]!;
    const artifactHash = createHash('sha256').update('app_server\0').update(server).update('\0app_html\0').update(html).digest('hex');
    const lease = this.leases.begin(projectId, artifactHash, ttlMs);
    const stage = await mkdtemp(path.join(tmpdir(), 'crewos-preview-stage-'));
    let volumeCreated = false;
    let loaderCreated = false;
    let networkCreated = false;
    let previewCreated = false;
    try {
      await mkdir(path.join(stage, 'public'), { mode: 0o755 });
      await writeFile(path.join(stage, 'server.mjs'), server, { mode: 0o644 });
      await writeFile(path.join(stage, 'public', 'index.html'), html, { mode: 0o644 });
      signal?.throwIfAborted();
      await this.docker.run(['volume', 'create', '--label', 'crewos.managed=true',
        '--label', 'crewos.kind=preview_source', '--label', `crewos.project_id=${projectId}`,
        '--label', `crewos.lease_id=${lease.lease_id}`, volumeName(lease)], signal);
      volumeCreated = true;
      // Docker refuses archive upload to a read-only root, even when the target
      // is tmpfs. Load a dedicated named volume through a fixed, no-network
      // container; the actual preview mounts this volume read-only.
      await this.docker.run(['create', '--name', loaderName(lease),
        '--label', 'crewos.managed=true', '--label', 'crewos.kind=preview_loader',
        '--label', `crewos.project_id=${projectId}`, '--label', `crewos.lease_id=${lease.lease_id}`,
        '--network', 'none', '--user', '65534:65534', '--cap-drop', 'ALL',
        '--security-opt', 'no-new-privileges', '--pids-limit', '32', '--memory', '128m', '--cpus', '0.5',
        '--mount', `type=volume,source=${volumeName(lease)},target=/work`,
        this.image, 'sleep', '120'], signal);
      loaderCreated = true;
      await this.docker.run(['start', loaderName(lease)], signal);
      await this.docker.run(['cp', `${stage}/.`, `${loaderName(lease)}:/work/`], signal);
      const digests = JSON.parse(await this.docker.run(['exec', loaderName(lease), 'node', '-e',
        'const f=require("fs"),c=require("crypto");const h=p=>c.createHash("sha256").update(f.readFileSync(p)).digest("hex");console.log(JSON.stringify([h("/work/server.mjs"),h("/work/public/index.html")]))'], signal)) as unknown;
      if (!Array.isArray(digests) || digests[0] !== createHash('sha256').update(server).digest('hex') ||
        digests[1] !== createHash('sha256').update(html).digest('hex')) throw new Error('PREVIEW_ARCHIVE_HASH_MISMATCH');
      await this.removeLoaderVerified(lease);
      loaderCreated = false;
      await this.docker.run(['network', 'create', '--internal', '--label', 'crewos.managed=true',
        '--label', 'crewos.kind=preview_network', '--label', `crewos.project_id=${projectId}`,
        '--label', `crewos.lease_id=${lease.lease_id}`, networkName(lease)], signal);
      networkCreated = true;
      await this.docker.run(['network', 'connect', networkName(lease), gatewayContainer], signal);
      const args = ['create', '--name', lease.container_name,
        '--label', 'crewos.managed=true', '--label', 'crewos.kind=preview',
        '--label', `crewos.project_id=${projectId}`, '--label', `crewos.lease_id=${lease.lease_id}`,
        '--label', `crewos.lease_until=${Math.floor(Date.parse(lease.expires_at) / 1000)}`,
        '--network', networkName(lease),
        '--read-only', '--user', '65534:65534', '--cap-drop', 'ALL',
        '--security-opt', 'no-new-privileges', '--pids-limit', '64', '--memory', '256m', '--cpus', '1',
        '--mount', `type=volume,source=${volumeName(lease)},target=/work/app,readonly`,
        '--tmpfs', '/tmp:rw,nosuid,nodev,size=32m,uid=65534,gid=65534,mode=0700',
        // Pack runtime contract: listen on HOST/PORT and persist under CREWOS_DATA_DIR, the only writable path.
        '--env', 'PORT=8080', '--env', 'HOST=0.0.0.0', '--env', 'HOME=/tmp', '--env', 'CREWOS_DATA_DIR=/tmp/crewos-data',
        '--workdir', '/work/app',
        this.image, 'node', '/work/app/server.mjs'];
      await this.docker.run(args, signal);
      previewCreated = true;
      await this.docker.run(['start', lease.container_name], signal);
      if (this.healthProbe) await this.healthProbe(lease.container_name, signal);
      else await this.waitHealthy(lease.container_name, signal);
      const ready = this.leases.healthy(lease.lease_id);
      return { lease: ready, url: `http://${lease.lease_id}.localhost:4871/` };
    } catch (error) {
      this.leases.fail(lease.lease_id, error instanceof Error ? error.message.split(':', 1)[0]! : 'PREVIEW_LAUNCH_FAILED');
      let cleanupFailed = false;
      for (const cleanup of [
        previewCreated ? () => this.removeVerified(lease) : undefined,
        loaderCreated ? () => this.removeLoaderVerified(lease) : undefined,
        networkCreated ? () => this.removeNetworkVerified(lease) : undefined,
        volumeCreated ? () => this.removeVolumeVerified(lease) : undefined,
      ]) {
        if (cleanup) await cleanup().catch(() => { cleanupFailed = true; });
      }
      if (!cleanupFailed) this.leases.release(lease.lease_id, 'launch_failed');
      throw error;
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }

  private async waitHealthy(containerName: string, signal?: AbortSignal): Promise<void> {
    if (!/^crewos-preview-[0-9a-f-]{36}$/.test(containerName)) throw new Error('PREVIEW_CONTAINER_NAME_INVALID');
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      try {
        const response = await fetch(`http://${containerName}:8080/`, { signal: AbortSignal.timeout(1000), redirect: 'manual' });
        await response.body?.cancel();
        if (response.status === 200) return;
      } catch { /* container may still be booting */ }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error('PREVIEW_HEALTH_TIMEOUT');
  }

  // Container lookups must be typed: an untyped `docker inspect` of a missing container falls back to
  // the image API, which the socket proxy forbids, and the 403 would hide "No such container".
  private async removeVerified(lease: PreviewLease): Promise<void> {
    let labels: unknown;
    try { labels = JSON.parse(await this.docker.run(['container', 'inspect', '--format', '{{json .Config.Labels}}', lease.container_name])); }
    catch (error) {
      if (/No such (?:object|container)/i.test(String(error))) return;
      throw error;
    }
    if (!labels || typeof labels !== 'object' ||
      (labels as Record<string, unknown>)['crewos.managed'] !== 'true' ||
      (labels as Record<string, unknown>)['crewos.kind'] !== 'preview' ||
      (labels as Record<string, unknown>)['crewos.lease_id'] !== lease.lease_id ||
      (labels as Record<string, unknown>)['crewos.project_id'] !== lease.project_id) {
      throw new Error('PREVIEW_CONTAINER_LABEL_MISMATCH');
    }
    await this.docker.run(['rm', '-f', lease.container_name]);
  }

  private async removeLoaderVerified(lease: PreviewLease): Promise<void> {
    let labels: unknown;
    try { labels = JSON.parse(await this.docker.run(['container', 'inspect', '--format', '{{json .Config.Labels}}', loaderName(lease)])); }
    catch (error) {
      if (/No such (?:object|container)/i.test(String(error))) return;
      throw error;
    }
    if (!labels || typeof labels !== 'object' ||
      (labels as Record<string, unknown>)['crewos.managed'] !== 'true' ||
      (labels as Record<string, unknown>)['crewos.kind'] !== 'preview_loader' ||
      (labels as Record<string, unknown>)['crewos.lease_id'] !== lease.lease_id ||
      (labels as Record<string, unknown>)['crewos.project_id'] !== lease.project_id) {
      throw new Error('PREVIEW_LOADER_LABEL_MISMATCH');
    }
    await this.docker.run(['rm', '-f', loaderName(lease)]);
  }

  private async removeVolumeVerified(lease: PreviewLease): Promise<void> {
    let labels: unknown;
    try { labels = JSON.parse(await this.docker.run(['volume', 'inspect', '--format', '{{json .Labels}}', volumeName(lease)])); }
    catch (error) {
      if (/No such volume/i.test(String(error))) return;
      throw error;
    }
    if (!labels || typeof labels !== 'object' ||
      (labels as Record<string, unknown>)['crewos.managed'] !== 'true' ||
      (labels as Record<string, unknown>)['crewos.kind'] !== 'preview_source' ||
      (labels as Record<string, unknown>)['crewos.lease_id'] !== lease.lease_id ||
      (labels as Record<string, unknown>)['crewos.project_id'] !== lease.project_id) {
      throw new Error('PREVIEW_VOLUME_LABEL_MISMATCH');
    }
    await this.docker.run(['volume', 'rm', volumeName(lease)]);
  }

  private async inspectNetworkVerified(lease: PreviewLease): Promise<{ gatewayAttached: boolean } | undefined> {
    let details: { Internal?: boolean; Labels?: Record<string, string>; Containers?: Record<string, { Name?: string }> };
    try { details = JSON.parse(await this.docker.run(['network', 'inspect', '--format', '{{json .}}', networkName(lease)])); }
    catch (error) {
      if (/No such network/i.test(String(error))) return undefined;
      throw error;
    }
    const labels = details?.Labels;
    if (details?.Internal !== true || labels?.['crewos.managed'] !== 'true' ||
      labels['crewos.kind'] !== 'preview_network' || labels['crewos.lease_id'] !== lease.lease_id ||
      labels['crewos.project_id'] !== lease.project_id) throw new Error('PREVIEW_NETWORK_LABEL_MISMATCH');
    return { gatewayAttached: Object.values(details.Containers ?? {}).some((container) => container.Name === gatewayContainer) };
  }

  private async removeNetworkVerified(lease: PreviewLease): Promise<void> {
    const network = await this.inspectNetworkVerified(lease);
    if (!network) return;
    if (network.gatewayAttached) {
      await this.docker.run(['network', 'disconnect', '-f', networkName(lease), gatewayContainer]);
    }
    await this.docker.run(['network', 'rm', networkName(lease)]);
  }

  // A recreated gateway container (Compose down/up, image update) starts without the lease networks.
  private async attachGatewayVerified(lease: PreviewLease): Promise<boolean> {
    const network = await this.inspectNetworkVerified(lease);
    if (!network) throw new Error('PREVIEW_NETWORK_MISSING');
    if (network.gatewayAttached) return false;
    await this.docker.run(['network', 'connect', networkName(lease), gatewayContainer]);
    return true;
  }

  async release(leaseId: string, reason = 'requested'): Promise<void> {
    const lease = this.leases.get(leaseId);
    if (!lease || lease.state === 'released') return;
    await this.removeVerified(lease);
    await this.removeLoaderVerified(lease);
    await this.removeVolumeVerified(lease);
    await this.removeNetworkVerified(lease);
    this.leases.release(leaseId, reason);
  }

  async sweep(): Promise<number> {
    await this.verifyEnvironment();
    const list = async (args: string[]) => (await this.docker.run(args)).split('\n').filter(Boolean);
    const leases = this.leases.reapable();
    for (const lease of leases) await this.release(lease.lease_id, 'expired_or_stopped');
    // Preview containers have no restart policy: after a daemon restart they exist but have exited.
    const present = new Set(await list(['ps', '-a', '--filter', 'label=crewos.managed=true', '--format', '{{.Names}}']));
    const running = new Set(await list(['ps', '--filter', 'label=crewos.managed=true', '--format', '{{.Names}}']));
    let missingCount = 0;
    for (const lease of this.leases.activeAll()) {
      if (lease.state !== 'healthy') continue;
      if (!running.has(lease.container_name)) {
        await this.release(lease.lease_id, present.has(lease.container_name) ? 'container_not_running' : 'missing_container');
        missingCount++;
      } else if (await this.attachGatewayVerified(lease)) {
        this.db.emitEvent(lease.project_id, 'preview_gateway_reattached', { leaseId: lease.lease_id });
      }
    }
    // List again so resources released above are not counted a second time as orphans.
    const containers = await list(['ps', '-a', '--filter', 'label=crewos.managed=true', '--format', '{{.Names}}']);
    const volumes = await list(['volume', 'ls', '--filter', 'label=crewos.managed=true', '--format', '{{.Name}}']);
    const networks = await list(['network', 'ls', '--filter', 'label=crewos.managed=true', '--format', '{{.Name}}']);
    const ids = new Set<string>();
    for (const name of [...containers, ...volumes, ...networks]) {
      const match = /^crewos-preview-(?:(?:loader|data|net)-)?([0-9a-f-]{36})$/.exec(name);
      if (match) ids.add(match[1]!);
    }
    let orphanCount = 0;
    for (const id of ids) {
      const row = this.leases.get(id);
      if (row && row.state !== 'released') continue;
      let projectId = row?.project_id;
      if (!projectId) {
        const candidate = containers.find((name) => name === `crewos-preview-${id}` || name === `crewos-preview-loader-${id}`);
        if (candidate) {
          const labels = JSON.parse(await this.docker.run(['container', 'inspect', '--format', '{{json .Config.Labels}}', candidate])) as Record<string, unknown>;
          projectId = String(labels?.['crewos.project_id'] ?? '');
        } else if (volumes.includes(`crewos-preview-data-${id}`)) {
          const labels = JSON.parse(await this.docker.run(['volume', 'inspect', '--format', '{{json .Labels}}', `crewos-preview-data-${id}`])) as Record<string, unknown>;
          projectId = String(labels?.['crewos.project_id'] ?? '');
        } else {
          const details = JSON.parse(await this.docker.run(['network', 'inspect', '--format', '{{json .}}', `crewos-preview-net-${id}`])) as { Labels?: Record<string, string> };
          projectId = details.Labels?.['crewos.project_id'];
        }
      }
      if (!projectId) throw new Error('PREVIEW_ORPHAN_LABEL_MISSING');
      const orphan = { lease_id: id, project_id: projectId } as PreviewLease;
      await this.removeVerified(orphan);
      await this.removeLoaderVerified(orphan);
      await this.removeVolumeVerified(orphan);
      await this.removeNetworkVerified(orphan);
      orphanCount++;
    }
    return leases.length + missingCount + orphanCount;
  }
}
