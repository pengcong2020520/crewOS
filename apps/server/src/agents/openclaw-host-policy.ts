import type { GatewayRpc } from './openclaw-gateway-transport.js';

const fileTools = new Set(['read', 'write', 'edit', 'apply_patch']);
export interface GatewayHostPolicy { hash: string; workspace: string }
type ObjectValue = Record<string, unknown>;
function object(value: unknown): ObjectValue | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : undefined;
}
function nativeRuntimePolicy(value: unknown): boolean {
  const item = object(value);
  if (!item) return false;
  return Object.entries(item).some(([key, child]) => key === 'agentRuntime'
    ? object(child)?.id !== 'openclaw' : Array.isArray(child)
      ? child.some(nativeRuntimePolicy) : nativeRuntimePolicy(child));
}
function fileAllowlist(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && fileTools.has(item));
}

/** Read/write scopes suffice; do not grant operator.admin to override session tools. */
export async function verifyGatewayHostPolicy(gateway: GatewayRpc, agentId: string,
  signal: AbortSignal, expected?: GatewayHostPolicy): Promise<GatewayHostPolicy> {
  signal.throwIfAborted();
  let result: unknown;
  try { result = await gateway.request('config.get', {}, { signal, timeoutMs: 5_000 }); }
  catch { signal.throwIfAborted(); throw new Error('GATEWAY_HOST_POLICY_UNVERIFIED'); }
  const proof = object(result);
  const config = object(proof?.runtimeConfig);
  const agents = object(config?.agents);
  const defaults = object(agents?.defaults);
  const sandbox = object(defaults?.sandbox);
  const docker = object(sandbox?.docker);
  const tools = object(config?.tools);
  const deniedTools = tools?.deny;
  const entries = object(agents?.entries);
  const agent = object(entries?.[agentId]);
  const workspace = agent?.workspace ?? defaults?.workspace;
  const appliedHash = proof?.appliedConfigHash;
  if (proof?.valid !== true || typeof appliedHash !== 'string' || !appliedHash
    || appliedHash !== proof.configRevisionHash || (expected && appliedHash !== expected.hash)
    || sandbox?.mode !== 'all' || sandbox.scope !== 'session' || sandbox.workspaceAccess !== 'none'
    || docker?.network !== 'none' || (docker.binds !== undefined && (!Array.isArray(docker.binds) || docker.binds.length))
    || !fileAllowlist(tools?.allow) || tools?.toolSearch !== false || !Array.isArray(deniedTools)
    || !['skills_read', 'skills_search'].every(name => deniedTools.includes(name)) || object(tools.sessions)?.visibility !== 'self'
    || object(tools.agentToAgent)?.enabled !== false || !agent
    || agent.sandbox !== undefined || agent.tools !== undefined || agent.runtime !== undefined
    || agent.agentRuntime !== undefined || nativeRuntimePolicy(defaults?.models)
    || nativeRuntimePolicy(agent.models) || nativeRuntimePolicy(config?.models) || typeof workspace !== 'string' || !workspace
    || (expected && workspace !== expected.workspace)) throw new Error('GATEWAY_HOST_POLICY_UNVERIFIED');
  return { hash: appliedHash, workspace };
}

const sessionExecutionOverrides = ['sandbox', 'sandboxMode', 'execHost', 'execNode', 'execCwd', 'execSecurity', 'execAsk',
  'nativeRuntimeConsent', 'agentRuntimeOverride', 'agentRuntime', 'runtimeOverride', 'runtimeHost',
  'spawnedCwd', 'spawnedWorkspaceDir', 'workspaceDir', 'projectId', 'pendingWorktree', 'priorWorkspace',
  'toolOverrides', 'workerId', 'environmentId', 'environmentAttachment'];

export function verifyGatewaySessionEntry(value: unknown, sessionKey: string, policy: GatewayHostPolicy,
  expectedId?: string): { sessionId: string; totalTokens: unknown; totalTokensFresh: unknown } {
  const created = object(value);
  const entry = object(created?.entry);
  const communication = object(entry?.communication);
  if (created?.ok !== true || created.key !== sessionKey || created.runStarted !== false
    || typeof created.sessionId !== 'string' || !created.sessionId || !entry
    || entry.sessionId !== created.sessionId || (expectedId && created.sessionId !== expectedId)
    || entry.permissionMode !== 'guarded' || communication?.send !== 'never' || communication.receive !== 'never'
    || entry.sessionRoot !== policy.workspace || object(entry.delivery)?.kind !== 'none'
    || sessionExecutionOverrides.some((key) => entry[key] !== undefined && entry[key] !== null)) {
    throw new Error('GATEWAY_SESSION_POLICY_UNVERIFIED');
  }
  return { sessionId: created.sessionId, totalTokens: entry.totalTokens, totalTokensFresh: entry.totalTokensFresh };
}

export async function verifyGatewaySessionIdle(gateway: GatewayRpc, agentId: string, sessionKey: string,
  sessionId: string, signal: AbortSignal, knownRunId?: string): Promise<void> {
  const result = object(await gateway.request('sessions.list',
    { agentId, search: sessionKey, limit: 2, includeDerivedTitles: false, includeLastMessage: false },
    { signal, timeoutMs: 5_000 }));
  const sessions = result?.sessions;
  if (!Array.isArray(sessions) || sessions.length !== 1) throw new Error('GATEWAY_SESSION_POLICY_UNVERIFIED');
  const session = object(sessions[0]);
  if (!session || session.key !== sessionKey || session.sessionId !== sessionId || session.agentId !== agentId
    || object(session.agentRuntime)?.id !== 'openclaw'
    || typeof session.hasActiveRun !== 'boolean' || !Array.isArray(session.activeRunIds)
    || session.activeRunIds.some((id: unknown) => typeof id !== 'string')) throw new Error('GATEWAY_SESSION_POLICY_UNVERIFIED');
  if (session.hasActiveRun || session.activeRunIds.length) {
    if (!knownRunId || session.activeRunIds.length !== 1 || session.activeRunIds[0] !== knownRunId)
      throw new Error('GATEWAY_OUTCOME_UNKNOWN');
  }
}

export async function verifyGatewaySessionTools(gateway: GatewayRpc, agentId: string,
  sessionKey: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  let result: unknown;
  try { result = await gateway.request('tools.effective', { agentId, sessionKey }, { signal, timeoutMs: 5_000 }); }
  catch { signal.throwIfAborted(); throw new Error('GATEWAY_HOST_POLICY_UNVERIFIED'); }
  const proof = object(result);
  const access = object(proof?.toolAccess);
  const groups = proof?.groups;
  if (proof?.agentId !== agentId || access?.checked !== 'live-session' || !Array.isArray(access.tools)
    || !Array.isArray(groups) || !groups.length) throw new Error('GATEWAY_HOST_POLICY_UNVERIFIED');
  const available = access.tools.filter((item: unknown) => object(item)?.status === 'available');
  const listed = groups.flatMap((group: unknown) => {
    const tools = object(group)?.tools;
    if (!Array.isArray(tools)) throw new Error('GATEWAY_HOST_POLICY_UNVERIFIED');
    return tools;
  });
  if (!available.length || !listed.length || [...available, ...listed].some((item: unknown) => {
    const id = object(item)?.id;
    return typeof id !== 'string' || !fileTools.has(id);
  })) throw new Error('GATEWAY_HOST_POLICY_UNVERIFIED');
}
