import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { CrewDb } from './store/db.js';
import { Lanes } from './engine/lanes.js';
import { WorkflowRunner } from './engine/workflow.js';
import { ModelToolExecutor } from './agents/model-tool-executor.js';
import { RuntimeExecutorRouter } from './agents/runtime-executor-router.js';
import { OpenClawGatewayTransport } from './agents/openclaw-gateway-transport.js';
import { OpenClawGatewayExecutor } from './agents/openclaw-gateway-executor.js';
import { PiAgentExecutor } from './agents/pi-agent-executor.js';
import { DockerNodeSandbox } from './sandbox/docker-node.js';
import { FeishuDocSink } from './gateway/feishu-doc-sink.js';
import { connectBusinessChannel, type BusinessChannelConnection } from './gateway/lark-channel.js';
import { PackRuntimeRegistry } from './engine/pack-runtime-registry.js';
import type { HostEnvironment } from '../../../packages/cli/src/doctor.js';
import { GracefulLifecycle } from './ops/graceful-lifecycle.js';
import { IncidentHealer } from './ops/incident-healer.js';
import { DailyMaintenanceScheduler, ServiceWorkGate } from './ops/service-work-gate.js';
import { RoleDiscussion } from './agents/role-discussion.js';
import { consoleEnabled, startConsoleServer, type ConsoleHandle } from './web/console-server.js';
import { resolveRuntimeTestPolicy } from './ops/runtime-test-policy.js';
import { IntakeParser } from './gateway/intake/intake-parser.js';

async function main(): Promise<void> {
  const appId = process.env.FEISHU_APP_ID;
  const appSecret = process.env.FEISHU_APP_SECRET;
  const chatIds = [...new Set((process.env.FEISHU_TEST_CHAT_IDS?.trim() || process.env.FEISHU_TEST_CHAT_ID || '').split(',').map((id) => id.trim()).filter(Boolean))];
  const domain = process.env.FEISHU_DOMAIN === 'lark' ? 'lark' : 'feishu';
  if (!appId || !appSecret || !chatIds.length) throw new Error('FEISHU_APP_ID, FEISHU_APP_SECRET and FEISHU_TEST_CHAT_ID(S) are required');
  const baseUrl = process.env.MODEL_BASE_URL;
  const apiKey = process.env.MODEL_API_KEY;
  const model = process.env.MODEL_NAME;
  if (!baseUrl || !apiKey || !model) throw new Error('MODEL_BASE_URL, MODEL_API_KEY and MODEL_NAME are required for the real workflow');
  const repoRoot = process.cwd();
  const hostFile = process.env.CREWOS_HOST_ENVIRONMENT_FILE?.trim();
  let host: HostEnvironment | undefined;
  if (hostFile) {
    const candidate = JSON.parse(await readFile(path.resolve(repoRoot, hostFile), 'utf8')) as HostEnvironment;
    if (!candidate || typeof candidate !== 'object' || typeof candidate.crewosVersion !== 'string' || !candidate.modelCapabilities ||
      typeof candidate.modelCapabilities !== 'object' || Array.isArray(candidate.modelCapabilities) ||
      Object.values(candidate.modelCapabilities).some((value) => !Array.isArray(value) || value.some((item) => typeof item !== 'string')) ||
      !Array.isArray(candidate.mcpTools) || candidate.mcpTools.some((item) => typeof item !== 'string') ||
      !Array.isArray(candidate.sandboxProfiles) || candidate.sandboxProfiles.some((item) => typeof item !== 'string')) {
      throw new Error('CREWOS_HOST_ENVIRONMENT_INVALID');
    }
    host = candidate;
  }
  const defaultPackId = process.env.CREWOS_DEFAULT_PACK_ID ?? path.basename(process.env.CREWOS_PACK_DIR ?? 'crews/mvp-fullstack-crew');
  const gatewayUrl = process.env.CREWOS_OPENCLAW_GATEWAY_URL;
  const plannedRuntimes = new Set(['messages-tool-use']);
  if (process.env.CREWOS_ACP_CODEX_ENABLED === '1') plannedRuntimes.add('acp:codex');
  if (gatewayUrl) plannedRuntimes.add('openclaw');
  if (process.env.CREWOS_PI_ENABLED === '1') plannedRuntimes.add('pi');
  const plannedTestPolicy = await resolveRuntimeTestPolicy(process.env, repoRoot, chatIds, plannedRuntimes);
  const db = new CrewDb(path.resolve(process.env.CREWOS_DB_PATH ?? 'data/crewos.sqlite'));
  const lanes = new Lanes();
  const sandbox = new DockerNodeSandbox(process.env.CREWOS_SANDBOX_IMAGE);
  const roleModels = process.env.MODEL_BUILDER_NAME ? { 'fullstack-builder': process.env.MODEL_BUILDER_NAME } : undefined;
  const messages = new ModelToolExecutor(db, { baseUrl, apiKey, model, roleModels, sandbox });
  const acpEnabled = process.env.CREWOS_ACP_CODEX_ENABLED === '1';
  if (acpEnabled) throw new Error('ACP_ONLINE_SANDBOX_UNVERIFIED');
  let gateway: OpenClawGatewayTransport | undefined;
  let openclaw: OpenClawGatewayExecutor | undefined;
  if (gatewayUrl) {
    const token = process.env.CREWOS_OPENCLAW_GATEWAY_TOKEN;
    const identityFile = process.env.CREWOS_OPENCLAW_IDENTITY_FILE;
    const deviceTokenFile = process.env.CREWOS_OPENCLAW_DEVICE_TOKEN_FILE;
    const agentMapText = process.env.CREWOS_OPENCLAW_AGENT_MAP_JSON;
    if (!token || !identityFile || !deviceTokenFile || !agentMapText) throw new Error('GATEWAY_CONFIG_MISSING');
    const agentMap = JSON.parse(agentMapText) as Record<string, string>;
    if (!agentMap || Array.isArray(agentMap) || typeof agentMap !== 'object'
      || Object.values(agentMap).some((value) => typeof value !== 'string')) throw new Error('GATEWAY_AGENT_MAP_INVALID');
    gateway = new OpenClawGatewayTransport({ url: gatewayUrl, bootstrapToken: token,
      identityFile: path.resolve(identityFile), deviceTokenFile: path.resolve(deviceTokenFile) });
    openclaw = new OpenClawGatewayExecutor(db, gateway, agentMap);
  }
  const pi = process.env.CREWOS_PI_ENABLED === '1' ? new PiAgentExecutor(db, {
    providerId: process.env.CREWOS_PI_PROVIDER ?? 'opencode-go',
    modelId: process.env.CREWOS_PI_MODEL ?? model,
    apiKey: process.env.CREWOS_PI_API_KEY ?? apiKey,
    sandbox,
  }) : undefined;
  const executor = new RuntimeExecutorRouter({ messages, openclaw, pi });
  const runtimeTestPolicy = plannedTestPolicy
    ? { ...plannedTestPolicy, availableRuntimes: executor.availableRuntimeIds() } : undefined;
  const roleDiscussion = new RoleDiscussion(db, { baseUrl, apiKey, model, repoRoot });
  const intake = new IntakeParser(db, { snapshotRoot: path.join(repoRoot, 'data', 'intake') });
  const docSink = new FeishuDocSink(db, appId, appSecret, domain);
  const runtimes = new PackRuntimeRegistry(db, repoRoot,
    (pack) => new WorkflowRunner(db, repoRoot, pack, executor, lanes, sandbox, docSink),
    host, runtimeTestPolicy);
  if (!/^[a-z][a-z0-9-]*$/.test(defaultPackId)) throw new Error('CREWOS_DEFAULT_PACK_ID_INVALID');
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
  for (const chatId of chatIds.slice(1)) await runtimes.forChat(chatId);
  await initial.runner.recoverPendingPublications();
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
    releaseLeases: async () => { await Promise.all([channel.closeTransport(), gateway?.close(), consoleHandle?.close()]); },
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
    gateCardsEnabled: true, roleDiscussion, intake,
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
  if (consoleEnabled(process.env.CREWOS_CONSOLE_ENABLED)) {
    try {
      consoleHandle = await startConsoleServer({ db, repoRoot, lanes, allowedChatIds: new Set(chatIds) });
      console.log(`CrewOS console listening at ${consoleHandle.address}`);
    } catch (error) {
      console.error('CrewOS console unavailable:', error instanceof Error ? error.message : String(error));
    }
  }
  maintenance.start();
  console.log(`CrewOS ${domain} workflow connected for ${chatIds.length} allowlisted group(s); default packs come from channels.`);
  lifecycle.registerSignals(({ drained, pending }) => {
    console.log(`CrewOS shutdown: drained=${drained}, pending=${pending}`);
    if (!drained) process.exitCode = 1;
  });
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
