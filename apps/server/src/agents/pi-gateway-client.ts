import type { EgressLease, EgressReceipt, LeaseApplication } from '../gateway/egress-lease-store.js';

export interface PiGatewayConfig {
  mode: 'bifrost' | 'direct';
  gatewayUrl: string;
  ledgerUrl: string;
  ledgerAdminToken: string;
  /** Bifrost governance token, or the ledger internal token in a local test. */
  gatewayToken: string;
  fetchImpl?: typeof fetch;
}

export interface PiGatewayLease {
  id: string;
  token: string;
  budgetUsd: number;
  requestReserveUsd: number;
  inferenceUrl: string;
  inferenceToken: string;
  inferenceModel: string;
  leaseHeader: 'x-bf-eh-x-crewos-lease' | 'x-crewos-lease';
}

const privateHost = (host: string): boolean => host === 'gateway' || host === 'model-ledger-egress'
  || host === '127.0.0.1' || host === 'localhost'
  || /^10\.(?:\d{1,3}\.){2}\d{1,3}$/.test(host)
  || /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)
  || /^172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host);
const amount = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const count = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;

function rootUrl(value: string): string {
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw new Error('PI_GATEWAY_CONFIG_INVALID'); }
  if (parsed.protocol !== 'http:' || !privateHost(parsed.hostname) || !parsed.port
    || parsed.pathname !== '/' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('PI_GATEWAY_CONFIG_INVALID');
  }
  return parsed.origin;
}

export function validatePiGatewayConfig(config: PiGatewayConfig): PiGatewayConfig {
  if (!config || !['bifrost', 'direct'].includes(config.mode) || !config.gatewayUrl || !config.ledgerUrl
    || !config.gatewayToken || !config.ledgerAdminToken || config.gatewayToken === config.ledgerAdminToken
    || config.gatewayToken.length < 24 || config.ledgerAdminToken.length < 24) {
    throw new Error('PI_GATEWAY_CONFIG_INVALID');
  }
  return { ...config, gatewayUrl: rootUrl(config.gatewayUrl), ledgerUrl: rootUrl(config.ledgerUrl) };
}

export function piGatewayConfigFromEnv(env: NodeJS.ProcessEnv): PiGatewayConfig {
  if (!env.CREWOS_PI_GATEWAY_URL || !env.CREWOS_PI_LEDGER_URL
    || !env.BIFROST_SETUP_TOKEN || !env.CREWOS_EGRESS_ADMIN_TOKEN) {
    throw new Error('PI_GATEWAY_CONFIG_MISSING');
  }
  return validatePiGatewayConfig({ mode: 'bifrost', gatewayUrl: env.CREWOS_PI_GATEWAY_URL,
    ledgerUrl: env.CREWOS_PI_LEDGER_URL, gatewayToken: env.BIFROST_SETUP_TOKEN,
    ledgerAdminToken: env.CREWOS_EGRESS_ADMIN_TOKEN });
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

  async createLease(application: LeaseApplication): Promise<PiGatewayLease> {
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
    let inferenceToken = this.config.gatewayToken;
    if (this.config.mode === 'bifrost') {
      const response = await json<Record<string, unknown>>(await this.fetcher(
        `${this.config.gatewayUrl}/api/governance/virtual-keys`, { method: 'POST', redirect: 'error',
          headers: { 'x-bifrost-setup-token': this.config.gatewayToken, 'content-type': 'application/json' },
          body: JSON.stringify({ name: `${application.callerType}-${issued.id}`,
            provider_configs: [{ provider: 'opencode-go', allowed_models: ['gpt-6-luna'], key_ids: ['*'] }],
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
      inferenceUrl: `${this.config.gatewayUrl}/v1/responses`, inferenceToken,
      inferenceModel: this.config.mode === 'bifrost' ? 'opencode-go/gpt-6-luna' : 'gpt-6-luna',
      leaseHeader: this.config.mode === 'bifrost' ? 'x-bf-eh-x-crewos-lease' : 'x-crewos-lease' };
  }

  async receipts(leaseId: string, expected?: Pick<LeaseApplication, 'callerType' | 'projectId' | 'nodeId' | 'attemptId'>): Promise<EgressReceipt[]> {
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
    return state.receipts;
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
