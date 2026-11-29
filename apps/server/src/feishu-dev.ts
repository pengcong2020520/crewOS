import path from 'node:path';
import { CrewDb } from './store/db.js';
import { Lanes } from './engine/lanes.js';
import { WorkflowRunner } from './engine/workflow.js';
import { ModelToolExecutor } from './agents/model-tool-executor.js';
import { DockerNodeSandbox } from './sandbox/docker-node.js';
import { FeishuDocSink } from './gateway/feishu-doc-sink.js';
import { connectBusinessChannel } from './gateway/lark-channel.js';
import { loadCrewPack } from '../../../packages/protocol/src/crew.js';
import { hashPack } from '../../../packages/protocol/src/hash.js';

async function main(): Promise<void> {
  const appId = process.env.FEISHU_APP_ID;
  const appSecret = process.env.FEISHU_APP_SECRET;
  const testChatId = process.env.FEISHU_TEST_CHAT_ID;
  const domain = process.env.FEISHU_DOMAIN === 'lark' ? 'lark' : 'feishu';
  if (!appId || !appSecret || !testChatId) throw new Error('FEISHU_APP_ID, FEISHU_APP_SECRET and FEISHU_TEST_CHAT_ID are required');
  const baseUrl = process.env.MODEL_BASE_URL;
  const apiKey = process.env.MODEL_API_KEY;
  const model = process.env.MODEL_NAME;
  if (!baseUrl || !apiKey || !model) throw new Error('MODEL_BASE_URL, MODEL_API_KEY and MODEL_NAME are required for the real workflow');
  const repoRoot = process.cwd();
  const pack = await loadCrewPack(path.resolve(process.env.CREWOS_PACK_DIR ?? 'crews/mvp-fullstack-crew'));
  const db = new CrewDb(path.resolve(process.env.CREWOS_DB_PATH ?? 'data/crewos.sqlite'));
  const lanes = new Lanes();
  const roleModels = process.env.MODEL_BUILDER_NAME ? { 'fullstack-builder': process.env.MODEL_BUILDER_NAME } : undefined;
  const runner = new WorkflowRunner(db, repoRoot, pack, new ModelToolExecutor(db, { baseUrl, apiKey, model, roleModels }), lanes,
    new DockerNodeSandbox(process.env.CREWOS_SANDBOX_IMAGE), new FeishuDocSink(db, appId, appSecret, domain));
  await runner.recoverPendingPublications();
  const packHash = await hashPack(pack.dir);
  const channel = await connectBusinessChannel({
    appId, appSecret, domain, db, lanes, runner,
    ingress: { allowedGroupChats: new Set([testChatId]), pack, packHash, runner },
  });
  console.log(`CrewOS ${domain} test workflow connected with pack ${pack.manifest.id}; only the allowlisted group is accepted.`);
  const shutdown = async () => { await channel.disconnect(); db.close(); };
  process.once('SIGINT', () => { void shutdown().catch((error) => { console.error(error); process.exitCode = 1; }); });
  process.once('SIGTERM', () => { void shutdown().catch((error) => { console.error(error); process.exitCode = 1; }); });
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
