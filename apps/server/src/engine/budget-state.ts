import { confirmedAttemptOutcome } from '../agents/durable-runtime-executor.js';
import type { CrewDb, ProjectRow } from '../store/db.js';

export function warnIfNeeded(db: CrewDb, project: ProjectRow, threshold: number): void {
  if (project.budget_warned_80 || project.spent_usd < project.budget_limit_usd * threshold) return;
  if (db.raw.prepare('UPDATE projects SET budget_warned_80=1 WHERE id=? AND budget_warned_80=0').run(project.id).changes) {
    db.emitEvent(project.id, 'budget_warning', { spentUsd: project.spent_usd, threshold });
  }
}

export function budgetLimitReason(project: ProjectRow, cost: number, nodeLimit?: number) {
  if (project.spent_usd >= project.budget_limit_usd) return 'total';
  if (cost > Math.min(project.step_limit_usd, nodeLimit ?? Infinity)) return 'step';
  return 'reserve';
}

export function hasUnsettledAttempts(db: CrewDb, projectId: string): boolean {
  return Boolean(db.raw.prepare("SELECT 1 FROM runtime_attempts WHERE project_id=? AND state IN ('running','unknown') LIMIT 1")
    .get(projectId));
}

function missingDiscussionReceipt(db: CrewDb, projectId: string): boolean {
  return Boolean(db.raw.prepare(`SELECT 1 FROM project_events attempt
    WHERE attempt.project_id=? AND attempt.kind='role_chat_attempt_started'
    AND NOT EXISTS (SELECT 1 FROM project_events usage WHERE usage.project_id=attempt.project_id
      AND usage.kind='role_chat_usage' AND usage.dedup_key='role-chat-usage:'||json_extract(attempt.payload_json,'$.messageId'))
    LIMIT 1`).get(projectId));
}

interface PauseEvent {
  reason?: string;
  roleId?: string;
  attemptId?: string;
  costKnown?: boolean;
  costUsd?: number;
  outcome?: string;
}

// Read only the current pause. A previous restart's receipt, or a successful
// execution stopped before publishing, cannot authorize a fresh paid attempt.
export function budgetPause(db: CrewDb, project: ProjectRow) {
  const rows = db.raw.prepare(`SELECT kind,payload_json FROM project_events WHERE project_id=?
    AND kind IN ('budget_paused','agent_execution_budget_paused','budget_attempt_restarted','telemetry_span')
    AND json_extract(payload_json,'$.nodeId')=? ORDER BY seq DESC LIMIT 2`)
    .all(project.id, project.current_node_id) as Array<{ kind: string; payload_json: string }>;
  const event = rows[0]?.kind === 'budget_paused' ? JSON.parse(rows.shift()!.payload_json) as PauseEvent : undefined;
  const failed = rows[0]?.kind === 'agent_execution_budget_paused';
  const receipt = failed || rows[0]?.kind === 'telemetry_span' ? JSON.parse(rows[0]!.payload_json) as PauseEvent : undefined;
  const cost = receipt?.costUsd;
  const attemptId = receipt?.attemptId;
  const outcome = attemptId && receipt.roleId && typeof cost === 'number'
    ? confirmedAttemptOutcome(db, { projectId: project.id, nodeId: project.current_node_id, packHash: project.pack_hash,
      roleId: receipt.roleId, attemptId, costUsd: cost }) : undefined;
  // Historical events may predate attempt IDs. Do not treat a missing ID
  // as a legacy receipt when a durable attempt exists for this node.
  const noAttempt = failed && !attemptId && Boolean(db.raw.prepare(
    'SELECT 1 FROM runtime_attempts WHERE project_id=? AND node_id=? LIMIT 1').get(project.id, project.current_node_id));
  const unsettled = hasUnsettledAttempts(db, project.id) || missingDiscussionReceipt(db, project.id) ||
    event?.reason === 'unknown' || receipt?.costKnown === false ||
    receipt?.outcome === 'unknown' || noAttempt || Boolean(event?.attemptId && event.attemptId !== attemptId) ||
    Boolean(attemptId && (failed || receipt.roleId) && !outcome) || Boolean(receipt?.outcome && receipt.outcome !== outcome);
  const known = !unsettled && failed && typeof cost === 'number' && Number.isFinite(cost) && cost >= 0;
  const reason = unsettled ? 'unknown' : outcome === 'not_started' ? 'local' :
    event?.reason ?? (known ? budgetLimitReason(project, cost) : 'unverified');
  return { reason, priorAttemptCostUsd: known ? cost : undefined, unsettled };
}

export const billingHold = '费用待核对，暂不能重试或提额。请联系管理员核对回执。';
export const budgetWarning = '预算预警，已接近项目上限。请核对剩余额度。';
export const discussionHold = '角色讨论费用待核对，请联系管理员核对回执，暂勿重复提问。';

export function budgetNotice(db: CrewDb, project: ProjectRow, pending: boolean) {
  if (project.status !== 'budget_paused') {
    const hold = pending && !['running', 'queued'].includes(project.status);
    const warning = project.budget_warned_80 && !['done', 'stopped'].includes(project.status);
    if (!hold && missingDiscussionReceipt(db, project.id)) return { message: discussionHold, canRaise: false };
    return { message: hold ? billingHold : warning ? budgetWarning : '', canRaise: false };
  }
  const { reason, priorAttemptCostUsd, unsettled } = budgetPause(db, project);
  if (pending || unsettled) return { message: billingHold, canRaise: false };
  const explanation = reason === 'step' ? '单步费用超过上限。'
    : reason === 'total' ? '累计费用达到项目上限。'
      : reason === 'local' ? '可用预算不足，本次请求未发出。'
        : reason === 'reserve' ? '剩余额度不足以发起下一次请求。'
          : '暂停原因需要核实。';
  const canRaise = priorAttemptCostUsd !== undefined && project.step_limit_usd < 2 &&
    project.spent_usd + (Math.round(project.step_limit_usd * 100) + 1) / 100 < 10 && project.budget_limit_usd <= 10;
  const action = canRaise ? '请负责人核对预算，决定是否提高预算重新执行或停止项目。'
    : '请联系管理员核对账单或停止项目。';
  return { message: explanation + action, canRaise };
}
