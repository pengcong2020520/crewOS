import path from 'node:path';
import { CrewDb } from './store/db.js';
import { Lanes } from './engine/lanes.js';
import { connectBusinessChannel } from './gateway/lark-channel.js';
import { loadCrewPack } from '../../../packages/protocol/src/crew.js';
import { hashPack } from '../../../packages/protocol/src/hash.js';

async function main(): Promise<void> {
  const appId = process.env.FEISHU_APP_ID;
  const appSecret = process.env.FEISHU_APP_SECRET;
  const testChatId = process.env.FEISHU_TEST_CHAT_ID;
  const domain = process.env.FEISHU_DOMAIN === 'lark' ? 'lark' : 'feishu';
  if (!appId || !appSecret || !testChatId) throw new Error('FEISHU_APP_ID, FEISHU_APP_SECRET and FEISHU_TEST_CHAT_ID are required');
  const pack = await loadCrewPack(path.resolve('crews/fullstack-product-crew'));
  const db = new CrewDb(path.resolve(process.env.CREWOS_DB_PATH ?? 'data/crewos.sqlite'));
  const channel = await connectBusinessChannel({
    appId, appSecret, domain, db, lanes: new Lanes(),
    ingress: { allowedGroupChats: new Set([testChatId]), pack, packHash: await hashPack(pack.dir) },
    model: process.env.MODEL_BASE_URL && process.env.MODEL_API_KEY && process.env.MODEL_NAME
      ? { baseUrl: process.env.MODEL_BASE_URL, apiKey: process.env.MODEL_API_KEY, model: process.env.MODEL_NAME }
      : undefined,
  });
  console.log(`CrewOS ${domain} test channel connected with ${pack.manifest.roles.length} roles; only the allowlisted group is accepted.`);
  const shutdown = async () => { await channel.disconnect(); db.close(); };
  process.once('SIGINT', () => { void shutdown().catch((error) => { console.error(error); process.exitCode = 1; }); });
  process.once('SIGTERM', () => { void shutdown().catch((error) => { console.error(error); process.exitCode = 1; }); });
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
