import { isAllowedModelBaseUrl, isLocalLoopbackOrHostUrl, isValidModelName, resolveOpenAiEndpoint,
} from '../../../../packages/protocol/src/model-manifest.js';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_PROMPT = 'Describe this frame for an editor. State only what is visible, including readable on-screen text. Keep it under 80 words.';

export interface VisionTuple {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface VisionSummary {
  summary: string;
  model: string;
  usage: { inputTokens: number; outputTokens: number };
  elapsedMs: number;
}

export interface VisionClientOptions {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface VisionImageInput {
  bytes: Buffer;
  mimeType?: string;
  prompt?: string;
  signal?: AbortSignal;
}

type ImageMime = 'image/png' | 'image/jpeg' | 'image/webp';

function fail(code: string): never {
  throw new Error(code);
}

function pick(values: Array<string | undefined>): string {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return '';
}

export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  const ranked = [...secrets].filter((secret) => secret.length >= 4).sort((left, right) => right.length - left.length);
  for (const secret of ranked) out = out.split(secret).join('[redacted]');
  return out;
}

function failRedacted(code: string, secrets: readonly string[], detail?: string): never {
  const cleaned = detail ? redactSecrets(detail, secrets).replace(/\s+/g, ' ').trim().slice(0, 240) : '';
  throw new Error(cleaned ? `${code}: ${cleaned}` : code);
}

/**
 * `VISION_*` wins over `MODEL_*`. Loopback, localhost, and Lima/Docker host names
 * may omit the key; the placeholder is `local` and is never required to be a paid credential.
 */
export function resolveVisionTuple(env: NodeJS.ProcessEnv = process.env, overrides: Partial<VisionTuple> = {}): VisionTuple {
  const baseUrl = pick([overrides.baseUrl, env.VISION_BASE_URL, env.MODEL_BASE_URL]);
  const model = pick([overrides.model, env.MODEL_VISION_NAME, env.MODEL_NAME]);
  if (!baseUrl || !model) fail('VISION_CONFIG_MISSING');
  if (!isAllowedModelBaseUrl(baseUrl)) fail('VISION_URL_INVALID');
  if (!isValidModelName(model)) fail('VISION_MODEL_INVALID');
  const explicitKey = pick([overrides.apiKey, env.VISION_API_KEY, env.MODEL_API_KEY]);
  const apiKey = explicitKey || (isLocalLoopbackOrHostUrl(baseUrl) ? 'local' : '');
  if (!apiKey) fail('VISION_CONFIG_MISSING');
  return { baseUrl, apiKey, model };
}

function sniffImage(bytes: Buffer): ImageMime | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return undefined;
}

function declaredMime(value: string | undefined, sniffed: ImageMime): ImageMime {
  if (value === undefined || value.trim() === '') return sniffed;
  const mime = value.toLowerCase().split(';', 1)[0]?.trim();
  if (mime !== 'image/png' && mime !== 'image/jpeg' && mime !== 'image/webp' && mime !== 'image/jpg') fail('VISION_IMAGE_TYPE');
  const normalized: ImageMime = mime === 'image/jpg' ? 'image/jpeg' : mime;
  if (normalized !== sniffed) fail('VISION_IMAGE_TYPE');
  return normalized;
}

function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content.flatMap((part) => {
    if (typeof part === 'string') return [part];
    if (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string') return [part.text];
    return [];
  }).join('\n').trim();
}

export class VisionClient {
  private readonly tuple: VisionTuple;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: VisionClientOptions = {}) {
    this.tuple = resolveVisionTuple(options.env ?? process.env, options);
    this.fetchImpl = options.fetchImpl ?? fetch;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 180_000) fail('VISION_TIMEOUT_INVALID');
    this.timeoutMs = timeoutMs;
  }

  async summarizeImage(input: VisionImageInput): Promise<VisionSummary> {
    const secrets = [this.tuple.apiKey];
    if (!Buffer.isBuffer(input.bytes) || input.bytes.length === 0) fail('VISION_IMAGE_TYPE');
    if (input.bytes.length > MAX_IMAGE_BYTES) fail('VISION_IMAGE_SIZE');
    const sniffed = sniffImage(input.bytes);
    if (!sniffed) fail('VISION_IMAGE_TYPE');
    const mimeType = declaredMime(input.mimeType, sniffed);
    const prompt = input.prompt?.trim() || DEFAULT_PROMPT;
    if (prompt.includes('\0') || prompt.length > 4_000) fail('VISION_PROMPT_INVALID');

    const endpoint = resolveOpenAiEndpoint(this.tuple.baseUrl, '/v1/chat/completions');
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
    const started = Date.now();
    let response: Response;
    try {
      response = await this.fetchImpl(endpoint, {
        method: 'POST',
        signal,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.tuple.apiKey}`,
        },
        body: JSON.stringify({
          model: this.tuple.model,
          temperature: 0,
          max_tokens: 800,
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: `data:${mimeType};base64,${input.bytes.toString('base64')}` } },
            ],
          }],
        }),
      });
    } catch (error) {
      if (timeout.aborted) fail('VISION_TIMEOUT');
      if (input.signal?.aborted) fail('VISION_CANCELLED');
      const message = error instanceof Error ? error.message : 'fetch failed';
      failRedacted('VISION_UNREACHABLE', secrets, message);
    }

    if (!response.ok) {
      const snippet = await response.text().catch(() => '');
      failRedacted(`VISION_HTTP_${response.status}`, secrets, snippet);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'invalid json';
      failRedacted('VISION_RESPONSE_INVALID', secrets, message);
    }
    const record = body !== null && typeof body === 'object' ? body as Record<string, unknown> : undefined;
    const choices = record && Array.isArray(record.choices) ? record.choices : [];
    const first = choices[0];
    const message = first && typeof first === 'object' && first !== null && 'message' in first ? first.message : undefined;
    const content = message && typeof message === 'object' && message !== null && 'content' in message
      ? message.content : undefined;
    const summary = messageText(content);
    if (!summary) fail('VISION_EMPTY');
    const usage = record && typeof record.usage === 'object' && record.usage !== null
      ? record.usage as Record<string, unknown> : {};
    const model = typeof record?.model === 'string' && record.model.trim() ? record.model : this.tuple.model;
    return {
      summary: redactSecrets(summary, secrets),
      model,
      usage: {
        inputTokens: tokenCount(usage.prompt_tokens ?? usage.input_tokens),
        outputTokens: tokenCount(usage.completion_tokens ?? usage.output_tokens),
      },
      elapsedMs: Math.max(0, Date.now() - started),
    };
  }
}
