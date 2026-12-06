import path from 'node:path';
import { loadModelManifest, resolveThreeTupleModelConfig, type ModelManifest } from '../../../../packages/protocol/src/model-manifest.js';
import type { RoleExecutor } from '../engine/workflow.js';
import type { CrewDb } from '../store/db.js';
import { CodexAppServerExecutor } from './codex-app-server-executor.js';
import { verifyCodexBinary } from './codex-jsonrpc-client.js';
import { DurableRuntimeExecutor } from './durable-runtime-executor.js';
import { PiAgentExecutor } from './pi-agent-executor.js';
import { PiGatewayClient, piGatewayConfigFromEnv } from './pi-gateway-client.js';
import type { NodeSandbox } from '../sandbox/docker-node.js';
import { externalRuntimeSelection } from './external-runtime-environment.js';

export async function loadOptionalModelManifest(repoRoot = process.cwd()): Promise<ModelManifest | undefined> {
  try {
    return await loadModelManifest(path.join(repoRoot, 'config', 'models.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** No supplier call or native agent session is opened while constructing inventory. */
export async function createExternalRuntimeAdapters(db: CrewDb, options: {
  env?: NodeJS.ProcessEnv;
  repoRoot?: string;
  manifest?: ModelManifest;
  sandbox?: NodeSandbox;
  /** Test seam for binary preflight without invoking the local binary. */
  verifyCodex?: () => Promise<string>;
}): Promise<{
  executors: Readonly<Record<string, RoleExecutor>>;
  availableRuntimeIds: ReadonlySet<string>;
  piGatewayReady: boolean;
  resolvedManifest?: ModelManifest;
}> {
  const env = options.env ?? process.env;
  const enabled = externalRuntimeSelection(env);
  const executors: Record<string, RoleExecutor> = {};
  if (!enabled.size) return { executors, availableRuntimeIds: new Set(), piGatewayReady: false };
  let piGatewayReady = false;
  let resolvedManifest: ModelManifest | undefined;
  if (enabled.has('pi') || enabled.has('codex')) {
    const fallbackManifest = options.manifest ?? await loadOptionalModelManifest(options.repoRoot);
    const resolved = resolveThreeTupleModelConfig(env, fallbackManifest);
    resolvedManifest = resolved.manifest;
    const gateway = piGatewayConfigFromEnv(env, resolved.manifest);
    await new PiGatewayClient(gateway).preflight();
    piGatewayReady = true;
    const piWireApi = resolved.wireApi === 'chat_completions' ? 'openai-completions' : 'openai-responses';
    if (enabled.has('pi')) {
      executors.pi = new DurableRuntimeExecutor(db, 'pi', new PiAgentExecutor(db, {
        providerId: resolved.providerId,
        modelId: resolved.modelId,
        manifest: resolved.manifest,
        wireApi: piWireApi,
        configuredRates: resolved.rates,
        gateway,
        sandbox: options.sandbox,
      }));
    }
    if (enabled.has('codex')) {
      const codexCommand = await (options.verifyCodex ?? verifyCodexBinary)();
      executors.codex = new DurableRuntimeExecutor(db, 'codex', new CodexAppServerExecutor(db, {
        gateway,
        providerId: resolved.providerId,
        modelId: resolved.modelId,
        manifest: resolved.manifest,
        sandbox: options.sandbox,
        command: codexCommand,
      }));
    }
  }
  return { executors, availableRuntimeIds: new Set(Object.keys(executors)), piGatewayReady, resolvedManifest };
}
