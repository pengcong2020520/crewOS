import type { CrewDb } from '../store/db.js';
import type { Lanes } from '../engine/lanes.js';

export interface SlashInput { text: string; chatId: string; rootId?: string; actorId: string }
export interface SlashResponse { handled: boolean; text?: string }

// Synchronous database/control path. It does not call a model or queue a task.
export function handleSlash(db: CrewDb, lanes: Lanes, input: SlashInput): SlashResponse {
  const match = input.text.trim().match(/^\/(status|budget|stop|help)(?:\s+(\S+))?$/i);
  if (!match) return { handled: false };
  const cmd = match[1]!.toLowerCase();
  const current = input.rootId ? db.getProjectByThread(input.chatId, input.rootId) : undefined;
  if (cmd === 'help') return { handled: true, text: '/status · /budget · /stop' };
  if (cmd === 'status') {
    const projects = db.listActiveProjects(input.chatId);
    const laneState = lanes.snapshot();
    return { handled: true, text: `${projects.length} 个活动项目；控制 ${laneState.control.active}/${laneState.control.capacity}，标准 ${laneState.standard.active}/${laneState.standard.capacity}，重型 ${laneState.heavy_acp.active}/${laneState.heavy_acp.capacity}` };
  }
  if (cmd === 'budget') {
    if (!current) return { handled: true, text: '当前话题没有项目。' };
    return { handled: true, text: `项目 ${current.id}: $${current.spent_usd.toFixed(3)} / $${current.budget_limit_usd.toFixed(2)}；单步上限 $${current.step_limit_usd.toFixed(2)}` };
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
