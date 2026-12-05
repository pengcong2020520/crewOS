import { readFile } from 'node:fs/promises';

export type ModelPurpose = 'chat' | 'embedding' | 'image' | 'video';
export interface CostReceipt {
  source: 'provider_response';
  path: string;
  currency: 'USD';
}
export interface ModelProvider {
  type: string;
  baseUrl: string;
  keyEnv: string;
  costReceipt: CostReceipt;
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

// Admission is deliberately closed: a cost field name alone is not proof that a provider supplies it.
// A new provider needs a reviewed receipt contract and separate evidence before it can enter the manifest.
const auditedReceipts: Readonly<Record<string, { type: string; baseUrl: string; keyEnv: string; receipt: CostReceipt }>> = {
  'opencode-go': {
    type: 'openai',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    keyEnv: 'OPENCODE_GO_API_KEY',
    receipt: { source: 'provider_response', path: 'usage.opencode.list_cost', currency: 'USD' },
  },
};
const purposes = new Set<ModelPurpose>(['chat', 'embedding', 'image', 'video']);
const identifier = /^[a-z][a-z0-9-]*$/;
const envName = /^[A-Z][A-Z0-9_]*$/;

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

export function validateModelManifest(value: unknown): ModelManifest {
  requireManifest(record(value) && value.schemaVersion === 1, 'schemaVersion must be 1');
  onlyKeys(value, ['schemaVersion', 'providers', 'models', 'routes', 'scenes', 'roleModels'], 'manifest');
  requireManifest(record(value.providers) && record(value.models), 'providers and models are required');
  const providers = value.providers;
  const models = value.models;
  for (const [id, raw] of entries(providers, 'providers')) {
    requireManifest(identifier.test(id) && record(raw), `invalid provider ${id}`);
    const contract = auditedReceipts[id];
    requireManifest(contract !== undefined, `provider ${id} has no audited cost receipt`);
    onlyKeys(raw, ['type', 'baseUrl', 'keyEnv', 'costReceipt'], `provider ${id}`);
    requireManifest(raw.type === contract.type && raw.baseUrl === contract.baseUrl,
      `provider ${id} differs from its audited endpoint`);
    requireManifest(raw.keyEnv === contract.keyEnv && envName.test(contract.keyEnv), `invalid keyEnv for ${id}`);
    requireManifest(record(raw.costReceipt) && raw.costReceipt.source === contract.receipt.source
      && raw.costReceipt.path === contract.receipt.path && raw.costReceipt.currency === contract.receipt.currency,
    `provider ${id} has no audited cost receipt`);
    onlyKeys(raw.costReceipt, ['source', 'path', 'currency'], `costReceipt for ${id}`);
  }
  for (const [id, raw] of entries(models, 'models')) {
    requireManifest(typeof id === 'string' && id.includes('/') && record(raw), `invalid model ${id}`);
    onlyKeys(raw, ['purposes', 'displayName', 'fallbacks', 'verified'], `model ${id}`);
    const [providerId, ...modelName] = id.split('/');
    requireManifest(providerId !== undefined && Object.hasOwn(providers, providerId)
      && modelName.length > 0 && modelName.every((part) => part.length > 0), `model ${id} has unknown provider or empty name`);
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
    requireManifest(typedModels[id]!.purposes.includes('chat'), `role ${role} must use a chat model`);
  }
  return value as unknown as ModelManifest;
}

export async function loadModelManifest(file: string): Promise<ModelManifest> {
  return validateModelManifest(JSON.parse(await readFile(file, 'utf8')) as unknown);
}

export function selectModel(manifest: ModelManifest, input: { purpose: ModelPurpose; role?: string; scene?: string }): ModelSelection {
  const sceneRefs = input.scene === undefined ? undefined : manifest.scenes[input.scene];
  if (input.scene !== undefined) requireManifest(sceneRefs !== undefined, `unknown scene ${input.scene}`);
  const sceneModel = sceneRefs?.find((id) => manifest.models[id]?.purposes.includes(input.purpose));
  const roleModel = input.purpose === 'chat' && input.role !== undefined ? manifest.roleModels[input.role] : undefined;
  const routeModel = manifest.routes[input.purpose]?.[0];
  const id = sceneModel ?? roleModel ?? routeModel;
  requireManifest(id !== undefined && manifest.models[id]?.purposes.includes(input.purpose),
    `no model for purpose ${input.purpose}`);
  const slash = id.indexOf('/');
  return { id, providerId: id.slice(0, slash), modelId: id.slice(slash + 1),
    source: sceneModel ? 'scene' : roleModel ? 'role' : 'route' };
}
