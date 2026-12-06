import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { convertResponsesTools } from '@earendil-works/pi-ai/api/openai-responses-shared';
import type { AgentSession, AgentSessionEvent, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { DurableRuntimeExecutor } from '../../apps/server/src/agents/durable-runtime-executor.js';
import { PiAgentExecutor } from '../../apps/server/src/agents/pi-agent-executor.js';
import type { ExecutionResult, RoleExecutor } from '../../apps/server/src/engine/workflow.js';
import type { CrewDb } from '../../apps/server/src/store/db.js';

type ExecuteInput = Parameters<RoleExecutor['execute']>[0];
export type PiSessionFactoryInput = Parameters<NonNullable<ConstructorParameters<typeof PiAgentExecutor>[1]['createSession']>>[0];
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

/** Wrap a synthetic RoleExecutor so Pi workflows receive a real durable attempt and usage proof. */
export function durablePiMockExecutor(db: CrewDb,
  execute: (input: ExecuteInput) => Promise<ExecutionResult>): DurableRuntimeExecutor {
  return new DurableRuntimeExecutor(db, 'pi', {
    execute: async (input) => {
      input.runtimeAttempt?.markDispatched();
      const result = await execute(input);
      return {
        modelUsed: 'gpt-6-luna', inputTokens: 10, outputTokens: 20, cacheReadTokens: 0,
        ...result,
        usageProof: result.usageProof ?? {
          source: 'broker_receipts',
          requestKey: input.idempotencyKey,
          receiptSha256: sha(`receipt:${input.idempotencyKey}:${input.runtimeAttempt?.attemptId ?? 'direct'}`),
          settled: true,
          usageComplete: true,
        },
      };
    },
  });
}

export function syntheticSupplierResponse(listCost: number | null = .001,
  tokens: { input?: number; output?: number; cached?: number } = {}): Response {
  return new Response(JSON.stringify({
    status: 'completed',
    usage: {
      input_tokens: tokens.input ?? 10,
      output_tokens: tokens.output ?? 20,
      input_tokens_details: { cached_tokens: tokens.cached ?? 0 },
      cost: 0,
      opencode: listCost === null ? {} : { list_cost: listCost },
    },
  }), { headers: { 'content-type': 'application/json' } });
}

export class OfflinePiSession {
  private readonly listeners = new Set<(event: AgentSessionEvent) => void>();
  private readonly toolController = new AbortController();
  private readonly active = new Set<Promise<unknown>>();
  readonly calls: string[] = [];
  readonly prompts: string[] = [];
  readonly state = {} as AgentSession['state'];
  aborted = false;
  disposed = false;
  constructor(readonly factory: PiSessionFactoryInput,
    readonly step: (session: OfflinePiSession, prompt: string) => Promise<void>,
    readonly onAbort?: (session: OfflinePiSession) => Promise<void>) {}
  get tools(): ToolDefinition[] { return this.factory.tools; }
  subscribe(listener: (event: AgentSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(event: AgentSessionEvent): void { for (const listener of this.listeners) listener(event); }
  async call(name: string, id: string, args: Record<string, unknown>) {
    this.calls.push(name);
    this.emit({ type: 'tool_execution_start', toolName: name, toolCallId: id, args } as AgentSessionEvent);
    const tool = this.tools.find((item) => item.name === name);
    assert.ok(tool, `missing tool ${name}`);
    const pending = tool.execute(id, args, this.toolController.signal, undefined, {} as never);
    this.active.add(pending);
    try { return await pending; }
    finally { this.active.delete(pending); }
  }
  async request(content = 'synthetic'): Promise<Response> {
    assert.ok(this.factory.baseUrl, 'Pi broker baseUrl missing');
    const definitions = convertResponsesTools(this.factory.tools, { supportsStrictMode: false,
      supportsOpenAIGrammarTools: false });
    return fetch(`${this.factory.baseUrl}/responses`, {
      method: 'POST', signal: this.toolController.signal,
      headers: { authorization: `Bearer ${this.factory.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: this.factory.modelId, stream: true, store: false,
        input: [{ type: 'additional_tools', role: 'developer', tools: definitions },
          { type: 'message', role: 'user', content }] }),
    });
  }
  charge(cost = .001, model = 'gpt-6-luna', fromProvider = true,
    tokens: { input?: number; output?: number; cacheRead?: number } = {}): void {
    this.emit({ type: 'message_end', message: { role: 'assistant', model, stopReason: 'stop',
      usage: { input: tokens.input ?? 10, output: tokens.output ?? 20,
        cacheRead: tokens.cacheRead ?? 0, cacheWrite: 0,
        cost: { total: cost, totalFromProvider: fromProvider } } } } as AgentSessionEvent);
  }
  async prompt(prompt: string): Promise<void> { this.prompts.push(prompt); await this.step(this, prompt); }
  async abort(): Promise<void> {
    if (this.aborted) return;
    this.aborted = true;
    this.toolController.abort(new Error('PI_SESSION_ABORTED'));
    await Promise.allSettled([...this.active]);
    await this.onAbort?.(this);
  }
  dispose(): void { this.disposed = true; }
}
