import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { GatewayEvent, GatewayRpc } from '../../apps/server/src/agents/openclaw-gateway-transport.js';

type RequestOptions = Parameters<GatewayRpc['request']>[2];
export class FakeGateway implements GatewayRpc {
  readonly calls: string[] = [];
  readonly listeners = new Set<(event: GatewayEvent) => void>();
  readonly agentParams: Array<Record<string, unknown>> = [];
  readonly collectedPaths: string[] = [];
  usageCalls = 0;
  usageRefreshes = 0;
  policyCalls = 0;
  creationCalls = 0;
  creationKeys = new Set<string>();
  waitCalls = 0;
  constructor(readonly scenario = 'success', readonly agentId = 'coordinator-gateway',
    readonly baseUrl = 'https://opencode.ai/inference/go/openai/v1',
    readonly workspace = '/synthetic/agent-workspace') {}
  async connect(): Promise<void> { this.calls.push('connect'); }
  subscribe(listener: (event: GatewayEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  emit(event: GatewayEvent): void { for (const listener of this.listeners) listener(event); }
  async request<T>(method: string, params: unknown, options?: RequestOptions): Promise<T> {
    this.calls.push(method);
    const args = params as Record<string, unknown>;
    if (method === 'config.get') {
      if (this.scenario === 'policy_missing') return {} as T;
      const hash = this.scenario === 'policy_changed' && ++this.policyCalls > 1 ? 'changed' : 'applied-policy';
      return { valid: true, appliedConfigHash: hash,
        configRevisionHash: this.scenario === 'policy_unapplied' ? 'new-unapplied-policy' : hash, runtimeConfig: {
        agents: { defaults: { model: { primary: 'go/gpt-6-luna' }, ...(this.scenario === 'native_model_policy' ? { models: { 'provider/model': { agentRuntime: { id: 'codex' } } } } : {}), workspace: this.workspace,
          sandbox: { mode: this.scenario === 'sandbox_off' ? 'off' : 'all', scope: 'session',
          workspaceAccess: 'none', docker: { network: this.scenario === 'host_network' ? 'bridge' : 'none',
            binds: this.scenario === 'host_bind' ? ['/host:/host'] : [] } } },
          entries: { [this.agentId]: this.scenario === 'agent_tools_override' ? { tools: { allow: ['exec'] } } : {} } },
        models: { mode: 'replace', providers: { go: { models: [{ id: 'gpt-6-luna' }], api: 'openai-responses', baseUrl: this.scenario === 'unknown_route' ? 'https://other.example/v1' : this.baseUrl } } },
        tools: { deny: ['skills_read', 'skills_search'], toolSearch: this.scenario === 'tool_search_on', allow: this.scenario === 'host_tools_wide' ? ['read', 'write', 'exec'] : ['read', 'write', 'edit', 'apply_patch'],
          sessions: { visibility: 'self' }, agentToAgent: { enabled: false } },
      } } as T;
    }
    if (method === 'tools.effective') {
      if (this.scenario === 'missing_effective') return {} as T;
      const ids = this.scenario === 'unsafe_effective' ? ['read', 'write', 'exec'] : ['read', 'write', 'edit', 'apply_patch'];
      return { agentId: args.agentId, groups: [{ tools: ids.map((id) => ({ id })) }],
        toolAccess: { checked: 'live-session', tools: ids.map((id) => ({ id, status: 'available' })) } } as T;
    }
    if (method === 'sessions.create') {
      this.creationCalls++;
      const oldKey = this.creationKeys.has(String(args.idempotencyKey));
      this.creationKeys.add(String(args.idempotencyKey));
      if (this.creationCalls > 1) {
        assert.equal(oldKey, false, 'policy refresh must bypass cached creation payload');
        assert.deepEqual(Object.keys(args).sort(), ['agentId', 'idempotencyKey', 'key']);
      }
      assert.equal(Object.hasOwn(args, 'toolOverrides'), false, 'operator.read/write cannot set session toolOverrides');
      assert.match(String(args.key), /^agent:(?:coordinator-gateway|crewos):crewos:/);
      const sessionId = this.scenario === 'wrong_session'
        || (this.scenario === 'session_replaced_on_refresh' && this.creationCalls > 1) ? 'other-session' : 'session-1';
      const entry: Record<string, unknown> = { sessionId, sessionRoot: this.workspace,
        permissionMode: 'guarded', communication: { send: 'never', receive: 'never' }, delivery: { kind: 'none' },
        totalTokens: this.scenario === 'session_historical_unknown' ? 10 : 0, totalTokensFresh: true };
      if (this.scenario === 'session_sandbox_off' || (['session_unsafe_on_refresh', 'cached_stale_session'].includes(this.scenario) && this.creationCalls > 1 && !oldKey)) entry.sandboxMode = 'off';
      if (this.scenario === 'session_exec_host') entry.execHost = 'gateway';
      if (this.scenario === 'session_native_runtime') entry.agentRuntimeOverride = 'codex';
      if (this.scenario === 'session_root_changed') entry.sessionRoot = '/unapproved/host';
      return { ok: true, key: args.key, sessionId, runStarted: false,
        ...(this.scenario === 'session_missing_entry' ? {} : { entry }) } as T;
    }
    if (method === 'sessions.list') {
      const active = this.scenario === 'session_active_unknown' || (this.scenario === 'stop_not_idle' && this.agentParams.length > 0) || (this.scenario === 'resume_baseline' && !this.waitCalls);
      return { sessions: [{ key: args.search, sessionId: 'session-1', agentId: args.agentId,
        agentRuntime: { id: this.scenario === 'native_effective_runtime' ? 'codex' : 'openclaw' },
        hasActiveRun: active, activeRunIds: active ? ['run-1'] : [] }] } as T;
    }
    if (method === 'sessions.usage') {
      if (this.scenario === 'cache_proof_missing') return { sessions: [] } as T;
      if (this.scenario === 'refresh_forever' || (this.scenario === 'refresh_then_fresh' && this.usageRefreshes++ < 2))
        return { sessions: [], cacheStatus: { status: 'refreshing' } } as T;
      const after = ++this.usageCalls > 1;
      if (!after && this.scenario !== 'resume_baseline' && this.scenario !== 'cost_only_history')
        return { sessions: [], cacheStatus: { status: 'fresh' } } as T;
      return { sessions: [{ key: args.key, sessionId: 'session-1', model: 'gpt-6-luna', modelProvider: 'go', usage: {
        input: this.scenario === 'cost_only_history' ? 0 : !after ? 50 : this.scenario === 'budget' ? 5_000_000 : 100, output: this.scenario === 'cost_only_history' ? 0 : !after ? 10 : 30, cacheRead: this.scenario === 'cost_only_history' ? 0 : !after ? 5 : 10,
        cacheWrite: this.scenario === 'cost_only_history' ? 0 : this.scenario === 'missing_cache_write' ? undefined : !after ? 20 : 40,
        totalTokens: this.scenario === 'cost_only_history' ? 0 : !after ? 85 : this.scenario === 'budget' ? 5_000_080 : 180,
        modelUsage: [{ provider: 'go', model: 'gpt-6-luna' }],
        totalCost: !after ? .001 : this.scenario === 'resume_baseline' ? .003 : this.scenario === 'budget' ? 1 : .002,
        missingCostEntries: ['missing_cost', 'stop_missing_usage'].includes(this.scenario) ? 1 : 0,
      } }], cacheStatus: { status: 'fresh' } } as T;
    }
    if (method === 'agent') {
      this.agentParams.push(args);
      if (this.scenario === 'ack_lost') throw new Error('GATEWAY_DISCONNECTED');
      this.emit({ event: 'agent', payload: { runId: 'run-1', stream: 'tool', seq: 1 } });
      this.emit({ event: 'agent', payload: { runId: 'run-1', stream: 'tool', seq: 1 } });
      return { runId: 'run-1', status: 'accepted' } as T;
    }
    if (method === 'agent.wait') {
      this.waitCalls++;
      this.emit({ event: 'agent', payload: { runId: String(args.runId), stream: 'tool', seq: 1 } });
      this.emit({ event: 'agent', payload: { runId: String(args.runId), stream: 'tool', seq: 1 } });
      if (this.scenario.startsWith('stop')) return await new Promise<T>((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true });
      });
      return { runId: args.runId, status: this.waitCalls === 1 && this.scenario === 'timeout_then_ok' ? 'timeout' : 'ok' } as T;
    }
    if (method === 'sessions.files.get') {
      const filePath = String(args.path);
      this.collectedPaths.push(filePath);
      const content = filePath.endsWith('questions.json') ? '[]' : 'Gateway 范围说明';
      const returnedPath = this.scenario === 'wrong_output_dir'
        ? filePath.replace('outputs/current/', 'outputs/curent/') : filePath;
      return { sessionKey: args.sessionKey, file: { path: returnedPath, workspacePath: returnedPath,
        missing: false, contentEncoding: 'utf8', content,
        hash: this.scenario === 'tampered_file' ? '0'.repeat(64) : createHash('sha256').update(content).digest('hex') } } as T;
    }
    if (method === 'sessions.abort') return { status: 'aborted' } as T;
    throw new Error(`unexpected method ${method}`);
  }
}
