import { readFile } from 'node:fs/promises';

export type ModelPurpose = 'chat' | 'coding' | 'critic' | 'vision' | 'embedding' | 'image' | 'video';
export type ModelWireApi = 'responses' | 'chat_completions';
export type CostReceiptSource = 'provider_response' | 'configured_rate' | 'unpriced_tokens';

export interface ProviderResponseCostReceipt {
  source: 'provider_response';
  path: string;
  currency: 'USD';
}
export interface ConfiguredRateCostReceipt {
  source: 'configured_rate';
  currency: 'USD';
  inputPerMillion: number;
  outputPerMillion: number;
  cacheReadPerMillion?: number;
}
export interface UnpricedTokensCostReceipt {
  source: 'unpriced_tokens';
  currency: 'USD';
}
export type CostReceipt = ProviderResponseCostReceipt | ConfiguredRateCostReceipt | UnpricedTokensCostReceipt;

export interface ConfiguredModelRates {
  inputCostPerMillion: number;
  outputCostPerMillion: number;
  cacheReadCostPerMillion?: number;
}

export interface ModelProvider {
  type: 'openai' | 'openai-compatible' | 'anthropic';
  baseUrl: string;
  keyEnv: string;
  wireApi?: ModelWireApi;
  costReceipt?: CostReceipt;
}
export interface ModelEntry {
  purposes: ModelPurpose[];
  displayName?: string;
  fallbacks: string[];
  verified: string;
}
export interface ModelManifest {
  schemaVersion: 1;
  providers: Record<string, ModelProvider>;
  models: Record<string, ModelEntry>;
  routes: Partial<Record<ModelPurpose, string[]>>;
  scenes: Record<string, string[]>;
  roleModels: Record<string, string>;
}
export interface ModelSelection {
  id: string;
  providerId: string;
  modelId: string;
  source: 'scene' | 'role' | 'route';
}

const purposes = new Set<ModelPurpose>(['chat', 'coding', 'critic', 'vision', 'embedding', 'image', 'video']);
const providerTypes = new Set<ModelProvider['type']>(['openai', 'openai-compatible', 'anthropic']);
const wireApis = new Set<ModelWireApi>(['responses', 'chat_completions']);
const identifier = /^[a-z][a-z0-9-]*$/;
const envName = /^[A-Z][A-Z0-9_]*$/;
const modelNamePattern = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
const costPathPattern = /^usage(?:\.[a-z][a-z0-9_]*){1,3}$/;

export function isValidModelName(value: unknown): value is string {
  return typeof value === 'string' && modelNamePattern.test(value);
}

export function isLocalLoopbackOrHostUrl(value: string): boolean {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password || url.search || url.hash) return false;
  const host = url.hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
    || host === 'host.docker.internal' || host === 'host.lima.internal';
}

export function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
    || host === 'host.docker.internal' || host === 'host.lima.internal'
    || host === 'gateway' || host === 'model-ledger-egress'
    || /^10\.(?:\d{1,3}\.){2}\d{1,3}$/.test(host)
    || /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)
    || /^172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** Allows any valid HTTPS URL, or HTTP URL targeting loopback / container host / RFC1918 LAN. */
export function isAllowedModelBaseUrl(value: unknown, allowAnyHttp = false): value is string {
  if (typeof value !== 'string' || !value.trim()) return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.username || url.password || url.search || url.hash) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return allowAnyHttp || isPrivateOrLocalHost(url.hostname);
  return false;
}

/** Joins an OpenAI-compatible base URL with `/v1/responses` or `/v1/chat/completions` without duplicating `/v1`. */
export function resolveOpenAiEndpoint(baseUrl: string, route: '/v1/responses' | '/v1/chat/completions'): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  const suffix = route.slice(3); // '/responses' | '/chat/completions'
  if (/\/v\d+(?:[a-z0-9._-]*)?$/i.test(trimmed)) {
    return `${trimmed}${suffix}`;
  }
  return `${trimmed}${route}`;
}

/** Strips trailing `/v1` when a gateway (e.g. Bifrost) appends `/v1/*` itself. */
export function stripTrailingVersionSegment(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  return trimmed.endsWith('/v1') ? trimmed.slice(0, -3) : trimmed;
}

export function configuredRatesFromEnv(env: NodeJS.ProcessEnv = process.env): ConfiguredModelRates | undefined {
  const rawInput = env.MODEL_INPUT_COST_PER_MILLION?.trim();
  const rawOutput = env.MODEL_OUTPUT_COST_PER_MILLION?.trim();
  if (!rawInput && !rawOutput) return undefined;
  if (!rawInput || !rawOutput) throw new Error('INVALID_MODEL_RATES: both MODEL_INPUT_COST_PER_MILLION and MODEL_OUTPUT_COST_PER_MILLION are required');
  const inputCostPerMillion = Number(rawInput);
  const outputCostPerMillion = Number(rawOutput);
  const rawCache = env.MODEL_CACHE_READ_COST_PER_MILLION?.trim();
  const cacheReadCostPerMillion = rawCache ? Number(rawCache) : undefined;
  if (!Number.isFinite(inputCostPerMillion) || inputCostPerMillion < 0
    || !Number.isFinite(outputCostPerMillion) || outputCostPerMillion < 0
    || (cacheReadCostPerMillion !== undefined && (!Number.isFinite(cacheReadCostPerMillion) || cacheReadCostPerMillion < 0))) {
    throw new Error('INVALID_MODEL_RATES: model cost rates must be non-negative finite numbers');
  }
  return {
    inputCostPerMillion,
    outputCostPerMillion,
    ...(cacheReadCostPerMillion !== undefined ? { cacheReadCostPerMillion } : {}),
  };
}

function requireManifest(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`INVALID_MODEL_MANIFEST: ${message}`);
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function entries(value: unknown, name: string): [string, unknown][] {
  requireManifest(record(value) && Object.keys(value).length > 0, `${name} must be a nonempty object`);
  return Object.entries(value);
}
function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], name: string): void {
  requireManifest(Object.keys(value).every((key) => allowed.includes(key)), `${name} has unsupported fields`);
}
function modelReferences(value: unknown, name: string, models: Record<string, ModelEntry>): string[] {
  requireManifest(Array.isArray(value) && value.length > 0, `${name} must be a nonempty list`);
  const refs = value as unknown[];
  requireManifest(refs.every((ref) => typeof ref === 'string' && Object.hasOwn(models, ref)), `${name} references an unknown model`);
  requireManifest(new Set(refs).size === refs.length, `${name} has duplicate models`);
  return refs as string[];
}
function nonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function validateCostReceipt(raw: unknown, providerId: string): void {
  requireManifest(record(raw), `invalid costReceipt for ${providerId}`);
  const source = raw.source;
  if (source === 'provider_response') {
    onlyKeys(raw, ['source', 'path', 'currency'], `costReceipt for ${providerId}`);
    requireManifest(typeof raw.path === 'string' && costPathPattern.test(raw.path) && raw.currency === 'USD',
      `invalid provider_response costReceipt for ${providerId}`);
    return;
  }
  if (source === 'configured_rate') {
    onlyKeys(raw, ['source', 'currency', 'inputPerMillion', 'outputPerMillion', 'cacheReadPerMillion'],
      `costReceipt for ${providerId}`);
    requireManifest(raw.currency === 'USD' && nonNegativeNumber(raw.inputPerMillion)
      && nonNegativeNumber(raw.outputPerMillion)
      && (raw.cacheReadPerMillion === undefined || nonNegativeNumber(raw.cacheReadPerMillion)),
    `invalid configured_rate costReceipt for ${providerId}`);
    return;
  }
  if (source === 'unpriced_tokens') {
    onlyKeys(raw, ['source', 'currency'], `costReceipt for ${providerId}`);
    requireManifest(raw.currency === 'USD', `invalid unpriced_tokens costReceipt for ${providerId}`);
    return;
  }
  requireManifest(false, `unsupported costReceipt source for ${providerId}`);
}

export function validateModelManifest(value: unknown): ModelManifest {
  requireManifest(record(value) && value.schemaVersion === 1, 'schemaVersion must be 1');
  onlyKeys(value, ['schemaVersion', 'providers', 'models', 'routes', 'scenes', 'roleModels'], 'manifest');
  requireManifest(record(value.providers) && record(value.models), 'providers and models are required');
  const providers = value.providers;
  const models = value.models;
  for (const [id, raw] of entries(providers, 'providers')) {
    requireManifest(identifier.test(id) && record(raw), `invalid provider ${id}`);
    onlyKeys(raw, ['type', 'baseUrl', 'keyEnv', 'wireApi', 'costReceipt'], `provider ${id}`);
    requireManifest(typeof raw.type === 'string' && providerTypes.has(raw.type as ModelProvider['type']),
      `invalid provider type for ${id}`);
    requireManifest(isAllowedModelBaseUrl(raw.baseUrl), `invalid baseUrl for ${id}`);
    requireManifest(typeof raw.keyEnv === 'string' && envName.test(raw.keyEnv), `invalid keyEnv for ${id}`);
    if (raw.wireApi !== undefined) {
      requireManifest(typeof raw.wireApi === 'string' && wireApis.has(raw.wireApi as ModelWireApi),
        `invalid wireApi for ${id}`);
    }
    if (raw.costReceipt !== undefined) validateCostReceipt(raw.costReceipt, id);
  }
  for (const [id, raw] of entries(models, 'models')) {
    requireManifest(typeof id === 'string' && id.includes('/') && record(raw), `invalid model ${id}`);
    onlyKeys(raw, ['purposes', 'displayName', 'fallbacks', 'verified'], `model ${id}`);
    const slash = id.indexOf('/');
    const providerId = id.slice(0, slash);
    const modelName = id.slice(slash + 1);
    requireManifest(providerId !== '' && Object.hasOwn(providers, providerId)
      && isValidModelName(modelName), `model ${id} has unknown provider or invalid name`);
    requireManifest(Array.isArray(raw.purposes) && raw.purposes.length > 0
      && raw.purposes.every((purpose) => purposes.has(purpose as ModelPurpose))
      && new Set(raw.purposes).size === raw.purposes.length, `invalid purposes for ${id}`);
    requireManifest(Array.isArray(raw.fallbacks), `fallbacks required for ${id}`);
    requireManifest(typeof raw.verified === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.verified)
      && !Number.isNaN(Date.parse(raw.verified))
      && new Date(raw.verified).toISOString().slice(0, 10) === raw.verified, `invalid verified date for ${id}`);
    if (raw.displayName !== undefined) requireManifest(typeof raw.displayName === 'string' && raw.displayName.trim().length > 0,
      `invalid displayName for ${id}`);
  }
  const typedModels = models as Record<string, ModelEntry>;
  for (const [id, model] of Object.entries(typedModels)) {
    const fallbacks = model.fallbacks;
    requireManifest(fallbacks.every((target) => typeof target === 'string' && Object.hasOwn(models, target)
      && target !== id), `invalid fallback for ${id}`);
    requireManifest(new Set(fallbacks).size === fallbacks.length, `duplicate fallback for ${id}`);
    for (const target of fallbacks) {
      requireManifest(model.purposes.length === typedModels[target]!.purposes.length
        && model.purposes.every((purpose) => typedModels[target]!.purposes.includes(purpose)),
      `fallback ${target} differs in purpose from ${id}`);
    }
  }
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (id: string): void => {
    requireManifest(!visiting.has(id), `fallback cycle at ${id}`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const fallback of typedModels[id]!.fallbacks) visit(fallback);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of Object.keys(models)) visit(id);
  requireManifest(record(value.routes), 'routes are required');
  for (const [purpose, refs] of entries(value.routes, 'routes')) {
    requireManifest(purposes.has(purpose as ModelPurpose), `invalid route purpose ${purpose}`);
    for (const id of modelReferences(refs, `route ${purpose}`, typedModels)) {
      requireManifest(typedModels[id]!.purposes.includes(purpose as ModelPurpose), `route ${purpose} uses wrong-purpose model ${id}`);
    }
  }
  requireManifest(record(value.scenes), 'scenes are required');
  for (const [scene, refs] of entries(value.scenes, 'scenes')) {
    requireManifest(identifier.test(scene), `invalid scene ${scene}`);
    modelReferences(refs, `scene ${scene}`, typedModels);
  }
  requireManifest(record(value.roleModels), 'roleModels are required');
  for (const [role, id] of Object.entries(value.roleModels)) {
    requireManifest(identifier.test(role) && typeof id === 'string' && Object.hasOwn(models, id),
      `role ${role} references an unknown model`);
    requireManifest(typedModels[id]!.purposes.some((p) => p === 'chat' || p === 'coding' || p === 'critic' || p === 'vision'),
      `role ${role} must use a chat/coding/critic/vision model`);
  }
  return value as unknown as ModelManifest;
}

export async function loadModelManifest(file: string): Promise<ModelManifest> {
  return validateModelManifest(JSON.parse(await readFile(file, 'utf8')) as unknown);
}

const chatFallbackPurposes = new Set<ModelPurpose>(['coding', 'critic', 'vision']);

export function selectModel(manifest: ModelManifest, input: { purpose: ModelPurpose; role?: string; scene?: string }): ModelSelection {
  const sceneRefs = input.scene === undefined ? undefined : manifest.scenes[input.scene];
  if (input.scene !== undefined) requireManifest(sceneRefs !== undefined, `unknown scene ${input.scene}`);
  const supportsPurpose = (id: string, purpose: ModelPurpose): boolean => {
    const entry = manifest.models[id];
    if (!entry) return false;
    return entry.purposes.includes(purpose)
      || (chatFallbackPurposes.has(purpose) && entry.purposes.includes('chat'));
  };
  const sceneModel = sceneRefs?.find((id) => manifest.models[id]?.purposes.includes(input.purpose))
    ?? (chatFallbackPurposes.has(input.purpose)
      ? sceneRefs?.find((id) => manifest.models[id]?.purposes.includes('chat'))
      : undefined);
  const roleModel = (input.purpose === 'chat' || chatFallbackPurposes.has(input.purpose)) && input.role !== undefined
    ? manifest.roleModels[input.role] : undefined;
  const directRoute = manifest.routes[input.purpose]?.[0];
  const fallbackChatRoute = chatFallbackPurposes.has(input.purpose) ? manifest.routes.chat?.[0] : undefined;
  const routeModel = directRoute ?? fallbackChatRoute;
  const id = sceneModel ?? roleModel ?? routeModel;
  requireManifest(id !== undefined && supportsPurpose(id, input.purpose),
    `no model for purpose ${input.purpose}`);
  const slash = id.indexOf('/');
  return {
    id,
    providerId: id.slice(0, slash),
    modelId: id.slice(slash + 1),
    source: sceneModel ? 'scene' : roleModel ? 'role' : 'route',
  };
}

/**
 * Selects a model for a workflow role/node using manifest rules (scene > role > purpose route > chat route).
 */
export function selectModelForRole(manifest: ModelManifest, input: {
  roleId?: string;
  nodeType?: string;
  visionAccess?: boolean;
  purpose?: ModelPurpose;
  scene?: string;
}): ModelSelection {
  if (input.purpose) {
    return selectModel(manifest, { purpose: input.purpose, role: input.roleId, scene: input.scene });
  }
  if (input.visionAccess && manifest.routes.vision?.length) {
    return selectModel(manifest, { purpose: 'vision', role: input.roleId, scene: input.scene });
  }
  const roleId = input.roleId ?? '';
  if (input.nodeType === 'review' || /(?:^|-)(?:audit|auditor|critic|reviewer|qa)(?:-|$)/i.test(roleId)) {
    return selectModel(manifest, { purpose: 'critic', role: input.roleId, scene: input.scene });
  }
  if (/(?:^|-)(?:builder|coder|engineer|developer)(?:-|$)/i.test(roleId)) {
    return selectModel(manifest, { purpose: 'coding', role: input.roleId, scene: input.scene });
  }
  return selectModel(manifest, { purpose: 'chat', role: input.roleId, scene: input.scene });
}

export interface ResolvedThreeTupleConfig {
  manifest: ModelManifest;
  providerId: string;
  modelId: string;
  baseUrl: string;
  wireApi: ModelWireApi;
  rates?: ConfiguredModelRates;
  fromThreeTupleEnv: boolean;
}

/**
 * Builds an active validated ModelManifest from lightweight 3-tuple env vars
 * (`MODEL_BASE_URL`, `MODEL_API_KEY`, `MODEL_NAME`) plus optional per-purpose overrides
 * (`MODEL_CODING_NAME`, `MODEL_CRITIC_NAME`, `MODEL_VISION_NAME`), or falls back cleanly
 * to the committed `config/models.json` manifest.
 */
export function resolveThreeTupleModelConfig(
  env: NodeJS.ProcessEnv = process.env,
  fallbackManifest?: ModelManifest,
): ResolvedThreeTupleConfig {
  const rawBaseUrl = env.MODEL_BASE_URL?.trim();
  const rawModelName = env.MODEL_NAME?.trim();
  const rawCoding = env.MODEL_CODING_NAME?.trim();
  const rawCritic = env.MODEL_CRITIC_NAME?.trim();
  const rawVision = env.MODEL_VISION_NAME?.trim();
  const rawWireApi = env.MODEL_WIRE_API?.trim();
  const rates = configuredRatesFromEnv(env);

  if (rawWireApi && !wireApis.has(rawWireApi as ModelWireApi)) {
    throw new Error(`INVALID_MODEL_MANIFEST: unsupported MODEL_WIRE_API ${rawWireApi}`);
  }

  const hasThreeTuple = Boolean(rawBaseUrl || rawModelName);
  if (!hasThreeTuple && fallbackManifest) {
    const manifest = structuredClone(validateModelManifest(fallbackManifest));
    const defaultSel = selectModel(manifest, { purpose: 'chat' });
    const provider = manifest.providers[defaultSel.providerId]!;
    const ensureOverrideModel = (name: string, purpose: ModelPurpose): string => {
      const fq = name.includes('/') && Object.hasOwn(manifest.providers, name.slice(0, name.indexOf('/')))
        ? name
        : `${defaultSel.providerId}/${name}`;
      if (!manifest.models[fq]) {
        manifest.models[fq] = {
          purposes: ['chat', purpose],
          fallbacks: [],
          verified: new Date().toISOString().slice(0, 10),
        };
      } else if (!manifest.models[fq]!.purposes.includes(purpose)) {
        manifest.models[fq]!.purposes = [...manifest.models[fq]!.purposes, purpose];
      }
      return fq;
    };
    if (rawCoding) {
      const id = ensureOverrideModel(rawCoding, 'coding');
      manifest.routes.coding = [id];
      manifest.roleModels['fullstack-builder'] = id;
    }
    if (rawCritic) {
      const id = ensureOverrideModel(rawCritic, 'critic');
      manifest.routes.critic = [id];
      manifest.roleModels['qa-security-auditor'] = id;
    }
    if (rawVision) {
      const id = ensureOverrideModel(rawVision, 'vision');
      manifest.routes.vision = [id];
    }
    const validated = validateModelManifest(manifest);
    const wireApi: ModelWireApi = (rawWireApi as ModelWireApi | undefined)
      ?? provider.wireApi
      ?? (defaultSel.providerId === 'opencode-go' ? 'responses' : 'chat_completions');
    return {
      manifest: validated,
      providerId: defaultSel.providerId,
      modelId: defaultSel.modelId,
      baseUrl: provider.baseUrl,
      wireApi,
      rates,
      fromThreeTupleEnv: false,
    };
  }

  const fallbackDefault = fallbackManifest ? selectModel(validateModelManifest(fallbackManifest), { purpose: 'chat' }) : undefined;
  const fallbackProvider = fallbackManifest && fallbackDefault ? fallbackManifest.providers[fallbackDefault.providerId] : undefined;
  const baseUrl = rawBaseUrl || fallbackProvider?.baseUrl;
  const modelId = rawModelName || fallbackDefault?.modelId;
  requireManifest(isAllowedModelBaseUrl(baseUrl), 'MODEL_BASE_URL must be a valid https:// or local/LAN http:// URL');
  requireManifest(isValidModelName(modelId), 'MODEL_NAME must be a valid nonempty model identifier');

  const parsedUrl = new URL(baseUrl);
  const inferredProvider = parsedUrl.hostname === 'opencode.ai' ? 'opencode-go' : 'custom';
  const providerId = env.MODEL_PROVIDER_ID?.trim() || inferredProvider;
  requireManifest(identifier.test(providerId), `invalid MODEL_PROVIDER_ID ${providerId}`);

  const wireApi: ModelWireApi = (rawWireApi as ModelWireApi | undefined)
    ?? (providerId === 'opencode-go' ? 'responses' : 'chat_completions');

  const costReceipt: CostReceipt = providerId === 'opencode-go'
    ? { source: 'provider_response', path: 'usage.opencode.list_cost', currency: 'USD' }
    : rates
      ? {
        source: 'configured_rate',
        currency: 'USD',
        inputPerMillion: rates.inputCostPerMillion,
        outputPerMillion: rates.outputCostPerMillion,
        ...(rates.cacheReadCostPerMillion !== undefined ? { cacheReadPerMillion: rates.cacheReadCostPerMillion } : {}),
      }
      : { source: 'unpriced_tokens', currency: 'USD' };

  const today = new Date().toISOString().slice(0, 10);
  const primaryId = `${providerId}/${modelId}`;
  const models: Record<string, ModelEntry> = {
    [primaryId]: {
      purposes: ['chat', 'coding', 'critic', 'vision'],
      displayName: modelId,
      fallbacks: [],
      verified: today,
    },
  };
  const addOverride = (name: string, purpose: ModelPurpose): string => {
    requireManifest(isValidModelName(name), `invalid override model ${name}`);
    const fq = `${providerId}/${name}`;
    if (!models[fq]) {
      models[fq] = { purposes: ['chat', purpose], displayName: name, fallbacks: [], verified: today };
    } else if (!models[fq]!.purposes.includes(purpose)) {
      models[fq]!.purposes = [...models[fq]!.purposes, purpose];
    }
    return fq;
  };

  const routes: Partial<Record<ModelPurpose, string[]>> = { chat: [primaryId] };
  const roleModels: Record<string, string> = {};

  if (rawCoding) {
    const codingId = addOverride(rawCoding, 'coding');
    routes.coding = [codingId];
    roleModels['fullstack-builder'] = codingId;
  } else {
    roleModels['fullstack-builder'] = primaryId;
  }
  if (rawCritic) {
    const criticId = addOverride(rawCritic, 'critic');
    routes.critic = [criticId];
    roleModels['qa-security-auditor'] = criticId;
  }
  if (rawVision) {
    const visionId = addOverride(rawVision, 'vision');
    routes.vision = [visionId];
  }

  const manifest = validateModelManifest({
    schemaVersion: 1,
    providers: {
      [providerId]: {
        type: 'openai',
        baseUrl,
        keyEnv: providerId === 'opencode-go' && !env.MODEL_API_KEY ? 'OPENCODE_GO_API_KEY' : 'MODEL_API_KEY',
        wireApi,
        costReceipt,
      },
    },
    models,
    routes,
    scenes: { standard: [primaryId] },
    roleModels,
  });

  return {
    manifest,
    providerId,
    modelId,
    baseUrl,
    wireApi,
    rates,
    fromThreeTupleEnv: true,
  };
}
