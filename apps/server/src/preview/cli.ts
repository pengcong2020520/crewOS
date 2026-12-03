import path from 'node:path';
import { CrewDb } from '../store/db.js';
import { loadProjectPack, PreviewAutoLauncher } from './auto-launch.js';
import { DockerCliCommand, DockerPreviewManager } from './docker-manager.js';
import { createPreviewGateway } from './gateway.js';
import { PreviewStopWorker } from './stop-requests.js';
import { resolveConsolePort } from '../web/console-server.js';

async function main(): Promise<void> {
  const command = process.argv[2];
  if (!['serve', 'launch', 'release', 'sweep'].includes(command ?? '')) throw new Error('PREVIEW_COMMAND_INVALID');
  const dockerHost = process.env.CREWOS_PREVIEW_DOCKER_HOST;
  const dockerBin = process.env.CREWOS_PREVIEW_DOCKER_BIN;
  if (!dockerHost || !dockerBin) throw new Error('PREVIEW_DOCKER_CONFIGURATION_REQUIRED');
  const consolePort = command === 'serve' ? resolveConsolePort('1', process.env.CREWOS_CONSOLE_PORT) : undefined;
  const repoRoot = process.cwd();
  const db = new CrewDb(path.resolve(process.env.CREWOS_DB_PATH ?? 'data/crewos.sqlite'));
  const manager = new DockerPreviewManager(db, repoRoot, new DockerCliCommand(dockerBin, dockerHost));
  let serving = false;
  try {
    if (command === 'launch') {
      const projectId = process.argv[3];
      if (!projectId) throw new Error('PREVIEW_PROJECT_ID_REQUIRED');
      const project = db.getProject(projectId);
      if (!project) throw new Error('PREVIEW_PROJECT_PACK_INVALID');
      const result = await manager.launch(projectId, await loadProjectPack(repoRoot, project, db));
      console.log(JSON.stringify({ url: result.url, expiresAt: result.lease.expires_at }));
    } else if (command === 'release') {
      const leaseId = process.argv[3];
      if (!leaseId) throw new Error('PREVIEW_LEASE_ID_REQUIRED');
      await manager.verifyEnvironment();
      await manager.release(leaseId);
      console.log(JSON.stringify({ leaseId, released: true }));
    } else if (command === 'sweep') {
      console.log(JSON.stringify({ reaped: await manager.sweep() }));
    } else {
      await manager.sweep();
      const server = createPreviewGateway(manager.leases, { consolePort });
      const autoLauncher = new PreviewAutoLauncher(db, manager);
      const stopWorker = new PreviewStopWorker(db, manager);
      // Sweep and automatic launches share Docker resources, so they run one at a time.
      let work: Promise<unknown> = Promise.resolve();
      const enqueue = (label: string, task: () => Promise<unknown>) => {
        work = work.then(task).catch((error) => console.error(`CrewOS preview ${label}:`, error instanceof Error ? error.message : 'unknown'));
      };
      const sweepTimer = setInterval(() => enqueue('sweep', () => manager.sweep()), 60_000);
      const launchTimer = setInterval(() => enqueue('auto-launch', () => autoLauncher.tick()), 10_000);
      const stopTimer = setInterval(() => enqueue('stop', () => stopWorker.tick()), 5000);
      sweepTimer.unref();
      launchTimer.unref();
      stopTimer.unref();
      const close = () => {
        clearInterval(sweepTimer);
        clearInterval(launchTimer);
        clearInterval(stopTimer);
        server.close(() => { void work.finally(() => db.close()); });
      };
      process.once('SIGINT', close);
      process.once('SIGTERM', close);
      const bind = process.env.CREWOS_PREVIEW_BIND ?? '127.0.0.1';
      if (!['127.0.0.1', '0.0.0.0'].includes(bind)) throw new Error('PREVIEW_BIND_INVALID');
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(4871, bind, resolve);
      });
      serving = true;
      console.log(`CrewOS isolated preview gateway listening on ${bind}:4871`);
      return;
    }
  } finally {
    if (!serving) db.close();
  }
}

main().catch((error) => { console.error(error instanceof Error ? error.message : 'PREVIEW_ERROR'); process.exitCode = 1; });
