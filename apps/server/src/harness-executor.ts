import type { RoleExecutor, ExecutionResult } from './engine/workflow.js';

// Explicitly local, deterministic harness. Never use this as a production agent adapter.
export class LocalHarnessExecutor implements RoleExecutor {
  async execute({ project, node }: Parameters<RoleExecutor['execute']>[0]): Promise<ExecutionResult> {
    if (node.id !== 'clarify_scope') throw new Error(`HARNESS_NODE_UNSUPPORTED: ${node.id}`);
    return {
      costUsd: 0,
      artifacts: {
        scope_brief: `# 范围确认书\n\n## 核心目标\n${project.demand_raw}\n\n## 输入清单\n- 原始需求：话题 ${project.feishu_root_id}\n\n## 默认假设\n- 此为本地 harness 演练，不连接模型与飞书。\n\n## 明确不做\n- 不执行任何线上系统写入。\n- 不代替真实角色分析。\n\n## 验收标准\n- 项目能够挂起、批准并持久化完成。\n`,
      },
    };
  }
}
