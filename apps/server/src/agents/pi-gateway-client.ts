import { isPrivateOrLocalHost, selectModel, type ModelManifest, type ModelWireApi } from '../../../../packages/protocol/src/model-manifest.js';
import type { EgressLease, EgressReceipt, LeaseApplication } from '../gateway/egress-lease-store.js';

export interface PiGatewayConfig {
  mode: 'bifrost' | 'direct';
  gatewayUrl: string;
  ledgerUrl: string;
  ledgerAdminToken: string;
  /** Bifrost governance token, or the ledger internal token in direct mode. */
  gatewayToken: string;
  /** Provider ID used when qualifying model names in Bifrost mode (defaults to 'opencode-go'). */
  providerId?: string;
  /** Preferred OpenAI-compatible wire API for Pi/chat requests. */
  wireApi?: ModelWireApi;
  fetchImpl?: typeof fetch;
}

export interface PiGatewayLease {
  id: string;
  token: string;
  budgetUsd: number;
  requestReserveUsd: number;
  inferenceUrl: string;
  chatCompletionsUrl: string;
  inferenceToken: string;
  inferenceModel: string;
  leaseHeader: 'x-bf-eh-x-crewos-lease' | 'x-crewos-lease';
}

const amount = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const count = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;

function rootUrl(value: string): string {
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw new Error('PI_GATEWAY_CONFIG_INVALID'); }
  if (parsed.protocol !== 'http:' || !isPrivateOrLocalHost(parsed.hostname) || !parsed.port
    || parsed.pathname !== '/' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('PI_GATEWAY_CONFIG_INVALID');
  }
  return parsed.origin;
}

export function validatePiGatewayConfig(config: PiGatewayConfig): PiGatewayConfig {
  if (!config || !['bifrost', 'direct'].includes(config.mode) || !config.gatewayUrl || !config.ledgerUrl
    || !config.gatewayToken || !config.ledgerAdminToken || config.gatewayToken === config.ledgerAdminToken
    || config.gatewayToken.length < 24 || config.ledgerAdminToken.length < 24
    || (config.providerId !== undefined && !/^[a-z][a-z0-9-]*$/.test(config.providerId))
    || (config.wireApi !== undefined && !['responses', 'chat_completions'].includes(config.wireApi))) {
    throw new Error('PI_GATEWAY_CONFIG_INVALID');
  }
  return { ...config, gatewayUrl: rootUrl(config.gatewayUrl), ledgerUrl: rootUrl(config.ledgerUrl) };
}

export function piGatewayConfigFromEnv(env: NodeJS.ProcessEnv, manifest?: ModelManifest): PiGatewayConfig {
  const defaultSel = manifest ? selectModel(manifest, { purpose: 'chat' }) : undefined;
  const manifestProvider = manifest && defaultSel ? manifest.providers[defaultSel.providerId] : undefined;
  const inferredProvider = env.MODEL_PROVIDER_ID?.trim()
    || defaultSel?.providerId
    || (env.MODEL_BASE_URL?.trim()
      ? (env.MODEL_BASE_URL.includes('opencode.ai') ? 'opencode-go' : 'custom')
      : 'opencode-go');
  const wireApi = (env.MODEL_WIRE_API?.trim() as ModelWireApi | undefined)
    ?? manifestProvider?.wireApi
    ?? (inferredProvider === 'opencode-go' ? 'responses' : 'chat_completions');

  const explicitMode = env.CREWOS_PI_GATEWAY_MODE?.trim();
  const useDirect = explicitMode === 'direct'
    || (!explicitMode && !env.BIFROST_SETUP_TOKEN && Boolean(env.CREWOS_PI_LEDGER_URL && env.CREWOS_EGRESS_INTERNAL_TOKEN && env.CREWOS_EGRESS_ADMIN_TOKEN));

  if (useDirect) {
    const ledgerUrl = env.CREWOS_PI_LEDGER_URL;
    const gatewayUrl = env.CREWOS_PI_GATEWAY_URL || ledgerUrl;
    if (!gatewayUrl || !ledgerUrl || !env.CREWOS_EGRESS_INTERNAL_TOKEN || !env.CREWOS_EGRESS_ADMIN_TOKEN) {
      throw new Error('PI_GATEWAY_CONFIG_MISSING');
    }
    return validatePiGatewayConfig({
      mode: 'direct',
      gatewayUrl,
      ledgerUrl,
      gatewayToken: env.CREWOS_EGRESS_INTERNAL_TOKEN,
      ledgerAdminToken: env.CREWOS_EGRESS_ADMIN_TOKEN,
      providerId: inferredProvider,
      wireApi,
    });
  }

  if (explicitMode && explicitMode !== 'bifrost') throw new Error('PI_GATEWAY_CONFIG_INVALID');
  if (!env.CREWOS_PI_GATEWAY_URL || !env.CREWOS_PI_LEDGER_URL
    || !env.BIFROST_SETUP_TOKEN || !env.CREWOS_EGRESS_ADMIN_TOKEN) {
    throw new Error('PI_GATEWAY_CONFIG_MISSING');
  }
  return validatePiGatewayConfig({
    mode: 'bifrost',
    gatewayUrl: env.CREWOS_PI_GATEWAY_URL,
    ledgerUrl: env.CREWOS_PI_LEDGER_URL,
    gatewayToken: env.BIFROST_SETUP_TOKEN,
    ledgerAdminToken: env.CREWOS_EGRESS_ADMIN_TOKEN,
    providerId: inferredProvider,
    wireApi,
  });
}

async function json<T>(response: Response, code: string): Promise<T> {
  if (!response.ok) { await response.body?.cancel(); throw new Error(code); }
  try { return await response.json() as T; } catch { throw new Error(code); }
}

export class PiGatewayClient {
  readonly config: PiGatewayConfig;
  constructor(config: PiGatewayConfig) { this.config = validatePiGatewayConfig(config); }
  private get fetcher(): typeof fetch { return this.config.fetchImpl ?? fetch; }

  async preflight(): Promise<void> {
    const health = await this.fetcher(`${this.config.gatewayUrl}/health`, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (!health.ok) throw new Error('PI_GATEWAY_UNAVAILABLE');
    await health.body?.cancel();
    const durability = await json<{ journalMode: string; synchronous: number }>(await this.fetcher(
      `${this.config.ledgerUrl}/admin/durability`, { redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { 'x-crewos-admin-token': this.config.ledgerAdminToken } }), 'PI_LEDGER_UNAVAILABLE');
    if (durability.journalMode !== 'wal' || durability.synchronous !== 2) throw new Error('PI_LEDGER_DURABILITY_INVALID');
  }

  async createLease(application: LeaseApplication, options?: { providerId?: string }): Promise<PiGatewayLease> {
    const issued = await json<EgressLease & { token: string }>(await this.fetcher(
      `${this.config.ledgerUrl}/admin/leases`, { method: 'POST', redirect: 'error',
        headers: { 'x-crewos-admin-token': this.config.ledgerAdminToken, 'content-type': 'application/json' },
        body: JSON.stringify(application), signal: AbortSignal.timeout(5000) }), 'PI_LEDGER_LEASE_FAILED');
    if (!/^[a-f0-9-]{36}$/.test(issued.id) || !/^[a-f0-9]{64}$/.test(issued.token)
      || !amount(issued.budgetUsd) || !amount(issued.requestReserveUsd)
      || !Number.isSafeInteger(issued.expiresAt) || issued.expiresAt <= Date.now()
      || issued.spentUsd !== 0 || issued.lockedReason !== null
      || issued.projectId !== application.projectId || issued.nodeId !== application.nodeId
      || issued.attemptId !== application.attemptId || issued.callerType !== application.callerType
      || issued.maxRequests !== application.maxRequests || issued.maxOutputTokens !== application.maxOutputTokens
      || issued.maxRequestBytes !== application.maxRequestBytes
      || JSON.stringify(issued.allowedModels) !== JSON.stringify(application.allowedModels)) {
      throw new Error('PI_LEDGER_LEASE_INVALID');
    }
    const providerId = options?.providerId ?? this.config.providerId ?? 'opencode-go';
    const modelId = application.allowedModels[0]!;
    let inferenceToken = this.config.gatewayToken;
    if (this.config.mode === 'bifrost') {
      const response = await json<Record<string, unknown>>(await this.fetcher(
        `${this.config.gatewayUrl}/api/governance/virtual-keys`, { method: 'POST', redirect: 'error',
          headers: { 'x-bifrost-setup-token': this.config.gatewayToken, 'content-type': 'application/json' },
          body: JSON.stringify({ name: `${application.callerType}-${issued.id}`,
            provider_configs: [{ provider: providerId, allowed_models: [...application.allowedModels], key_ids: ['*'] }],
            is_active: true, expires_at: new Date(Math.min(issued.expiresAt, Date.now() + 1800_000)).toISOString() }),
          signal: AbortSignal.timeout(5000) }), 'PI_GATEWAY_KEY_FAILED');
      const key = response.virtual_key ?? response.virtualKey ?? response;
      const value = key && typeof key === 'object' ? (key as Record<string, unknown>).value
        ?? (key as Record<string, unknown>).key : undefined;
      if (typeof value !== 'string' || value.length < 16) throw new Error('PI_GATEWAY_KEY_INVALID');
      inferenceToken = value;
    }
    return { id: issued.id, token: issued.token, budgetUsd: issued.budgetUsd,
      requestReserveUsd: issued.requestReserveUsd,
      inferenceUrl: `${this.config.gatewayUrl}/v1/responses`,
      chatCompletionsUrl: `${this.config.gatewayUrl}/v1/chat/completions`,
      inferenceToken,
      inferenceModel: this.config.mode === 'bifrost' ? `${providerId}/${modelId}` : modelId,
      leaseHeader: this.config.mode === 'bifrost' ? 'x-bf-eh-x-crewos-lease' : 'x-crewos-lease' };
  }

  async receipts(leaseId: string, expected?: Pick<LeaseApplication, 'callerType' | 'projectId' | 'nodeId' | 'attemptId'>): Promise<EgressReceipt[]> {
    return (await this.leaseWithReceipts(leaseId, expected)).receipts;
  }

  async leaseWithReceipts(leaseId: string, expected?: Pick<LeaseApplication, 'callerType' | 'projectId' | 'nodeId' | 'attemptId'>):
    Promise<EgressLease & { receipts: EgressReceipt[] }> {
    if (!/^[a-f0-9-]{36}$/.test(leaseId)) throw new Error('PI_LEDGER_LEASE_INVALID');
    const state = await json<EgressLease & { receipts: EgressReceipt[] }>(await this.fetcher(
      `${this.config.ledgerUrl}/admin/leases/${leaseId}`, { redirect: 'error', signal: AbortSignal.timeout(5000),
        headers: { 'x-crewos-admin-token': this.config.ledgerAdminToken } }), 'PI_LEDGER_QUERY_FAILED');
    if (state.id !== leaseId || expected && (state.projectId !== expected.projectId
      || state.nodeId !== expected.nodeId || state.attemptId !== expected.attemptId || state.callerType !== expected.callerType)
      || !Array.isArray(state.receipts) || state.receipts.length > (expected?.callerType === 'eval' ? 50 : 24)) {
      throw new Error('PI_LEDGER_RECEIPTS_INVALID');
    }
    for (const [index, row] of state.receipts.entries()) {
      if (row.leaseId !== leaseId || row.ordinal !== index + 1 || !/^[a-f0-9-]{36}$/.test(row.requestId)
        || !['started', 'completed', 'unknown'].includes(row.status) || ![0, 1].includes(row.dispatched)
        || row.status === 'completed' && (!amount(row.costUsd) || !count(row.inputTokens)
          || !count(row.outputTokens) || !count(row.cacheReadTokens)
          || row.cacheReadTokens > row.inputTokens || !/^[a-f0-9]{64}$/.test(row.rawSha256 ?? ''))) {
        throw new Error('PI_LEDGER_RECEIPTS_INVALID');
      }
    }
    if (!amount(state.spentUsd)
      || Math.abs(state.spentUsd - state.receipts.reduce((sum, row) =>
        sum + (row.status === 'completed' ? row.costUsd! : 0), 0)) > 1e-9) {
      throw new Error('PI_LEDGER_RECEIPTS_INVALID');
    }
    return state;
  }

  async cancelLease(leaseId: string): Promise<void> {
    if (!/^[a-f0-9-]{36}$/.test(leaseId)) throw new Error('PI_LEDGER_LEASE_INVALID');
    const response = await this.fetcher(`${this.config.ledgerUrl}/admin/leases/${leaseId}/cancel`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'x-crewos-admin-token': this.config.ledgerAdminToken },
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error('PI_LEDGER_CANCEL_FAILED');
  }
}
