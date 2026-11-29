import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CrewDb } from './store/db.js';
import { loadCrewPack } from '../../../packages/protocol/src/crew.js';
import { hashPack } from '../../../packages/protocol/src/hash.js';
import { WorkflowRunner } from './engine/workflow.js';
import { LocalHarnessExecutor } from './harness-executor.js';

async function main(): Promise<void> {
  const root = process.cwd();
  const pack = await loadCrewPack(path.join(root, 'crews/harness-crew'));
  const db = new CrewDb(path.resolve(root, process.env.CREWOS_DB_PATH ?? 'data/crewos.sqlite'));
  try {
    const runner = new WorkflowRunner(db, root, pack, new LocalHarnessExecutor());
    const command = process.argv[2];
    if (command === 'demo') {
      const project = db.createProject({
        title: '本地闭环演练', demand: '搭建一个可持久化、可审批的数字战队工作流',
        chatId: 'local-demo', rootId: randomUUID(), ownerId: 'demo-owner',
        packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: await hashPack(pack.dir),
        entryNodeId: pack.workflow.entry, budgetLimitUsd: pack.manifest.budget.defaultProjectLimitUsd,
        stepLimitUsd: pack.manifest.budget.defaultStepLimitUsd,
      });
      const waiting = await runner.resume(project.id);
      const approved = runner.submitGate(project.id, 'demo-owner', 'approve');
      const completed = await runner.resume(project.id);
      console.log(JSON.stringify({ projectId: project.id, states: [waiting.status, approved.status, completed.status], events: db.eventsAfter(0).filter((event) => event.project_id === project.id).map((event) => event.kind) }, null, 2));
    } else if (command === 'status' && process.argv[3]) {
      console.log(JSON.stringify(db.getProject(process.argv[3]), null, 2));
    } else {
      throw new Error('Usage: npm run demo | node dist/apps/server/src/cli.js status <project-id>');
    }
  } finally { db.close(); }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
