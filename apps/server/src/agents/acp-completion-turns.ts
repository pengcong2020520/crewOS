import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { ArtifactDefinition } from '../../../../packages/protocol/src/crew.js';
import { modelToolDefinitionHash, type ModelBrokerReceipt, type ModelResponseBroker } from './model-response-broker.js';
import { readAcpOutput } from './acp-output-reader.js';

/** codex-acp 2.12.1 suppresses its auxiliary title model after a confirmed
 * pinned set_title RPC. This is metadata only, before the first prompt. */
export async function pinAcpSessionTitle(sessionId: string, roleId: string,
  send: (params: { sessionId: string; title: string }) => Promise<unknown>): Promise<void> {
  if (!sessionId || !/^[a-z][a-z0-9-]{0,63}$/.test(roleId)) throw new Error('ACP_TITLE_SUPPRESSION_UNVERIFIED');
  const title = `CrewOS ${roleId}`;
  try {
    const response = await send({ sessionId, title });
    if (!response || typeof response !== 'object' || !('title' in response) || response.title !== title) {
      throw new Error('ACP_TITLE_SUPPRESSION_UNVERIFIED');
    }
  } catch { throw new Error('ACP_TITLE_SUPPRESSION_UNVERIFIED'); }
}

/** Validate the current journal without claiming that either runtime resource
 * has stopped. A settlement proof remains a separate post-cleanup operation. */
export async function assertAcpTurnAccounting(broker: ModelResponseBroker, receipts: readonly ModelBrokerReceipt[], file: string): Promise<void> {
  const s = broker.snapshot(); const integer = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
  const money = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  const starts = receipts.filter(r => r.status === 'started'); const finals = receipts.filter(r => r.status === 'completed');
  if (!integer(s.attempted) || !s.attempted || s.attempted !== s.completed || s.unknown
    || receipts.length !== s.attempted * 2 || starts.length !== s.attempted || finals.length !== s.attempted
    || new Set(starts.map(r => r.requestId)).size !== starts.length || new Set(finals.map(r => r.requestId)).size !== finals.length
    || new Set(starts.map(r => r.ordinal)).size !== starts.length
    || starts.some(r => !integer(r.ordinal) || r.ordinal < 1 || r.ordinal > starts.length)
    || finals.some(r => !starts.some(start => start.requestId === r.requestId && start.ordinal === r.ordinal)
      || r.usageComplete !== true || r.usageSource !== 'vendor_list_cost' || r.provider !== 'opencode-go' || r.model !== 'gpt-6-luna'
      || r.inputTokenSemantics !== 'provider-inclusive-input' || !integer(r.inputTokens) || !integer(r.outputTokens)
      || !integer(r.cacheReadTokens) || r.cacheReadTokens > r.inputTokens || !money(r.costUsd))
    || !money(s.costUsd) || Math.abs(finals.reduce((sum, r) => sum + r.costUsd!, 0) - s.costUsd) > 1e-12) {
    throw new Error('ACP_TURN_ACCOUNTING_UNKNOWN');
  }
  let durable: unknown;
  try { durable = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line)); }
  catch { throw new Error('ACP_TURN_ACCOUNTING_UNKNOWN'); }
  if (modelToolDefinitionHash(durable) !== modelToolDefinitionHash(receipts)) throw new Error('ACP_TURN_ACCOUNTING_UNKNOWN');
  if (finals.some(r => r.errorCode !== undefined)) throw new Error('ACP_BROKER_TERMINAL_RESPONSE');
  if (s.lastRejection || broker.snapshot().lastRejection) throw new Error('ACP_BROKER_REJECTED');
}

export function canContinueAcpTurn(broker: ModelResponseBroker): boolean {
  return !broker.snapshot().lastRejection && broker.canDispatch();
}

export async function completeAcpTurns(options: {
  root: string; outputs: readonly ArtifactDefinition[]; initialPrompt: string; signal: AbortSignal;
  sendPrompt(text: string, ordinal: number): Promise<{ stopReason: string }>;
  assertHealthy(): Promise<void>; canContinue(): boolean;
  onTurn?(value: { ordinal: number; stopReason: 'end_turn'; missingArtifactIds: string[] }): void;
}): Promise<void> {
  let prompt = options.initialPrompt;
  for (let ordinal = 1; ordinal <= 3; ordinal++) {
    options.signal.throwIfAborted();
    if (ordinal > 1 && !options.canContinue()) throw new Error('ACP_CONTINUATION_BLOCKED');
    options.signal.throwIfAborted();
    const result = await options.sendPrompt(prompt, ordinal);
    options.signal.throwIfAborted();
    if (result.stopReason !== 'end_turn') throw new Error('ACP_TURN_INCOMPLETE');
    await options.assertHealthy(); options.signal.throwIfAborted();
    const missing: ArtifactDefinition[] = [];
    for (const output of options.outputs) {
      try { await readAcpOutput(options.root, output.path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') missing.push(output); else throw error; }
      options.signal.throwIfAborted();
    }
    options.onTurn?.({ ordinal, stopReason: 'end_turn', missingArtifactIds: missing.map(a => a.id) });
    if (!missing.length) return;
    if (ordinal === 3) throw new Error('ACP_OUTPUT_REQUIRED');
    prompt = '上一轮已结束，但下列声明产物仍缺失：\n'
      + missing.map(a => `- ${a.id}: /work/outputs/${a.path}`).join('\n')
      + '\n请在同一已授权任务中继续补齐，保留已有产物；不增加需求或权限，不声称已发布。'
      + '使用实际工具完成声明文件和测试，所有费用、请求次数与总期限仍共用当前执行上限。';
  }
}

type NativeStatus = 'pending' | 'in_progress' | 'completed' | 'failed';
/** Outer ACP status only; never infer nested command/test success. */
export class AcpToolStatusAudit {
  private states = new Map<string, NativeStatus | undefined>();
  observe(update: { sessionUpdate: string; toolCallId?: unknown; status?: unknown }): { toolCallIdSha256: string; nativeStatus: NativeStatus } | undefined {
    if (typeof update.toolCallId !== 'string' || !update.toolCallId || update.toolCallId.length > 4096) return;
    const key = createHash('sha256').update(update.toolCallId).digest('hex');
    if (update.sessionUpdate === 'tool_call') {
      if (!this.states.has(key)) { if (this.states.size >= 32) return; this.states.set(key, undefined); }
    }
    else if (update.sessionUpdate !== 'tool_call_update' || !this.states.has(key)) return;
    if (!['pending', 'in_progress', 'completed', 'failed'].includes(String(update.status))) return;
    const next = update.status as NativeStatus; const prior = this.states.get(key);
    if (prior === next || prior === 'completed' || prior === 'failed' || prior === 'in_progress' && next === 'pending') return;
    this.states.set(key, next); return { toolCallIdSha256: key, nativeStatus: next };
  }
  counts(): Record<NativeStatus | 'unknown', number> {
    const counts = {pending:0,in_progress:0,completed:0,failed:0,unknown:0};
    for (const state of this.states.values()) counts[state ?? 'unknown']++;
    return counts;
  }
}
