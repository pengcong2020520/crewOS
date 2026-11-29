import path from 'node:path';
import { access } from 'node:fs/promises';
import { CrewDb } from '../store/db.js';
import { loadCrewPack } from '../../../../packages/protocol/src/crew.js';
import { DockerCliCommand, DockerPreviewManager } from './docker-manager.js';
import { createPreviewGateway } from './gateway.js';

async function main(): Promise<void> {
  const command = process.argv[2];
  if (!['serve', 'launch', 'release', 'sweep'].includes(command ?? '')) throw new Error('PREVIEW_COMMAND_INVALID');
  const dockerHost = process.env.CREWOS_PREVIEW_DOCKER_HOST;
  const dockerBin = process.env.CREWOS_PREVIEW_DOCKER_BIN;
  if (!dockerHost || !dockerBin) throw new Error('PREVIEW_DOCKER_CONFIGURATION_REQUIRED');
  const repoRoot = process.cwd();
  const db = new CrewDb(path.resolve(process.env.CREWOS_DB_PATH ?? 'data/crewos.sqlite'));
  const manager = new DockerPreviewManager(db, repoRoot, new DockerCliCommand(dockerBin, dockerHost));
  let serving = false;
  try {
    if (command === 'launch') {
      const projectId = process.argv[3];
      if (!projectId) throw new Error('PREVIEW_PROJECT_ID_REQUIRED');
      const project = db.getProject(projectId);
      if (!project || !/^[a-z][a-z0-9-]*$/.test(project.pack_id) || !/^[a-f0-9]{64}$/.test(project.pack_hash)) {
        throw new Error('PREVIEW_PROJECT_PACK_INVALID');
      }
      const snapshot = path.join(repoRoot, 'data', 'pack-snapshots', project.pack_id, project.pack_hash);
      const packDir = await access(snapshot).then(() => snapshot, () => path.join(repoRoot, 'crews', project.pack_id));
      const pack = await loadCrewPack(packDir);
      const result = await manager.launch(projectId, pack);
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
      const server = createPreviewGateway(manager.leases);
      const timer = setInterval(() => {
        void manager.sweep().catch((error) => console.error('CrewOS preview sweep:', error instanceof Error ? error.message : 'unknown'));
      }, 60_000);
      timer.unref();
      const close = () => {
        clearInterval(timer);
        server.close(() => { db.close(); });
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
