import type { RoleExecutor } from '../engine/workflow.js';

/** Selection is declarative. Missing adapters never fall back to a different runtime. */
export class RuntimeExecutorRouter implements RoleExecutor {
  constructor(readonly runtimes: Readonly<Record<string, RoleExecutor>>) {}
  availableRuntimeIds(): ReadonlySet<string> { return new Set(Object.keys(this.runtimes)); }
  execute(input: Parameters<RoleExecutor['execute']>[0]): ReturnType<RoleExecutor['execute']> {
    const runtime = input.pack.manifest.roles.find(role => role.id === input.node.role)?.runtime;
    const executor = runtime === undefined ? undefined : this.runtimes[runtime];
    if (!executor) throw new Error(`RUNTIME_UNAVAILABLE: ${runtime ?? 'unknown'}`);
    return executor.execute(input);
  }
}
