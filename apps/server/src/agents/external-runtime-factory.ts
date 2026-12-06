import type { RoleExecutor } from '../engine/workflow.js';
import type { CrewDb } from '../store/db.js';
import { CodexAppServerExecutor } from './codex-app-server-executor.js';
import { verifyCodexBinary } from './codex-jsonrpc-client.js';
import { DurableRuntimeExecutor } from './durable-runtime-executor.js';
import { PiAgentExecutor } from './pi-agent-executor.js';
import { PiGatewayClient, piGatewayConfigFromEnv } from './pi-gateway-client.js';
import type { NodeSandbox } from '../sandbox/docker-node.js';
import { externalRuntimeSelection } from './external-runtime-environment.js';

/** No supplier call or native agent session is opened while constructing inventory. */
export async function createExternalRuntimeAdapters(db: CrewDb, options: {
  env?: NodeJS.ProcessEnv;
  sandbox?: NodeSandbox;
  /** Test seam for binary preflight without invoking the local binary. */
  verifyCodex?: () => Promise<string>;
}): Promise<{
  executors: Readonly<Record<string, RoleExecutor>>; availableRuntimeIds: ReadonlySet<string>; piGatewayReady: boolean;
}> {
  const env = options.env ?? process.env;
  const enabled = externalRuntimeSelection(env);
  const executors: Record<string, RoleExecutor> = {};
  if (!enabled.size) return { executors, availableRuntimeIds: new Set(), piGatewayReady: false };
  let piGatewayReady = false;
  if (enabled.has('pi') || enabled.has('codex')) {
    const gateway = piGatewayConfigFromEnv(env);
    await new PiGatewayClient(gateway).preflight();
    piGatewayReady = true;
    if (enabled.has('pi')) {
      executors.pi = new DurableRuntimeExecutor(db, 'pi', new PiAgentExecutor(db,
        { providerId: 'opencode-go', modelId: 'gpt-6-luna', gateway, sandbox: options.sandbox }));
    }
    if (enabled.has('codex')) {
      const codexCommand = await (options.verifyCodex ?? verifyCodexBinary)();
      executors.codex = new DurableRuntimeExecutor(db, 'codex', new CodexAppServerExecutor(db,
        { gateway, modelId: 'gpt-6-luna', sandbox: options.sandbox, command: codexCommand }));
    }
  }
  return { executors, availableRuntimeIds: new Set(Object.keys(executors)), piGatewayReady };
}
