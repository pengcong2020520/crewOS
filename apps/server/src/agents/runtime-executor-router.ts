import type { RoleExecutor } from '../engine/workflow.js';

const gatewayBackedRuntimes = new Set(['pi', 'codex']);

/** Selection is declarative. Missing adapters never fall back to a different runtime. */
export class RuntimeExecutorRouter implements RoleExecutor {
  constructor(readonly runtimes: Readonly<Record<string, RoleExecutor>>,
    readonly piGatewayReady = false) {}
  get budgetRestartMode(): 'new-attempt-with-draft' | undefined {
    const entries = Object.entries(this.runtimes).filter(([id]) => gatewayBackedRuntimes.has(id));
    return entries.length > 0 && entries.every(([, exec]) => exec.budgetRestartMode === 'new-attempt-with-draft')
      ? 'new-attempt-with-draft' : undefined;
  }
  availableRuntimeIds(): ReadonlySet<string> {
    return new Set(Object.keys(this.runtimes).filter(id => !gatewayBackedRuntimes.has(id) || this.piGatewayReady));
  }
  execute(input: Parameters<RoleExecutor['execute']>[0]): ReturnType<RoleExecutor['execute']> {
    const runtime = input.pack.manifest.roles.find(role => role.id === input.node.role)?.runtime;
    const executor = runtime === undefined ? undefined : this.runtimes[runtime];
    if (!executor) throw new Error(`RUNTIME_UNAVAILABLE: ${runtime ?? 'unknown'}`);
    if (gatewayBackedRuntimes.has(runtime!) && !this.piGatewayReady) throw new Error('PI_GATEWAY_CONFIG_MISSING');
    return executor.execute(input);
  }
}
