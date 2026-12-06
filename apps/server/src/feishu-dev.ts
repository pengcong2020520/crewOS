import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { CrewDb } from './store/db.js';
import { Lanes } from './engine/lanes.js';
import { WorkflowRunner } from './engine/workflow.js';
import type { RoleExecutor } from './engine/workflow.js';
import { ModelToolExecutor } from './agents/model-tool-executor.js';
import { createExternalRuntimeAdapters } from './agents/external-runtime-factory.js';
import { RuntimeExecutorRouter } from './agents/runtime-executor-router.js';
import { serviceRuntimeCapabilities } from './agents/runtime-admission.js';
import { DockerNodeSandbox, preflightNodeWorkspace } from './sandbox/docker-node.js';
import { FeishuDocSink } from './gateway/feishu-doc-sink.js';
import { connectBusinessChannel, type BusinessChannelConnection } from './gateway/lark-channel.js';
import { PackRuntimeRegistry } from './engine/pack-runtime-registry.js';
import type { HostEnvironment } from '../../../packages/cli/src/doctor.js';
import { GracefulLifecycle } from './ops/graceful-lifecycle.js';
import { IncidentHealer } from './ops/incident-healer.js';
import { DailyMaintenanceScheduler, ServiceWorkGate } from './ops/service-work-gate.js';
import { RoleDiscussion } from './agents/role-discussion.js';
import { resolveConsolePort, startConsoleServer, type ConsoleHandle } from './web/console-server.js';
import { IntakeParser } from './gateway/intake/intake-parser.js';
import { ChannelDiscussion } from './agents/channel-discussion.js';
import { PiGatewayClient, piGatewayConfigFromEnv } from './agents/pi-gateway-client.js';
import { ChannelConfiguration } from './gateway/channel-configuration.js';
import { BusinessActions } from './gateway/business-actions.js';
import { BusinessExperience } from './gateway/business-experience.js';
import { ConsoleSessions } from './web/console-sessions.js';
import { fatalStartup } from './ops/fatal-startup.js';

let startupDb: CrewDb | undefined;

async function main(): Promise<void> {
  // Validate the opt-in listener before opening storage or connecting either transport.
  const consolePort = resolveConsolePort(process.env.CREWOS_CONSOLE_ENABLED, process.env.CREWOS_CONSOLE_PORT);
  const appId = process.env.FEISHU_APP_ID;
  const appSecret = process.env.FEISHU_APP_SECRET;
  const chatIds = [...new Set((process.env.FEISHU_TEST_CHAT_IDS?.trim() || process.env.FEISHU_TEST_CHAT_ID || '').split(',').map((id) => id.trim()).filter(Boolean))];
  const domain = process.env.FEISHU_DOMAIN === 'lark' ? 'lark' : 'feishu';
  if (!appId || !appSecret || !chatIds.length) throw new Error('FEISHU_APP_ID, FEISHU_APP_SECRET and FEISHU_TEST_CHAT_ID(S) are required');
  const baseUrl = process.env.MODEL_BASE_URL;
  const apiKey = process.env.MODEL_API_KEY;
  const model = process.env.MODEL_NAME;
  if ([baseUrl, apiKey, model].some(Boolean) && ![baseUrl, apiKey, model].every(Boolean)) {
    throw new Error('MODEL_LEGACY_CONFIG_INCOMPLETE');
  }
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
        candidate.runtimeCapabilities.some(id => id !== 'acp:codex' && id !== 'pi')))) {
      throw new Error('CREWOS_HOST_ENVIRONMENT_INVALID');
    }
    host = candidate;
  }
  const defaultPackId = process.env.CREWOS_DEFAULT_PACK_ID ?? path.basename(process.env.CREWOS_PACK_DIR ?? 'crews/mvp-fullstack-crew');
  const db = new CrewDb(path.resolve(process.env.CREWOS_DB_PATH ?? 'data/crewos.sqlite'));
  startupDb = db;
  if (!/^[a-z][a-z0-9-]*$/.test(defaultPackId)) throw new Error('CREWOS_DEFAULT_PACK_ID_INVALID');
  const lanes = new Lanes();
  const sandbox = new DockerNodeSandbox(process.env.CREWOS_SANDBOX_IMAGE);
  const roleModels = process.env.MODEL_BUILDER_NAME ? { 'fullstack-builder': process.env.MODEL_BUILDER_NAME } : undefined;
  const legacy: Record<string, RoleExecutor> = baseUrl && apiKey && model
    ? { 'messages-tool-use': new ModelToolExecutor(db, { baseUrl, apiKey, model, roleModels, sandbox }) } : {};
  const runtimeEnv = { ...process.env, CREWOS_EXTERNAL_RUNTIMES: process.env.CREWOS_EXTERNAL_RUNTIMES ?? 'pi' };
  const external = await createExternalRuntimeAdapters(db, {repoRoot,sandbox,env:runtimeEnv});
  const router = new RuntimeExecutorRouter({...legacy,...external.executors}, external.piGatewayReady);
  const availableRuntimes = serviceRuntimeCapabilities(host,router.availableRuntimeIds());
  if (!external.piGatewayReady) throw new Error('PI_GATEWAY_CONFIG_MISSING');
  const chatGateway = new PiGatewayClient(piGatewayConfigFromEnv(runtimeEnv));
  const roleDiscussion = new RoleDiscussion(db, { gateway: chatGateway, model: 'gpt-6-luna', repoRoot });
  const channelDiscussion = new ChannelDiscussion(db, { gateway: chatGateway, model: 'gpt-6-luna', lanes });
  const intake = new IntakeParser(db, { snapshotRoot: path.join(repoRoot, 'data', 'intake') });
  const docSink = new FeishuDocSink(db, appId, appSecret, domain);
  const runtimes = new PackRuntimeRegistry(db, repoRoot, (pack) => new WorkflowRunner(db, repoRoot, pack, router, lanes, sandbox, docSink),
    host, availableRuntimes);
  const unconfigured = chatIds.filter((chatId) => !db.raw.prepare('SELECT 1 FROM channels WHERE chat_id=?').get(chatId));
  if (unconfigured.length) {
    const seedPack = (await runtimes.forPackId(defaultPackId)).pack;
    for (const chatId of unconfigured) {
      runtimes.seedChannel(chatId, domain, chatId, defaultPackId,
        seedPack.manifest.budget.defaultProjectLimitUsd, seedPack.manifest.budget.defaultStepLimitUsd);
    }
  }
  for (const chatId of chatIds) {
    if (runtimes.getChannel(chatId).feishu_domain !== domain) throw new Error(`CHANNEL_DOMAIN_MISMATCH: ${chatId}`);
  }
  const initial = await runtimes.forChat(chatIds[0]!);
  const admitted = [initial];
  for (const chatId of chatIds.slice(1)) admitted.push(await runtimes.forChat(chatId));
  // Resolve existing channel choices first: a document-only crew must not need
  // Docker merely because the configured default is a fullstack crew.
  await preflightNodeWorkspace(repoRoot, admitted.map(runtime => runtime.pack), sandbox);
  await initial.runner.recoverPendingPublications();
  const sessions = consolePort !== undefined ? new ConsoleSessions(new Set(chatIds)) : undefined;
  const configuration = new ChannelConfiguration(db, runtimes, { allowedChatIds: new Set(chatIds),
    adminUnionIds: new Set((process.env.FEISHU_ADMIN_UNION_IDS ?? '').split(',').map(value => value.trim()).filter(Boolean)) });
  const actions = new BusinessActions(db, configuration, runtimes, lanes);
  const businessExperience = new BusinessExperience(db, actions, runtimes, sessions);
  const workGate = new ServiceWorkGate();
  const healer = new IncidentHealer(db, repoRoot, { upsert: async (notice) => {
    console.error('CrewOS local incident:', JSON.stringify(notice));
    return notice.cardId ?? `local:${notice.idempotencyKey}`;
  } });
  let channel!: BusinessChannelConnection;
  let consoleHandle: ConsoleHandle | undefined;
  let storageClosed = false;
  const closeStorage = () => {
    if (storageClosed) return;
    db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    db.close();
    storageClosed = true;
  };
  let maintenance!: DailyMaintenanceScheduler;
  const lifecycle = new GracefulLifecycle({
    stopAccepting: () => { maintenance.stop(); channel.stopAccepting(); },
    releaseLeases: async () => { await channel.closeTransport(); await consoleHandle?.close(); },
    flushStorage: (drained) => {
      if (drained) closeStorage();
      else {
        console.error(`CrewOS shutdown timed out with ${lifecycle.activeCount} task(s); waiting to close SQLite safely.`);
        void lifecycle.whenIdle().then(closeStorage).catch((error) => console.error('CrewOS delayed storage close failed:', error));
      }
    },
  });
  maintenance = new DailyMaintenanceScheduler(db, repoRoot, workGate, lifecycle);
  channel = await connectBusinessChannel({
    appId, appSecret, domain, db, lanes, runner: initial.runner, runtimes, lifecycle, workGate,
    gateCardsEnabled: true, roleDiscussion, channelDiscussion, businessExperience, intake,
    ingress: { allowedGroupChats: new Set(chatIds), pack: initial.pack, packHash: initial.packHash, runner: initial.runner },
    onIngressTrace: process.env.CREWOS_INGRESS_TRACE === '1'
      ? (event) => console.info('CrewOS ingress trace:', JSON.stringify(event)) : undefined,
    onWorkflowFailure: async (project, error) => {
      if (db.getProject(project.id)?.status === 'stopped') return;
      const detail = error instanceof Error ? error.stack ?? error.message : String(error);
      const message = error instanceof Error ? error.message : String(error);
      const code = message.match(/^([A-Z][A-Z0-9_]+)/)?.[1] ?? (error instanceof Error ? error.name : 'UNKNOWN');
      await healer.report({ severity: 'P1', module: 'workflow', packId: project.pack_id, projectId: project.id,
        nodeId: project.current_node_id, errorCode: code, errorDetail: detail });
    },
  });
  if (consolePort !== undefined) {
    try {
      consoleHandle = await startConsoleServer({ db, repoRoot, lanes, allowedChatIds: new Set(chatIds), sessions, port: consolePort,
        executeControl: (actor, command) => channel.executeControl(actor, command) });
      console.log(`CrewOS console listening at ${consoleHandle.address}`);
    } catch (error) {
      console.error('CrewOS console unavailable:', error instanceof Error ? error.message : String(error));
    }
  }
  maintenance.start();
  console.log(`CrewOS business admitted runtimes: ${[...availableRuntimes].sort().join(',')}`);
  console.log(`CrewOS ${domain} workflow connected for ${chatIds.length} allowlisted group(s); default packs come from channels.`);
  lifecycle.registerSignals(({ drained, pending }) => {
    console.log(`CrewOS shutdown: drained=${drained}, pending=${pending}`);
    if (!drained) process.exitCode = 1;
  });
  startupDb = undefined;
}

main().catch((error) => fatalStartup(error, () => startupDb?.close()));
