import type { CrewDb, ProjectRow } from '../store/db.js';
import type { Lanes } from '../engine/lanes.js';
import type { WorkflowRunner } from '../engine/workflow.js';

export interface SlashInput { text: string; chatId: string; rootId?: string; actorId: string; currentProject?: ProjectRow; roles?: string[];
  releaseGateIds?: ReadonlySet<string>;
  runner?: Pick<WorkflowRunner, 'submitGate' | 'retryFailed'> & Partial<Pick<WorkflowRunner, 'abort'>> }
export interface SlashResponse { handled: boolean; text?: string; resumeProjectId?: string }

const roleAliases: Record<string, string> = {
  协调官: 'coordinator', 产品经理: 'coordinator',
  架构师: 'spec-architect', 设计师: 'spec-architect',
  研发: 'fullstack-builder', 工程师: 'fullstack-builder',
  测试: 'qa-security-auditor', 审计: 'qa-security-auditor',
  文档: 'docs-growth-specialist',
};

// Synchronous database/control path. It does not call a model or queue a task.
export function handleSlash(db: CrewDb, lanes: Lanes, input: SlashInput): SlashResponse {
  const match = input.text.trim().match(/^\/(status|budget|stop|help|role|approve|reject|retry)(?:\s+(.+))?$/i);
  if (!match) return { handled: false };
  const cmd = match[1]!.toLowerCase();
  const current = input.rootId ? db.getProjectByThread(input.chatId, input.rootId) : input.currentProject;
  if (cmd === 'help') return { handled: true, text: '/status · /budget [项目ID] · /approve [项目ID] [Q1=A,Q2=B] · /reject [项目ID] · /retry [项目ID] · /stop [项目ID] · /new 需求' };
  if (cmd === 'status') {
    const projects = db.listActiveProjects(input.chatId);
    const laneState = lanes.snapshot();
    return { handled: true, text: `${projects.length} 个活动项目；控制 ${laneState.control.active}/${laneState.control.capacity}，标准 ${laneState.standard.active}/${laneState.standard.capacity}，重型 ${laneState.heavy_acp.active}/${laneState.heavy_acp.capacity}` };
  }
  if (cmd === 'budget') {
    const target = match[2] ? db.getProject(match[2]) : current;
    if (!target || target.feishu_chat_id !== input.chatId) {
      const projects = db.listActiveProjects(input.chatId).slice(0, 5);
      return { handled: true, text: projects.length
        ? `请用 /budget 项目ID 指定项目。最近活动项目：\n${projects.map((project) => `${project.id} ${project.title.slice(0, 24)}`).join('\n')}`
        : '当前群没有活动项目。' };
    }
    const usage = db.modelUsage(target.id);
    return { handled: true, text: `项目 ${target.id}: ${usage.replies} 次已记录角色执行/回复，输入 ${usage.inputTokens} token，输出 ${usage.outputTokens} token。已登记模型估算费用 $${target.spent_usd.toFixed(4)} / 项目上限 $${target.budget_limit_usd.toFixed(2)}；单步上限 $${target.step_limit_usd.toFixed(2)}。未提供价格的历史请求不在估算内；实际费用以服务商账单为准。` };
  }
  if (cmd === 'approve' || cmd === 'reject') {
    const arg = match[2]?.trim() ?? '';
    const parts = arg.split(/\s+/).filter(Boolean);
    const explicitId = parts[0] && /^[a-f0-9-]{36}$/i.test(parts[0]) ? parts.shift() : undefined;
    const target = explicitId ? db.getProject(explicitId) : current;
    if (!target || target.feishu_chat_id !== input.chatId) return { handled: true, text: '未找到待确认项目。' };
    if (!input.runner) return { handled: true, text: '正式工作流尚未连接，不能批准。' };
    try {
      const answers = Object.fromEntries(parts.length && cmd === 'approve'
        ? parts.join(' ').split(/[,，\s]+/).filter(Boolean).map((part) => {
          const choice = part.match(/^([A-Za-z0-9_-]+)=([A-Za-z0-9_-]+)$/);
          if (!choice) throw new Error('GATE_ANSWER_FORMAT');
          return [choice[1]!, choice[2]!];
        }) : []);
      const updated = input.runner.submitGate(target.id, input.actorId, cmd === 'approve' ? 'approve' : 'reject', answers);
      const releaseGate = input.releaseGateIds?.has(target.current_node_id) ?? false;
      return { handled: true, text: cmd === 'approve'
        ? releaseGate ? `项目 ${updated.id} 的交付已由负责人批准，正在归档。` : `项目 ${updated.id} 的范围已由负责人批准，开始下一步真实执行。`
        : releaseGate ? `项目 ${updated.id} 的交付文档已打回。当前版本不支持覆盖已同步云文档，自动重试会停在 FEISHU_DOC_UPDATE_UNSUPPORTED；原文档会保留。` : `项目 ${updated.id} 已打回；请在群里 @Bot 补充修改要求后重新执行范围节点。`,
        ...(cmd === 'approve' ? { resumeProjectId: updated.id } : {}) };
    } catch (error) {
      const code = error instanceof Error ? error.message : String(error);
      return { handled: true, text: code === 'GATE_FORBIDDEN' ? '只有项目负责人可以确认关口。' : code === 'GATE_NOT_WAITING' ? '项目当前不在待确认关口。' : code.startsWith('GATE_ANSWERS_REQUIRED:') ? `请明确选择每道澄清题，例如 /approve ${code.split(':')[1]}。` : code === 'GATE_ANSWER_FORMAT' ? '答案格式应为 /approve 问题ID=选项键。' : `关口操作失败：${code}` };
    }
  }
  if (cmd === 'retry') {
    const target = match[2] ? db.getProject(match[2]) : current;
    if (!target || target.feishu_chat_id !== input.chatId) return { handled: true, text: '未找到失败项目。' };
    if (!input.runner) return { handled: true, text: '正式工作流尚未连接，不能重试。' };
    try {
      const updated = input.runner.retryFailed(target.id, input.actorId);
      return { handled: true, text: `项目 ${updated.id} 将从失败节点 ${updated.current_node_id} 重试，已产生的费用仍保留。`, resumeProjectId: updated.id };
    } catch (error) {
      return { handled: true, text: `重试未执行：${error instanceof Error ? error.message : String(error)}` };
    }
  }
  if (cmd === 'role') {
    if (input.runner) return { handled: true, text: '正式工作流由节点决定角色，不能手动切换。' };
    if (!current) return { handled: true, text: '当前没有可切换的项目；先 @我发送需求。' };
    if (!match[2]) return { handled: true, text: `当前角色 ${db.selectedRole(current.id, 'coordinator')}；可选：${(input.roles ?? []).join('、')}` };
    const roleId = roleAliases[match[2]] ?? match[2];
    if (!input.roles?.includes(roleId)) return { handled: true, text: `未知角色；可选：${(input.roles ?? []).join('、')}` };
    if (current.owner_union_id !== input.actorId) return { handled: true, text: '只有项目负责人可切换角色。' };
    db.emitEvent(current.id, 'role_selected', { actorId: input.actorId, roleId });
    db.touchProject(current.id);
    return { handled: true, text: `项目 ${current.id} 已切换到 ${roleId}。下一条消息由该角色回复。` };
  }
  const target = match[2] ? db.getProject(match[2]) : current;
  if (!target || target.feishu_chat_id !== input.chatId) return { handled: true, text: '未找到可停止的项目。' };
  if (target.owner_union_id !== input.actorId) return { handled: true, text: '只有项目负责人可以停止该项目。' };
  if (target.status === 'done') return { handled: true, text: `项目 ${target.id} 已完成。` };
  if (target.status === 'stopped') return { handled: true, text: `项目 ${target.id} 已停止。` };
  db.transaction(() => {
    db.setProjectState(target.id, target.current_node_id, 'stopped');
    db.emitEvent(target.id, 'project_stopped', { actorId: input.actorId });
  });
  input.runner?.abort?.(target.id);
  return { handled: true, text: `项目 ${target.id} 已停止。` };
}
