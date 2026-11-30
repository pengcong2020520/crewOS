import path from 'node:path';
import { CrewDb } from './store/db.js';
import { CrewForge } from './ops/crew-forge.js';
import { createForgeReleaseAdapters } from './ops/forge-release-adapters.js';
import { connectAdminChannel } from './gateway/admin-channel.js';
import { HotfixApproval } from './ops/hotfix-approval.js';

async function main(): Promise<void> {
  const appId = process.env.FEISHU_ADMIN_APP_ID;
  const appSecret = process.env.FEISHU_ADMIN_APP_SECRET;
  const notifyChatId = process.env.FEISHU_ADMIN_NOTIFY_CHAT_ID;
  const unionIds = new Set((process.env.FEISHU_ADMIN_UNION_IDS ?? '').split(',').map((value) => value.trim()).filter(Boolean));
  const opsChatIds = new Set((process.env.FEISHU_ADMIN_OPS_CHAT_IDS ?? '').split(',').map((value) => value.trim()).filter(Boolean));
  if (!appId || !appSecret || !notifyChatId || !unionIds.size || !opsChatIds.has(notifyChatId)) {
    throw new Error('ADMIN_CHANNEL_CONFIG_INVALID');
  }
  if (appId === process.env.FEISHU_APP_ID) throw new Error('ADMIN_APP_MUST_BE_INDEPENDENT');
  const db = new CrewDb(path.resolve(process.env.CREWOS_DB_PATH ?? 'data/crewos.sqlite'));
  const forge = new CrewForge(db, process.cwd(), createForgeReleaseAdapters(process.cwd()), unionIds);
  const hotfix = new HotfixApproval(db, process.cwd(), unionIds);
  const mutations = await forge.recoverMutationIntents();
  if (mutations.failed) console.error(`CrewOS admin draft recovery pending: ${mutations.failed} mutation(s).`);
  const recovery = await forge.recoverPublishing();
  if (recovery.failed) console.error(`CrewOS admin release recovery pending: ${recovery.failed} session(s).`);
  const channel = await connectAdminChannel({ appId, appSecret,
    domain: process.env.FEISHU_DOMAIN === 'lark' ? 'lark' : 'feishu', db, forge,
    policy: { unionIds, opsChatIds }, notifyChatId, hotfix });
  console.log('CrewOS admin channel connected.');
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    channel.stopAccepting();
    try { await channel.closeTransport(); }
    finally { db.raw.exec('PRAGMA wal_checkpoint(PASSIVE);'); db.close(); }
  };
  process.once('SIGINT', () => { void close().catch((error) => { console.error(error); process.exitCode = 1; }); });
  process.once('SIGTERM', () => { void close().catch((error) => { console.error(error); process.exitCode = 1; }); });
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
