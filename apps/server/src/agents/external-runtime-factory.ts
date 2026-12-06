import type { RoleExecutor } from '../engine/workflow.js';
import type { CrewDb } from '../store/db.js';
import { DurableRuntimeExecutor } from './durable-runtime-executor.js';
import { PiAgentExecutor } from './pi-agent-executor.js';
import { PiGatewayClient, piGatewayConfigFromEnv } from './pi-gateway-client.js';
import type { NodeSandbox } from '../sandbox/docker-node.js';
import { externalRuntimeSelection } from './external-runtime-environment.js';

/** No supplier call or native agent session is opened while constructing inventory. */
export async function createExternalRuntimeAdapters(db: CrewDb, options: {env?: NodeJS.ProcessEnv;
  sandbox?: NodeSandbox}): Promise<{
  executors: Readonly<Record<string, RoleExecutor>>; availableRuntimeIds: ReadonlySet<string>; piGatewayReady: boolean;
}> {
  const env = options.env ?? process.env;
  const enabled = externalRuntimeSelection(env);
  const executors: Record<string, RoleExecutor> = {};
  if (!enabled.size) return {executors,availableRuntimeIds:new Set(),piGatewayReady:false};
  let piGatewayReady = false;
  if (enabled.has('pi')) {
    const gateway = piGatewayConfigFromEnv(env);
    await new PiGatewayClient(gateway).preflight();
    executors.pi = new DurableRuntimeExecutor(db, 'pi', new PiAgentExecutor(db,
      { providerId: 'opencode-go', modelId: 'gpt-6-luna', gateway, sandbox: options.sandbox }));
    piGatewayReady = true;
  }
  return {executors,availableRuntimeIds:new Set(Object.keys(executors)),piGatewayReady};
}
