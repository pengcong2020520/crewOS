import { selectModel, stripTrailingVersionSegment, validateModelManifest, type ModelManifest } from './model-manifest.js';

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
function nonNegativeRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

const allowedPricingFields = new Set([
  'provider',
  'base_model',
  'mode',
  'input_cost_per_token',
  'output_cost_per_token',
  'cache_read_input_token_cost',
  'cache_creation_input_token_cost',
]);

export function buildBifrostArtifacts(manifestInput: unknown, pricingInput: unknown = {},
  options: { useLedgerEgress?: boolean } = {}): BifrostArtifacts {
  const manifest: ModelManifest = validateModelManifest(manifestInput);
  // Ensure at least one chat route resolves cleanly.
  selectModel(manifest, { purpose: 'chat' });
  required(object(pricingInput), 'local pricing must be an object');

  const providersConfig: Record<string, unknown> = {};
  const modelParameters: Record<string, unknown> = {};
  const pricing: Record<string, unknown> = {};

  for (const [providerId, provider] of Object.entries(manifest.providers)) {
    const providerModels = Object.keys(manifest.models)
      .filter((fq) => fq.startsWith(`${providerId}/`))
      .map((fq) => fq.slice(providerId.length + 1));
    required(providerModels.length > 0, `provider ${providerId} has no declared models`);

    const baseProviderType = provider.type === 'openai-compatible' ? 'openai' : provider.type;
    const upstreamBaseUrl = options.useLedgerEgress
      ? MODEL_GATEWAY_RELAY_URL
      : stripTrailingVersionSegment(provider.baseUrl);
    const networkConfig: Record<string, unknown> = { base_url: upstreamBaseUrl, max_retries: 0 };
    if (options.useLedgerEgress || /^http:\/\//.test(upstreamBaseUrl)) {
      networkConfig.allow_private_network = true;
    }

    providersConfig[providerId] = {
      keys: [{
        name: providerId,
        value: `env.${options.useLedgerEgress ? 'CREWOS_EGRESS_INTERNAL_TOKEN' : provider.keyEnv}`,
        models: providerModels,
        weight: 1,
      }],
      network_config: networkConfig,
      custom_provider_config: { base_provider_type: baseProviderType },
      send_back_raw_response: !options.useLedgerEgress,
    };

    for (const modelId of providerModels) {
      const fq = `${providerId}/${modelId}`;
      modelParameters[fq] = { provider: providerId, mode: 'chat' };
      const existing = pricingInput[fq];
      if (existing !== undefined) {
        required(object(existing), `local pricing entry for ${fq} must be an object`);
        required(Object.keys(existing).every((field) => allowedPricingFields.has(field)),
          `local pricing for ${fq} has unsupported fields`);
        required(existing.provider === providerId && existing.base_model === modelId
          && (existing.mode === 'responses' || existing.mode === 'chat'),
        `local pricing differs from the selected provider/model ${fq}`);
        required(nonNegativeRate(existing.input_cost_per_token)
          && nonNegativeRate(existing.output_cost_per_token)
          && nonNegativeRate(existing.cache_read_input_token_cost)
          && nonNegativeRate(existing.cache_creation_input_token_cost),
        `local pricing rates for ${fq} must be finite non-negative numbers`);
        pricing[fq] = existing;
      } else {
        const receipt = provider.costReceipt;
        const inputPerToken = receipt?.source === 'configured_rate' ? receipt.inputPerMillion / 1_000_000 : 0;
        const outputPerToken = receipt?.source === 'configured_rate' ? receipt.outputPerMillion / 1_000_000 : 0;
        const cacheReadPerToken = receipt?.source === 'configured_rate' && receipt.cacheReadPerMillion !== undefined
          ? receipt.cacheReadPerMillion / 1_000_000 : 0;
        pricing[fq] = {
          provider: providerId,
          base_model: modelId,
          mode: provider.wireApi === 'responses' ? 'responses' : 'chat',
          input_cost_per_token: inputPerToken,
          output_cost_per_token: outputPerToken,
          cache_read_input_token_cost: cacheReadPerToken,
          cache_creation_input_token_cost: 0,
        };
      }
    }
  }

  const config = {
    $schema: 'https://www.getbifrost.ai/schema',
    source_of_truth: 'config.json',
    client: {
      drop_excess_requests: false,
      enable_logging: true,
      disable_content_logging: true,
      enforce_auth_on_inference: true,
    },
    config_store: { enabled: true, type: 'sqlite', config: { path: '/app/data/config.db' } },
    logs_store: { enabled: true, type: 'sqlite', config: { path: '/app/data/logs.db' } },
    framework: {
      pricing: {
        pricing_url: 'file:///app/data/pricing.json',
        model_parameters_url: 'file:///app/data/model-parameters.json',
        mcp_library_sync_interval: 0,
      },
    },
    providers: providersConfig,
    governance: { virtual_keys: [], routing_rules: [] },
  };
  return { config, modelParameters, pricing };
}

export function serializeBifrostArtifacts(artifacts: BifrostArtifacts): Record<(typeof MODEL_GATEWAY_FILES)[number], string> {
  return {
    'config.json': `${JSON.stringify(artifacts.config, null, 2)}\n`,
    'model-parameters.json': `${JSON.stringify(artifacts.modelParameters, null, 2)}\n`,
    'pricing.json': `${JSON.stringify(artifacts.pricing, null, 2)}\n`,
  };
}
