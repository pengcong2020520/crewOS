import type { CrewDb, ProjectRow } from '../store/db.js';
import type { Lanes } from '../engine/lanes.js';
import type { WorkflowRunner } from '../engine/workflow.js';
import { publicFailureSummary } from './public-error.js';
import { readUnsettledRuntimeBilling } from '../web/project-billing.js';
import { selfMediaDeliveryAttemptState } from '../media/self-media-feishu-delivery.js';

export interface SlashInput { text: string; chatId: string; rootId?: string; messageId?: string; actorId: string; currentProject?: ProjectRow; roles?: string[];
  releaseGateIds?: ReadonlySet<string>;
  selfMediaDeliveryEnabled?: boolean;
  selfMediaDeliveryRequirements?: { render?: boolean; wechat?: boolean };
  runner?: Pick<WorkflowRunner, 'submitGate' | 'retryFailed'> & Partial<Pick<WorkflowRunner, 'abort' | 'restartBudgetPaused'>> }
export interface SlashResponse { handled: boolean; text?: string; resumeProjectId?: string; retryDeliveryProjectId?: string }

const roleAliases: Record<string, string> = {
  协调官: 'coordinator', 产品经理: 'coordinator',
  架构师: 'spec-architect', 设计师: 'spec-architect',
  研发: 'fullstack-builder', 工程师: 'fullstack-builder',
  测试: 'qa-security-auditor', 审计: 'qa-security-auditor',
  文档: 'docs-growth-specialist',
};
const projectRef = /^(?:[a-f0-9-]{36}|P-\d{1,12})$/i;
const statusLabel: Record<string, string> = { queued: '执行中', waiting_gate: '待确认', failed: '失败',
  budget_paused: '预算暂停', stopped: '已停止', done: '已完成' };
function unsettledBudgetNote(pending: ReturnType<typeof readUnsettledRuntimeBilling>): string {
  const amount = (value: number) => `$${value > 0 && value < .00005 ? value.toPrecision(3) : value.toFixed(4)}`;
  return pending.attempts
    ? `\n已确认部分，仍待核账：${pending.attempts} 次运行时尝试未结算；已知部分 ${amount(pending.knownPartialUsd)}，其中已入账 ${amount(pending.chargedPartialUsd)}。未决金额不重复加入项目累计。`
    : '';
}

// Synchronous database/control path. It does not call a model or queue a task.
export function handleSlash(db: CrewDb, lanes: Lanes, input: SlashInput): SlashResponse {
  const match = input.text.trim().match(/^\/(status|budget|stop|help|role|approve|reject|retry)(?:\s+([\s\S]+))?$/i);
  if (!match) return { handled: false };
  const cmd = match[1]!.toLowerCase();
  const current = input.rootId ? db.getProjectByThread(input.chatId, input.rootId) : input.currentProject;
  if (cmd === 'help') return { handled: true, text: '/status · /budget [编号] · /budget raise [编号] step=0.80 total=2.50 restart · /approve [编号] [Q1=A] · /reject [编号] [修改意见] · /retry [编号] · /stop [编号] · /new 需求\n话题讨论：#架构师 问题；群主输入框：/ask 编号 架构师 问题。编号如 P-0001，完整项目 ID 也可用。' };
  if (cmd === 'status') {
    const projects = db.listActiveProjects(input.chatId);
    const laneState = lanes.snapshot();
    const overview = projects.slice(0, 5).map((project) => `${db.projectLabel(project)} · ${statusLabel[project.status] ?? project.status}`).join('\n');
    return { handled: true, text: `${projects.length} 个活动项目${overview ? `\n${overview}` : ''}${projects.length > 5 ? '\n…其余项目请在对应话题查看' : ''}\n队列：控制 ${laneState.control.active}/${laneState.control.capacity}，标准 ${laneState.standard.active}/${laneState.standard.capacity}，重型 ${laneState.heavy.active}/${laneState.heavy.capacity}` };
  }
  if (cmd === 'budget') {
    const args = match[2]?.trim() ?? '';
    if (/^raise(?:\s|$)/i.test(args)) {
      const request = args.match(/^raise(?:\s+([a-f0-9-]{36}|P-\d{1,12}))?\s+step=(\d{1,2}\.\d{2})\s+total=(\d{1,2}\.\d{2})\s+restart$/i);
      if (!request) return { handled: true, text: '用法：在项目话题发送 /budget raise step=0.80 total=2.50 restart；在群主屏加项目编号，例如 /budget raise P-0001 step=0.80 total=2.50 restart。两项额度都要写，并明确 restart。' };
      const explicit = request[1] ? db.resolveProjectRef(request[1]) : undefined;
      if (input.rootId && request[1] && explicit?.id !== current?.id) {
        return { handled: true, text: '本话题只处理所属项目；请切换到目标项目的话题。' };
      }
      if (!input.rootId && !request[1]) return { handled: true, text: '群主输入框必须明确填写项目编号。' };
      const target = request[1] ? explicit : current;
      if (!target || target.feishu_chat_id !== input.chatId) return { handled: true, text: '未找到本群中预算暂停的项目。' };
      if (!input.messageId || !input.runner?.restartBudgetPaused) {
        return { handled: true, text: '预算重启通路尚未连接；额度没有改变。' };
      }
      const stepCents = Number(request[2]!.replace('.', ''));
      const totalCents = Number(request[3]!.replace('.', ''));
      try {
        const previousStep = target.step_limit_usd;
        const previousTotal = target.budget_limit_usd;
        const updated = input.runner.restartBudgetPaused(target.id, input.actorId, stepCents, totalCents, input.messageId);
        if (updated.duplicate) return { handled: true, text: '这条预算指令已处理；不会再次提高额度或重新执行。' };
        return { handled: true,
          text: `${db.projectLabel(updated.project)}：单步上限 $${previousStep.toFixed(2)} → $${updated.project.step_limit_usd.toFixed(2)}；项目总额 $${previousTotal.toFixed(2)} → $${updated.project.budget_limit_usd.toFixed(2)}。上一轮已计费 $${updated.priorAttemptCostUsd.toFixed(4)}，项目累计 $${updated.project.spent_usd.toFixed(4)} 均保留。正在重新执行 ${updated.project.current_node_id}，这是一轮新的尝试，可能再次计费。${unsettledBudgetNote(readUnsettledRuntimeBilling(db, updated.project.id))}`,
          resumeProjectId: updated.project.id };
      } catch (error) {
        const code = error instanceof Error ? error.message : String(error);
        const reason = code === 'BUDGET_RESTART_FORBIDDEN' ? '只有项目负责人可以提高预算。'
          : code === 'BUDGET_RESTART_NOT_PAUSED' ? '项目当前没有预算暂停。'
            : code === 'BUDGET_RESTART_LIMIT_INVALID' ? '单步额度须高于原值、项目总额不能降低且须覆盖已花费用与新单步额度；硬上限为单步 $2.00、项目 $10.00。'
              : code === 'BUDGET_RESTART_DRAFT_TOO_LARGE' ? '上次隔离草稿超过 80 KB，无法安全导入，请先联系管理员检查。'
                : code === 'BUDGET_RESTART_DRAFT_UNSAFE' || code === 'BUDGET_RESTART_DRAFT_CHANGED'
                  ? '上次隔离草稿缺失、损坏或路径不安全，未重新执行。'
                  : code === 'BUDGET_RESTART_IN_FLIGHT' ? '上一次执行仍在退出中，稍后重试；额度没有改变。'
                  : code === 'BUDGET_RESTART_PACK_MISMATCH' ? '项目锁定的团队包内容已变化；额度没有改变，请联系管理员检查。'
                  : code === 'BUDGET_RESTART_RUNTIME_UNSUPPORTED' ? '该节点没有可安全重新执行的运行时。'
                    : '预算重启未执行；项目和费用保持原状，请联系管理员检查。';
        return { handled: true, text: reason };
      }
    }
    const target = match[2] ? db.resolveProjectRef(match[2]) : current;
    if (input.rootId && match[2] && target?.id !== current?.id) {
      return { handled: true, text: '本话题只处理所属项目；请切换到目标项目的话题。' };
    }
    if (!target || target.feishu_chat_id !== input.chatId) {
      const projects = db.listActiveProjects(input.chatId).slice(0, 5);
      return { handled: true, text: projects.length
        ? `请用 /budget 编号 指定项目。最近活动项目：\n${projects.map((project) => db.projectLabel(project)).join('\n')}`
        : '当前群没有活动项目。' };
    }
    const usage = db.modelUsage(target.id);
    const pending = readUnsettledRuntimeBilling(db, target.id);
    const tokenUsage = pending.attempts
      ? '输入／输出 token 尚未完整核定'
      : `输入 ${usage.inputTokens}、输出 ${usage.outputTokens} token`;
    return { handled: true, text: `${db.projectLabel(target)}：模型估算费用 $${target.spent_usd.toFixed(4)} / $${target.budget_limit_usd.toFixed(2)}；单步上限 $${target.step_limit_usd.toFixed(2)}；${usage.replies} 次已登记执行/回复，${tokenUsage}。实际费用以服务商账单为准。${unsettledBudgetNote(pending)}` };
  }
  if (cmd === 'approve' || cmd === 'reject') {
    const arg = match[2]?.trim() ?? '';
    const first = arg.match(/^(\S+)(?:\s|$)/)?.[1];
    const explicitId = first && projectRef.test(first) ? first : undefined;
    const remainder = explicitId ? arg.slice(explicitId.length).trim() : arg;
    const parts = remainder.split(/\s+/).filter(Boolean);
    const target = explicitId ? db.resolveProjectRef(explicitId) : current;
    if (!target || target.feishu_chat_id !== input.chatId) return { handled: true, text: '未找到待确认项目。' };
    if (!input.runner) return { handled: true, text: '正式工作流尚未连接，不能批准。' };
    try {
      const answers = cmd === 'reject' ? { ...(remainder ? { feedback: remainder } : {}) }
        : Object.fromEntries(parts.length
        ? parts.join(' ').split(/[,，\s]+/).filter(Boolean).map((part) => {
          const choice = part.match(/^([A-Za-z0-9_-]+)=([A-Za-z0-9_-]+)$/);
          if (!choice) throw new Error('GATE_ANSWER_FORMAT');
          return [choice[1]!, choice[2]!];
        }) : []);
      const updated = db.transaction(() => {
        if (input.messageId && !db.emitEvent(target.id, 'gate_command_received',
          { messageId: input.messageId, decision: cmd }, `gate-command:${input.messageId}`)) return undefined;
        return input.runner!.submitGate(target.id, input.actorId, cmd === 'approve' ? 'approve' : 'reject', answers);
      });
      if (!updated) return { handled: true, text: '这条关口指令已处理。' };
      const releaseGate = input.releaseGateIds?.has(target.current_node_id) ?? false;
      return { handled: true, text: cmd === 'approve'
        ? releaseGate ? `${db.projectLabel(updated)}：交付已由负责人批准，正在归档。` : `${db.projectLabel(updated)}：范围已确认，开始下一步。`
        : releaseGate ? `${db.projectLabel(updated)}：交付文档已打回，开始按话题意见在同一文档修订。` : `${db.projectLabel(updated)}：已打回，开始按话题意见修订。`,
        resumeProjectId: updated.id };
    } catch (error) {
      const code = error instanceof Error ? error.message : String(error);
      return { handled: true, text: code === 'GATE_FORBIDDEN' ? '只有项目负责人可以确认关口。' : code === 'GATE_NOT_WAITING' ? '项目当前不在待确认关口。' : code === 'GATE_FEEDBACK_REQUIRED' ? '最终交付打回需要写明修改意见（1–500 字符）；本次尚未提交。较长细节可先在话题补充，再用 /reject P-0001 简要修改意见 提交。' : code.startsWith('GATE_ANSWERS_REQUIRED:') ? `请明确选择每道澄清题，例如 /approve ${code.split(':')[1]}。` : code === 'GATE_ANSWER_FORMAT' ? '答案格式应为 /approve 问题ID=选项键。' : `关口操作失败：${publicFailureSummary(code)}。请联系管理员排查。` };
    }
  }
  if (cmd === 'retry') {
    const target = match[2] ? db.resolveProjectRef(match[2]) : current;
    if (!target || target.feishu_chat_id !== input.chatId) return { handled: true, text: '未找到失败项目。' };
    if (target.status === 'done' && target.pack_id === 'self-media-studio') {
      if (!input.selfMediaDeliveryEnabled) return { handled: true, text: '自媒体投递通路尚未连接，不能重试。' };
      if (!input.rootId || input.rootId !== target.feishu_root_id) return { handled: true, text: '请在项目原话题发送 /retry。' };
      if (target.owner_union_id !== input.actorId) return { handled: true, text: '只有项目负责人可以重试投递。' };
      if (!input.messageId) return { handled: true, text: '重试指令缺少可信消息 ID，未执行。' };
      const delivery = selfMediaDeliveryAttemptState(db, target.id, input.selfMediaDeliveryRequirements);
      const receiptPending = delivery.status === 'success' && Boolean(delivery.successKey?.includes(':success:'))
        && !db.raw.prepare('SELECT 1 FROM project_events WHERE project_id=? AND dedup_key=?')
          .get(target.id, `self-media-receipt:${delivery.successKey}`);
      if (delivery.status !== 'failed' && !receiptPending) {
        return { handled: true, text: '该项目没有待重试的投递；成功回执不会重复发送。' };
      }
      const accepted = db.emitEvent(target.id, 'self_media_delivery_retry_command',
        { messageId: input.messageId, actorId: input.actorId }, `self-media-delivery-retry-command:${input.messageId}`);
      return accepted
        ? { handled: true, text: `${db.projectLabel(target)}：只恢复投递或回执，团队工作流不会重新执行。`, retryDeliveryProjectId: target.id }
        : { handled: true, text: '这条投递重试指令已处理；不会重复执行。' };
    }
    if (!input.runner) return { handled: true, text: '正式工作流尚未连接，不能重试。' };
    if (!input.messageId) return { handled: true, text: '重试指令缺少可信消息 ID，未执行。' };
    try {
      const updated = db.transaction(() => {
        if (!db.emitEvent(target.id, 'retry_command_received',
          { messageId: input.messageId, actorId: input.actorId }, `retry-command:${input.messageId}`)) return undefined;
        return input.runner!.retryFailed(target.id, input.actorId);
      });
      if (!updated) {
        const prior = db.raw.prepare('SELECT kind FROM project_events WHERE project_id=? AND dedup_key=?')
          .get(target.id, `retry-command:${input.messageId}`) as { kind: string } | undefined;
        return { handled: true, text: prior?.kind === 'retry_command_rejected'
          ? '此前这条指令因费用待核对已被拒绝；结清后请发送一条新的 /retry。'
          : '这条重试指令已处理；不会再次执行或计费。' };
      }
      return { handled: true, text: `${db.projectLabel(updated)}：从失败节点 ${updated.current_node_id} 重试，费用记录保留。`, resumeProjectId: updated.id };
    } catch (error) {
      const code = error instanceof Error ? error.message : String(error);
      if (code === 'RETRY_RUNTIME_UNSETTLED') {
        db.emitEvent(target.id, 'retry_command_rejected',
          { messageId: input.messageId, reason: 'runtime_unsettled' }, `retry-command:${input.messageId}`);
        return { handled: true, text: '费用待核对，暂不能重试；已入账费用保留。' };
      }
      return { handled: true, text: `重试未执行：${publicFailureSummary(error)}。请联系管理员排查。` };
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
    return { handled: true, text: `${db.projectLabel(current)} 已切换到 ${roleId}。下一条消息由该角色回复。` };
  }
  const target = match[2] ? db.resolveProjectRef(match[2]) : current;
  if (!target || target.feishu_chat_id !== input.chatId) return { handled: true, text: '未找到可停止的项目。' };
  if (target.owner_union_id !== input.actorId) return { handled: true, text: '只有项目负责人可以停止该项目。' };
  if (target.status === 'done') return { handled: true, text: `${db.projectLabel(target)} 已完成。` };
  if (target.status === 'stopped') return { handled: true, text: `${db.projectLabel(target)} 已停止。` };
  db.transaction(() => {
    db.setProjectState(target.id, target.current_node_id, 'stopped');
    db.emitEvent(target.id, 'project_stopped', { actorId: input.actorId });
  });
  input.runner?.abort?.(target.id);
  return { handled: true, text: `${db.projectLabel(target)} 已停止。` };
}
