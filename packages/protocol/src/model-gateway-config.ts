import { selectModel, validateModelManifest, type ModelManifest } from './model-manifest.js';

export const BIFROST_IMAGE = 'maximhq/bifrost:v2.4.0@sha256:a1c90607dcfd13c1fb2f9476ceb3bb24407a50ade7fdf3e61a59fb42b09e5c57';
export const MODEL_GATEWAY_RELAY_URL = 'http://model-ledger-egress:8081';
export const MODEL_GATEWAY_FILES = ['config.json', 'model-parameters.json', 'pricing.json'] as const;

export interface BifrostArtifacts {
  config: Record<string, unknown>;
  modelParameters: Record<string, unknown>;
  pricing: Record<string, unknown>;
}

function required(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`INVALID_BIFROST_CONFIG: ${message}`);
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function buildBifrostArtifacts(manifestInput: unknown, pricingInput: unknown,
  options: { useLedgerEgress?: boolean } = {}): BifrostArtifacts {
  const manifest: ModelManifest = validateModelManifest(manifestInput);
  const selected = selectModel(manifest, { purpose: 'chat' });
  // The first deployment stays single-provider, single-model and has no fallback.
  required(Object.keys(manifest.providers).length === 1 && Object.keys(manifest.models).length === 1
    && selected.id === 'opencode-go/gpt-6-luna', 'only the reviewed OpenCode Go Luna route is admitted');
  const model = manifest.models[selected.id]!;
  required(model.purposes.length === 1 && model.purposes[0] === 'chat' && model.fallbacks.length === 0
    && Object.keys(manifest.routes).length === 1 && manifest.routes.chat?.length === 1,
  'first deployment permits no fallback or additional purpose');
  const provider = manifest.providers[selected.providerId]!;
  required(object(pricingInput) && Object.keys(pricingInput).length === 1 && object(pricingInput[selected.id]),
    'local pricing must contain exactly the selected model');
  const price = pricingInput[selected.id];
  required(object(price), 'local pricing entry must be an object');
  required(price.provider === selected.providerId && price.base_model === selected.modelId && price.mode === 'responses',
    'local pricing differs from the selected provider/model');
  // Conservative >272K / 12h-cache rates; this table is never the supplier settlement receipt.
  const minimumRates: Readonly<Record<string, number>> = {
    input_cost_per_token: 0.2 / 1_000_000,
    output_cost_per_token: 0.75 / 1_000_000,
    cache_read_input_token_cost: 0.02 / 1_000_000,
    cache_creation_input_token_cost: 0.5 / 1_000_000,
  };
  for (const [field, minimum] of Object.entries(minimumRates)) {
    const rate = price[field];
    required(typeof rate === 'number' && Number.isFinite(rate) && rate >= minimum * (1 - 1e-12),
      `local pricing ${field} is below the reviewed conservative rate`);
  }
  required(Object.keys(price).every((field) => ['provider', 'base_model', 'mode', ...Object.keys(minimumRates)].includes(field)),
    'local pricing has unsupported fields');
  // Bifrost appends /v1/responses itself. The manifest records the client-facing /v1 URL.
  required(provider.baseUrl.endsWith('/v1'), 'OpenCode Go base URL must end at /v1');
  const upstreamBaseUrl = options.useLedgerEgress ? MODEL_GATEWAY_RELAY_URL : provider.baseUrl.slice(0, -3);
  const networkConfig: Record<string, unknown> = { base_url: upstreamBaseUrl, max_retries: 0 };
  if (options.useLedgerEgress) networkConfig.allow_private_network = true;
  const config = {
    $schema: 'https://www.getbifrost.ai/schema',
    source_of_truth: 'config.json',
    client: { drop_excess_requests: false, enable_logging: true, disable_content_logging: true,
      enforce_auth_on_inference: true },
    config_store: { enabled: true, type: 'sqlite', config: { path: '/app/data/config.db' } },
    logs_store: { enabled: true, type: 'sqlite', config: { path: '/app/data/logs.db' } },
    framework: { pricing: { pricing_url: 'file:///app/data/pricing.json',
      model_parameters_url: 'file:///app/data/model-parameters.json', mcp_library_sync_interval: 0 } },
    providers: {
      [selected.providerId]: {
        keys: [{ name: selected.providerId, value: `env.${options.useLedgerEgress ? 'CREWOS_EGRESS_INTERNAL_TOKEN' : provider.keyEnv}`,
          models: [selected.modelId], weight: 1 }],
        network_config: networkConfig,
        custom_provider_config: { base_provider_type: provider.type },
        send_back_raw_response: !options.useLedgerEgress,
      },
    },
    // Attempt-scoped virtual keys are created only after the next PR's ledger gate.
    governance: { virtual_keys: [], routing_rules: [] },
  };
  const modelParameters = { [selected.id]: { provider: selected.providerId, mode: 'chat' } };
  return { config, modelParameters, pricing: pricingInput };
}

export function serializeBifrostArtifacts(artifacts: BifrostArtifacts): Record<(typeof MODEL_GATEWAY_FILES)[number], string> {
  return {
    'config.json': `${JSON.stringify(artifacts.config, null, 2)}\n`,
    'model-parameters.json': `${JSON.stringify(artifacts.modelParameters, null, 2)}\n`,
    'pricing.json': `${JSON.stringify(artifacts.pricing, null, 2)}\n`,
  };
}
