import type { CrewDb, ProjectRow } from '../store/db.js';
import type { Lanes } from '../engine/lanes.js';

export interface SlashInput { text: string; chatId: string; rootId?: string; actorId: string; currentProject?: ProjectRow; roles?: string[] }
export interface SlashResponse { handled: boolean; text?: string }

const roleAliases: Record<string, string> = {
  协调官: 'coordinator', 产品经理: 'coordinator',
  架构师: 'spec-architect', 设计师: 'spec-architect',
  研发: 'fullstack-builder', 工程师: 'fullstack-builder',
  测试: 'qa-security-auditor', 审计: 'qa-security-auditor',
  文档: 'docs-growth-specialist',
};

// Synchronous database/control path. It does not call a model or queue a task.
export function handleSlash(db: CrewDb, lanes: Lanes, input: SlashInput): SlashResponse {
  const match = input.text.trim().match(/^\/(status|budget|stop|help|role)(?:\s+(\S+))?$/i);
  if (!match) return { handled: false };
  const cmd = match[1]!.toLowerCase();
  const current = input.rootId ? db.getProjectByThread(input.chatId, input.rootId) : input.currentProject;
  if (cmd === 'help') return { handled: true, text: '/status · /budget [项目ID] · /role [角色ID] · /stop [项目ID] · /new 需求' };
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
    return { handled: true, text: `项目 ${target.id}: ${usage.replies} 次角色回复，输入 ${usage.inputTokens} token，输出 ${usage.outputTokens} token。已登记模型估算费用 $${target.spent_usd.toFixed(4)} / 项目上限 $${target.budget_limit_usd.toFixed(2)}；单步上限 $${target.step_limit_usd.toFixed(2)}。未提供价格的历史请求不在估算内；实际费用以服务商账单为准。` };
  }
  if (cmd === 'role') {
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
  db.transaction(() => {
    db.setProjectState(target.id, target.current_node_id, 'stopped');
    db.emitEvent(target.id, 'project_stopped', { actorId: input.actorId });
  });
  return { handled: true, text: `项目 ${target.id} 已停止。` };
}
