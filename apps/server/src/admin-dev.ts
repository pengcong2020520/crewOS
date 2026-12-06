import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { CrewDb } from './store/db.js';
import { CrewForge } from './ops/crew-forge.js';
import { createForgeReleaseAdapters } from './ops/forge-release-adapters.js';
import { connectAdminChannel } from './gateway/admin-channel.js';
import { HotfixApproval } from './ops/hotfix-approval.js';
import { ConsoleSessions } from './web/console-sessions.js';
import { ForgeEvalJobs } from './ops/forge-eval-jobs.js';
import { resolveForgeStudioPort, startForgeStudioServer, type ForgeStudioHandle } from './web/forge-studio-server.js';
import type { HostEnvironment } from '../../../packages/cli/src/doctor.js';
import { fatalStartup } from './ops/fatal-startup.js';
import { createExternalRuntimeAdapters } from './agents/external-runtime-factory.js';
import { serviceRuntimeCapabilities } from './agents/runtime-admission.js';
import { piGatewayConfigFromEnv } from './agents/pi-gateway-client.js';

let startupDb: CrewDb | undefined;

async function main(): Promise<void> {
  const studioPort = resolveForgeStudioPort(process.env.CREWOS_ADMIN_STUDIO_ENABLED,
    process.env.CREWOS_ADMIN_STUDIO_PORT);
  const appId = process.env.FEISHU_ADMIN_APP_ID;
  const appSecret = process.env.FEISHU_ADMIN_APP_SECRET;
  const notifyChatId = process.env.FEISHU_ADMIN_NOTIFY_CHAT_ID;
  const unionIds = new Set((process.env.FEISHU_ADMIN_UNION_IDS ?? '').split(',').map((value) => value.trim()).filter(Boolean));
  const opsChatIds = new Set((process.env.FEISHU_ADMIN_OPS_CHAT_IDS ?? '').split(',').map((value) => value.trim()).filter(Boolean));
  if (!appId || !appSecret || !notifyChatId || !unionIds.size || !opsChatIds.has(notifyChatId)) {
    throw new Error('ADMIN_CHANNEL_CONFIG_INVALID');
  }
  if (appId === process.env.FEISHU_APP_ID) throw new Error('ADMIN_APP_MUST_BE_INDEPENDENT');
  const repoRoot = process.cwd();
  const hostFile = process.env.CREWOS_HOST_ENVIRONMENT_FILE?.trim();
  let host: HostEnvironment | undefined;
  if (hostFile) {
    const candidate = JSON.parse(await readFile(path.resolve(repoRoot, hostFile), 'utf8')) as HostEnvironment;
    if (!candidate || typeof candidate !== 'object' || typeof candidate.crewosVersion !== 'string' || !candidate.modelCapabilities ||
      typeof candidate.modelCapabilities !== 'object' || Array.isArray(candidate.modelCapabilities) ||
      Object.values(candidate.modelCapabilities).some((value) => !Array.isArray(value) || value.some((item) => typeof item !== 'string')) ||
      !Array.isArray(candidate.mcpTools) || candidate.mcpTools.some((item) => typeof item !== 'string') ||
      !Array.isArray(candidate.sandboxProfiles) || candidate.sandboxProfiles.some((item) => typeof item !== 'string') ||
      (candidate.runtimeCapabilities !== undefined && (!Array.isArray(candidate.runtimeCapabilities) ||
        candidate.runtimeCapabilities.some((id) => typeof id !== 'string' ||
          id !== 'acp:codex' && id !== 'pi')))) {
      throw new Error('CREWOS_HOST_ENVIRONMENT_INVALID');
    }
    host = candidate;
  }
  const db = new CrewDb(path.resolve(process.env.CREWOS_DB_PATH ?? 'data/crewos.sqlite'));
  startupDb = db;
  // Inventory probes do not open a native agent or make a supplier request.
  const runtimeEnv = { ...process.env, CREWOS_EXTERNAL_RUNTIMES: process.env.CREWOS_EXTERNAL_RUNTIMES ?? 'pi' };
  const external = await createExternalRuntimeAdapters(db, {repoRoot,env:runtimeEnv});
  if (!external.piGatewayReady) throw new Error('PI_GATEWAY_CONFIG_MISSING');
  const configured = new Set(external.availableRuntimeIds);
  const legacyModel = [process.env.MODEL_BASE_URL, process.env.MODEL_API_KEY, process.env.MODEL_NAME];
  if (legacyModel.some(Boolean) && !legacyModel.every(Boolean)) throw new Error('MODEL_LEGACY_CONFIG_INCOMPLETE');
  if (legacyModel.every(Boolean)) configured.add('messages-tool-use');
  console.log(`CrewOS admin admitted runtimes: ${[...serviceRuntimeCapabilities(host,configured)].sort().join(',')}`);
  const forge = new CrewForge(db, repoRoot, createForgeReleaseAdapters(repoRoot, host, configured), unionIds,
    undefined, false, host, configured);
  const hotfix = new HotfixApproval(db, repoRoot, unionIds);
  const studioSessions = new ConsoleSessions(opsChatIds);
  const jobs = new ForgeEvalJobs(db, forge, repoRoot, host, process.env, undefined,
    configured, piGatewayConfigFromEnv(runtimeEnv));
  const interrupted = jobs.recoverInterrupted();
  if (interrupted) console.error(`CrewOS admin evaluation recovery interrupted ${interrupted} paid job(s); no automatic retry.`);
  const mutations = await forge.recoverMutationIntents();
  if (mutations.failed) console.error(`CrewOS admin draft recovery pending: ${mutations.failed} mutation(s).`);
  const recovery = await forge.recoverPublishing();
  if (recovery.failed) console.error(`CrewOS admin release recovery pending: ${recovery.failed} session(s).`);
  const channel = await connectAdminChannel({ appId, appSecret,
    domain: process.env.FEISHU_DOMAIN === 'lark' ? 'lark' : 'feishu', db, forge,
    policy: { unionIds, opsChatIds }, notifyChatId, hotfix, studioSessions });
  console.log('CrewOS admin channel connected.');
  let studio: ForgeStudioHandle | undefined;
  if (studioPort !== undefined) {
    const businessChatIds = new Set((process.env.FEISHU_TEST_CHAT_IDS?.trim() || process.env.FEISHU_TEST_CHAT_ID || '')
      .split(',').map((value) => value.trim()).filter(Boolean));
    try {
      studio = await startForgeStudioServer({ db, forge, jobs, sessions: studioSessions, repoRoot,
        adminUnionIds: unionIds, opsChatIds, businessChatIds, hostEnvironment: host,
        configuredAdapters:configured, port: studioPort });
      console.log(`CrewOS admin studio listening at ${studio.address}`);
    } catch (error) { console.error('CrewOS admin studio unavailable:', error instanceof Error ? error.message : String(error)); }
  }
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    channel.stopAccepting();
    try { await channel.closeTransport(); await studio?.close(); await jobs.shutdown(); }
    finally { db.raw.exec('PRAGMA wal_checkpoint(PASSIVE);'); db.close(); }
  };
  process.once('SIGINT', () => { void close().catch((error) => { console.error(error); process.exitCode = 1; }); });
  process.once('SIGTERM', () => { void close().catch((error) => { console.error(error); process.exitCode = 1; }); });
  startupDb = undefined;
}

main().catch((error) => fatalStartup(error, () => startupDb?.close()));
