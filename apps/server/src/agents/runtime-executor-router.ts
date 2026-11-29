import type { RoleExecutor } from '../engine/workflow.js';

export class RuntimeExecutorRouter implements RoleExecutor {
  constructor(readonly runtimes: { messages: RoleExecutor; acpCodex?: RoleExecutor;
    openclaw?: RoleExecutor; pi?: RoleExecutor }) {}

  availableRuntimeIds(): ReadonlySet<string> {
    const ids = new Set(['messages-tool-use']);
    if (this.runtimes.acpCodex) ids.add('acp:codex');
    if (this.runtimes.openclaw) ids.add('openclaw');
    if (this.runtimes.pi) ids.add('pi');
    return ids;
  }

  supportsBudgetRestart(runtime: string): boolean {
    const executor = runtime === 'messages-tool-use' ? this.runtimes.messages
      : runtime === 'pi' ? this.runtimes.pi : undefined;
    return executor?.budgetRestartMode === 'new-attempt-with-draft';
  }

  execute(input: Parameters<RoleExecutor['execute']>[0]): ReturnType<RoleExecutor['execute']> {
    const runtime = input.pack.manifest.roles.find((role) => role.id === input.node.role)?.runtime;
    const executor = runtime === 'messages-tool-use' ? this.runtimes.messages
      : runtime === 'acp:codex' ? this.runtimes.acpCodex
      : runtime === 'openclaw' ? this.runtimes.openclaw
      : runtime === 'pi' ? this.runtimes.pi : undefined;
    if (!executor) throw new Error(`RUNTIME_UNAVAILABLE: ${runtime ?? 'unknown'}`);
    return executor.execute(input);
  }
}
