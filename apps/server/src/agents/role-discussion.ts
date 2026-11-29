import type { CrewPack } from '../../../../packages/protocol/src/crew.js';
import { hashPack } from '../../../../packages/protocol/src/hash.js';
import type { CrewDb, ProjectRow } from '../store/db.js';
import { runRoleChat, type ChatResult, type ChatTurn } from './model-chat.js';
import { priceOpenCodeGoUsage } from './model-pricing.js';
import { loadRoleProfile, type RoleProfile } from './role-profile.js';
import { loadRoleVisual, rolePrefix } from '../gateway/feishu-gate-cards.js';

const roleAliases: Record<string, string> = {
  协调官: 'coordinator', 产品经理: 'coordinator', 架构师: 'spec-architect', 设计师: 'spec-architect',
  研发: 'fullstack-builder', 工程师: 'fullstack-builder', 审计: 'qa-security-auditor', 测试: 'qa-security-auditor',
  文档: 'docs-growth-specialist', 增长: 'docs-growth-specialist',
};

export interface RoleChatRequest { projectId?: string; role: string; question: string }

export function parseRoleChat(text: string): RoleChatRequest | undefined {
  const main = text.trim().match(/^\/ask\s+([a-f0-9-]{36}|P-\d{1,12})\s+(\S+)\s+([\s\S]+)$/i);
  if (main) return { projectId: main[1]!, role: main[2]!, question: main[3]!.trim() };
  const thread = text.trim().match(/^[#@]([^\s,，:：]+)\s+([\s\S]+)$/);
  return thread ? { role: thread[1]!, question: thread[2]!.trim() } : undefined;
}

export function resolveRole(pack: CrewPack, requested: string): string | undefined {
  const roleId = roleAliases[requested] ?? requested;
  if (pack.manifest.roles.some((role) => role.id === roleId)) return roleId;
  return pack.manifest.roles.find((role) => role.id === requested || role.id.startsWith(requested))?.id;
}

function priorTurns(db: CrewDb, project: ProjectRow, roleId: string): ChatTurn[] {
  const rows = db.raw.prepare(`SELECT kind,payload_json FROM project_events WHERE project_id=?
    AND kind IN ('role_chat_question','role_chat_reply') ORDER BY seq DESC LIMIT 24`).all(project.id) as Array<{ kind: string; payload_json: string }>;
  const turns: ChatTurn[] = [{ role: 'user', content: `项目原需求：${project.demand_raw.slice(0, 2000)}` }];
  for (const row of rows.reverse()) {
    const payload = JSON.parse(row.payload_json) as { roleId?: string; text?: string };
    if (payload.roleId !== roleId || !payload.text) continue;
    const role = row.kind === 'role_chat_reply' ? 'assistant' : 'user';
    const previous = turns.at(-1);
    if (previous?.role === role) previous.content += `\n${payload.text.slice(0, 2000)}`;
    else turns.push({ role, content: payload.text.slice(0, 2000) });
  }
  return turns.slice(-8);
}

export interface RoleDiscussionOptions {
  baseUrl: string; apiKey: string; model: string;
  execute?: (profile: RoleProfile, turns: ChatTurn[], options: { baseUrl: string; apiKey: string; model: string; signal: AbortSignal }) => Promise<ChatResult>;
}

export class RoleDiscussion {
  private readonly active = new Map<string, { controller: AbortController; done: Promise<void>; finish: () => void }>();
  constructor(private readonly db: CrewDb, private readonly options: RoleDiscussionOptions) {}

  isActive(projectId: string): boolean { return this.active.has(projectId); }
  abort(projectId: string): void { this.active.get(projectId)?.controller.abort(); }
  async abortAndDrain(projectId: string): Promise<void> {
    const active = this.active.get(projectId);
    if (active) { active.controller.abort(); await active.done; }
  }

  async ask(input: { project: ProjectRow; pack: CrewPack; roleId: string; question: string; messageId: string;
    actorUnionId: string }): Promise<string> {
    const { project, pack, roleId, question, messageId, actorUnionId } = input;
    if (this.active.has(project.id)) throw new Error('CHAT_ALREADY_RUNNING');
    if (!question.trim() || question.length > 2000) throw new Error('CHAT_QUESTION_INVALID');
    const controller = new AbortController();
    let finish!: () => void;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    const active = { controller, done, finish };
    this.active.set(project.id, active);
    try {
      const packHash = await hashPack(pack.dir);
      controller.signal.throwIfAborted();
      const fresh = this.db.getProject(project.id);
      if (!fresh || fresh.status === 'stopped' || fresh.status === 'done') throw new Error('CHAT_PROJECT_CLOSED');
      if (fresh.pack_hash !== packHash) throw new Error('PACK_PIN_MISMATCH');
      const maximum = priceOpenCodeGoUsage(this.options.baseUrl, this.options.model,
        { input_tokens: 50_000, output_tokens: 1200 });
      if (!maximum) throw new Error('CHAT_PRICE_UNAVAILABLE');
      if (maximum.costUsd > fresh.step_limit_usd || fresh.spent_usd + maximum.costUsd > fresh.budget_limit_usd) {
        throw new Error('CHAT_BUDGET_LIMIT');
      }
      const history = priorTurns(this.db, fresh, roleId);
      if (!this.db.emitEvent(project.id, 'role_chat_question', { messageId, roleId, text: question, actorUnionId },
        `role-chat:${messageId}`)) throw new Error('CHAT_DUPLICATE_MESSAGE');
      const [profile, visual] = await Promise.all([loadRoleProfile(pack, roleId), loadRoleVisual(pack, roleId)]);
      controller.signal.throwIfAborted();
      const execute = this.options.execute ?? runRoleChat;
      const turns = [...history, { role: 'user' as const, content: question }].reduce<ChatTurn[]>((joined, turn) => {
        const prior = joined.at(-1);
        if (prior?.role === turn.role) prior.content += `\n${turn.content}`;
        else joined.push({ ...turn });
        return joined;
      }, []);
      const result = await execute(profile, turns, {
        baseUrl: this.options.baseUrl, apiKey: this.options.apiKey, model: this.options.model, signal: controller.signal,
      });
      if (result.estimatedCostUsd === undefined || !Number.isFinite(result.estimatedCostUsd) || result.estimatedCostUsd < 0) {
        throw new Error('CHAT_COST_UNAVAILABLE');
      }
      this.db.transaction(() => {
        this.db.addCost(project.id, result.estimatedCostUsd!);
        this.db.emitEvent(project.id, 'role_chat_usage', { roleId, model: result.model, inputTokens: result.inputTokens,
          outputTokens: result.outputTokens, cacheReadTokens: result.cacheReadTokens, costUsd: result.estimatedCostUsd },
        `role-chat-usage:${messageId}`);
      });
      controller.signal.throwIfAborted();
      if (this.db.getProject(project.id)?.status === 'stopped') throw new Error('CHAT_ABORTED');
      if (result.estimatedCostUsd > fresh.step_limit_usd || this.db.getProject(project.id)!.spent_usd > fresh.budget_limit_usd) {
        throw new Error('CHAT_BUDGET_LIMIT');
      }
      const replyBody = result.text.length > 1600 ? `${result.text.slice(0, 1599)}…` : result.text;
      const text = `${rolePrefix(visual)} · 讨论\n${replyBody}`;
      this.db.emitEvent(project.id, 'role_chat_reply', { roleId, text: replyBody, inputTokens: result.inputTokens,
        outputTokens: result.outputTokens, cacheReadTokens: result.cacheReadTokens, costUsd: result.estimatedCostUsd },
      `role-chat-reply:${messageId}`);
      return text;
    } finally {
      if (this.active.get(project.id) === active) this.active.delete(project.id);
      finish();
    }
  }
}
