import { execFile as execFileCallback } from 'node:child_process';
import { openAsBlob } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isAllowedModelBaseUrl, isLocalLoopbackOrHostUrl, isValidModelName } from '../../../../packages/protocol/src/model-manifest.js';
import { redactSecrets } from './vision-client.js';

const DEFAULT_TIMEOUT_MS = 120_000;
const SHELLS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ash', 'ksh',
  'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe',
]);

export interface AsrSegment {
  startSec: number;
  endSec: number;
  text: string;
  confidence?: number;
  sourceSha256?: string;
}

export interface AsrWord extends AsrSegment {}

export interface AsrEngineIdentity {
  engineId: string;
  engineVersion: string;
  modelId: string;
  modelVersion: string;
  execution: 'local';
}

export interface AsrTranscript {
  segments: AsrSegment[];
  words?: AsrWord[];
  engine?: AsrEngineIdentity;
  /** Observed editing risk, never applied as an automatic timestamp offset. */
  timingCaution?: { wordEndMayLeadSec: number; fillerMayExtendSec: number };
  srt: string;
  plainText: string;
}

export interface AsrTranscribeInput {
  filePath: string;
  mimeType?: string;
  language?: string;
  signal?: AbortSignal;
}

export interface AsrTranscriber {
  transcribe(input: AsrTranscribeInput): Promise<AsrTranscript>;
}

/** Local word-level implementation accepted by the C2 brief and reusable by C7. */
export interface LocalWordAsrTranscriber extends AsrTranscriber {
  readonly identity: AsrEngineIdentity;
}

export interface AsrTuple {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface WhisperExecOptions {
  timeout: number;
  windowsHide: true;
  maxBuffer: number;
  signal?: AbortSignal;
}

export type WhisperExecFile = (
  file: string,
  args: readonly string[],
  options: WhisperExecOptions,
) => Promise<{ stdout: string; stderr: string }>;

export interface OpenAiAsrOptions {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface WhisperCliOptions {
  binary: string;
  flavor?: 'cpp' | 'openai';
  model?: string;
  extraArgs?: readonly string[];
  timeoutMs?: number;
  execFileImpl?: WhisperExecFile;
}

export interface LocalWordCliOptions {
  binary: string;
  /** Use `{input}` exactly once. Other args are passed verbatim without a shell. */
  args: readonly string[];
  identity: AsrEngineIdentity;
  timeoutMs?: number;
  execFileImpl?: WhisperExecFile;
}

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

function failRedacted(code: string, secrets: readonly string[], detail?: string): never {
  const cleaned = detail ? redactSecrets(detail, secrets).replace(/\s+/g, ' ').trim().slice(0, 240) : '';
  throw new Error(cleaned ? `${code}: ${cleaned}` : code);
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function formatAsrTimestamp(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) fail('ASR_INVALID_SEGMENT');
  const ms = Math.round(sec * 1000);
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  const secondsPart = Math.floor((ms % 60_000) / 1000);
  const millisPart = ms % 1000;
  return `${pad(hours, 2)}:${pad(minutes, 2)}:${pad(secondsPart, 2)},${pad(millisPart, 3)}`;
}

export function segmentsToSrt(segments: readonly AsrSegment[]): string {
  return segments.map((segment, index) => {
    if (!Number.isFinite(segment.startSec) || !Number.isFinite(segment.endSec) || segment.startSec < 0 || segment.endSec < segment.startSec) {
      fail('ASR_INVALID_SEGMENT');
    }
    const text = segment.text.replace(/\r\n?/g, '\n').trim();
    return `${index + 1}\n${formatAsrTimestamp(segment.startSec)} --> ${formatAsrTimestamp(segment.endSec)}\n${text}\n`;
  }).join('\n');
}

function parseTimestamp(value: string): number {
  const match = /^(\d+):(\d{2}):(\d{2})[,.](\d{1,3})$/.exec(value.trim());
  if (!match) fail('ASR_INVALID_SEGMENT');
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const fraction = match[4] ?? '';
  const millis = Number(fraction.padEnd(3, '0'));
  if (![hours, minutes, seconds, millis].every(Number.isFinite)) fail('ASR_INVALID_SEGMENT');
  return hours * 3600 + minutes * 60 + seconds + millis / 1000;
}

export function parseSrt(srt: string): AsrSegment[] {
  const blocks = srt.replace(/^\uFEFF/, '').trim().split(/\n{2,}/);
  const segments: AsrSegment[] = [];
  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    const timeIndex = lines.findIndex((line) => line.includes('-->'));
    if (timeIndex < 0) continue;
    const timeLine = lines[timeIndex] ?? '';
    const [startRaw, endRaw] = timeLine.split('-->');
    if (!startRaw || !endRaw) fail('ASR_INVALID_SEGMENT');
    const text = lines.slice(timeIndex + 1).join('\n').trim();
    segments.push({
      startSec: parseTimestamp(startRaw.trim().split(/\s+/)[0] ?? ''),
      endSec: parseTimestamp(endRaw.trim().split(/\s+/)[0] ?? ''),
      text,
    });
  }
  return segments;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function numberValue(value: unknown): number | undefined {
  const numeric = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  return Number.isFinite(numeric) ? numeric : undefined;
}

function clockSeconds(value: unknown): number | undefined {
  return typeof value === 'string' && value.includes(':') ? parseTimestamp(value) : undefined;
}

function boundarySeconds(record: Record<string, unknown>, edge: 'start' | 'end'): number | undefined {
  const direct = numberValue(edge === 'start' ? record.start : record.end);
  if (direct !== undefined) return direct;
  const timestamps = asRecord(record.timestamps);
  const clock = clockSeconds(edge === 'start' ? timestamps?.from : timestamps?.to);
  if (clock !== undefined) return clock;
  const offsets = asRecord(record.offsets);
  const millis = numberValue(edge === 'start' ? offsets?.from : offsets?.to);
  return millis === undefined ? undefined : millis / 1000;
}

function segmentsFromItems(items: readonly unknown[]): AsrSegment[] {
  const segments: AsrSegment[] = [];
  for (const item of items) {
    const record = asRecord(item);
    if (!record) continue;
    const text = typeof record.text === 'string' ? record.text : '';
    const start = boundarySeconds(record, 'start');
    const end = boundarySeconds(record, 'end');
    if (start === undefined || end === undefined) fail('ASR_INVALID_SEGMENT');
    const confidence = numberValue(record.confidence ?? record.conf);
    segments.push({ startSec: start, endSec: end, text, ...(confidence !== undefined ? { confidence } : {}) });
  }
  return segments;
}

function normalizedItems(segments: readonly AsrSegment[], preserveText = false): AsrSegment[] {
  const normalized = segments.map((segment) => ({
    startSec: round3(segment.startSec),
    endSec: round3(segment.endSec),
    text: preserveText ? segment.text : segment.text.replace(/\s+/g, ' ').trim(),
    ...(segment.confidence !== undefined ? { confidence: segment.confidence } : {}),
  })).filter((segment) => segment.text.trim().length > 0);
  for (const segment of normalized) {
    if (!Number.isFinite(segment.startSec) || !Number.isFinite(segment.endSec)
      || segment.startSec < 0 || segment.endSec < segment.startSec
      || (segment.confidence !== undefined && (!Number.isFinite(segment.confidence) || segment.confidence < 0 || segment.confidence > 1))) {
      fail('ASR_INVALID_SEGMENT');
    }
  }
  return normalized;
}

export function transcriptFromSegments(segments: readonly AsrSegment[], words?: readonly AsrWord[]): AsrTranscript {
  const normalized = normalizedItems(segments, true);
  const normalizedWords = words === undefined ? undefined : normalizedItems(words);
  if (normalizedWords) {
    for (let index = 1; index < normalizedWords.length; index += 1) {
      if (normalizedWords[index]!.startSec < normalizedWords[index - 1]!.startSec) fail('ASR_INVALID_WORD');
    }
  }
  return {
    segments: normalized,
    ...(normalizedWords ? { words: normalizedWords } : {}),
    srt: segmentsToSrt(normalized),
    plainText: normalized.map((segment) => segment.text.replace(/\s+/g, ' ').trim()).join('\n'),
  };
}

export function parseAsrOutput(text: string): AsrTranscript {
  const trimmed = text.replace(/^\uFEFF/, '').trim();
  if (!trimmed) fail('ASR_EMPTY');
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      fail('ASR_OUTPUT_INVALID');
    }
    return transcriptFromPayload(parsed);
  }
  if (trimmed.includes('-->')) return transcriptFromSegments(parseSrt(trimmed));
  fail('ASR_OUTPUT_INVALID');
}

export function transcriptFromPayload(payload: unknown): AsrTranscript {
  if (Array.isArray(payload)) return transcriptFromSegments(segmentsFromItems(payload));
  const record = asRecord(payload);
  if (!record) fail('ASR_OUTPUT_INVALID');
  if (Array.isArray(record.segments)) return transcriptFromSegments(
    segmentsFromItems(record.segments),
    Array.isArray(record.words) ? segmentsFromItems(record.words) : undefined,
  );
  if (Array.isArray(record.transcription)) return transcriptFromSegments(
    segmentsFromItems(record.transcription),
    Array.isArray(record.words) ? segmentsFromItems(record.words) : undefined,
  );
  const text = typeof record.text === 'string' ? record.text.trim() : '';
  if (!text) return transcriptFromSegments([]);
  const duration = numberValue(record.duration) ?? 0;
  return transcriptFromSegments([{ startSec: 0, endSec: Math.max(0, duration), text }]);
}

function resolveVersionedRoute(baseUrl: string, route: '/v1/audio/transcriptions'): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  const suffix = route.slice(3);
  if (/\/v\d+(?:[a-z0-9._-]*)?$/i.test(trimmed)) return `${trimmed}${suffix}`;
  return `${trimmed}${route}`;
}

/** `ASR_BASE_URL`, `ASR_API_KEY`, and `ASR_MODEL`. Loopback hosts default the key to `local`. */
export function resolveAsrTuple(env: NodeJS.ProcessEnv = process.env, overrides: Partial<AsrTuple> = {}): AsrTuple {
  const baseUrl = pick([overrides.baseUrl, env.ASR_BASE_URL]);
  const model = pick([overrides.model, env.ASR_MODEL]);
  if (!baseUrl || !model) fail('ASR_CONFIG_MISSING');
  if (!isAllowedModelBaseUrl(baseUrl)) fail('ASR_URL_INVALID');
  if (!isValidModelName(model)) fail('ASR_MODEL_INVALID');
  const explicitKey = pick([overrides.apiKey, env.ASR_API_KEY]);
  const apiKey = explicitKey || (isLocalLoopbackOrHostUrl(baseUrl) ? 'local' : '');
  if (!apiKey) fail('ASR_CONFIG_MISSING');
  return { baseUrl, apiKey, model };
}

function assertTimeout(timeoutMs: number, code: string): number {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600_000) fail(code);
  return timeoutMs;
}

async function defaultWhisperExec(file: string, args: readonly string[], options: WhisperExecOptions): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFileCallback(file, args, {
      encoding: 'utf8',
      timeout: options.timeout,
      windowsHide: true,
      maxBuffer: options.maxBuffer,
      signal: options.signal,
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = `${stderr || ''}`.replace(/\/[^\s"'`]+/g, '[path]').replace(/\s+/g, ' ').trim().slice(0, 180);
        reject(new Error(detail ? `ASR_WHISPER_FAILED: ${detail}` : 'ASR_WHISPER_FAILED'));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function assertDirectBinary(binary: string): void {
  if (typeof binary !== 'string' || binary.length === 0 || binary.includes('\0')) fail('ASR_BINARY_INVALID');
  if (SHELLS.has(path.basename(binary).toLowerCase())) fail('ASR_SHELL_FORBIDDEN');
}

function assertArgv(args: readonly string[]): string[] {
  const copy: string[] = [];
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.includes('\0')) fail('ASR_ARGV_INVALID');
    if (arg === '-c' || arg === '--command') fail('ASR_SHELL_FORBIDDEN');
    copy.push(arg);
  }
  return copy;
}

function flavorOf(binary: string, explicit: 'cpp' | 'openai' | undefined): 'cpp' | 'openai' {
  if (explicit) return explicit;
  const base = path.basename(binary).toLowerCase();
  if (base.includes('whisper-cli') || base.includes('whisper-cpp') || base === 'main') return 'cpp';
  return 'openai';
}

export class OpenAiCompatibleAsrClient implements AsrTranscriber {
  private readonly tuple: AsrTuple;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: OpenAiAsrOptions = {}) {
    this.tuple = resolveAsrTuple(options.env ?? process.env, options);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = assertTimeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 'ASR_TIMEOUT_INVALID');
  }

  async transcribe(input: AsrTranscribeInput): Promise<AsrTranscript> {
    const secrets = [this.tuple.apiKey];
    if (typeof input.filePath !== 'string' || input.filePath.length === 0 || input.filePath.includes('\0')) fail('ASR_FILE_INVALID');
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
    const form = new FormData();
    let blob: Blob;
    try {
      blob = await openAsBlob(input.filePath);
    } catch {
      fail('ASR_FILE_MISSING');
    }
    const filename = path.basename(input.filePath) || 'audio';
    form.append('file', blob, filename);
    form.append('model', this.tuple.model);
    form.append('response_format', 'verbose_json');
    form.append('timestamp_granularities[]', 'segment');
    form.append('timestamp_granularities[]', 'word');
    if (input.language?.trim()) form.append('language', input.language.trim());
    const endpoint = resolveVersionedRoute(this.tuple.baseUrl, '/v1/audio/transcriptions');
    let response: Response;
    try {
      response = await this.fetchImpl(endpoint, {
        method: 'POST',
        signal,
        headers: { authorization: `Bearer ${this.tuple.apiKey}` },
        body: form,
      });
    } catch (error) {
      if (timeout.aborted) fail('ASR_TIMEOUT');
      if (input.signal?.aborted) fail('ASR_CANCELLED');
      const message = error instanceof Error ? error.message : 'fetch failed';
      failRedacted('ASR_UNREACHABLE', secrets, message);
    }
    if (!response.ok) {
      const snippet = await response.text().catch(() => '');
      failRedacted(`ASR_HTTP_${response.status}`, secrets, snippet);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'invalid json';
      failRedacted('ASR_RESPONSE_INVALID', secrets, message);
    }
    try {
      return transcriptFromPayload(body);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('ASR_')) throw error;
      fail('ASR_RESPONSE_INVALID');
    }
  }
}

/** Executes a configured local JSON-word ASR command, never an HTTP endpoint or a shell. */
export class LocalWordCliAsrClient implements LocalWordAsrTranscriber {
  readonly identity: AsrEngineIdentity;
  private readonly binary: string;
  private readonly args: readonly string[];
  private readonly timeoutMs: number;
  private readonly execFileImpl: WhisperExecFile;

  constructor(options: LocalWordCliOptions) {
    assertDirectBinary(options.binary);
    const args = assertArgv(options.args);
    if (args.filter((arg) => arg === '{input}').length !== 1) fail('ASR_ARGV_INVALID');
    const identity = options.identity;
    if (!identity || identity.execution !== 'local'
      || [identity.engineId, identity.engineVersion, identity.modelId, identity.modelVersion]
        .some((value) => typeof value !== 'string' || value.trim().length === 0 || value.includes('\0'))) {
      fail('ASR_IDENTITY_INVALID');
    }
    this.identity = { ...identity };
    this.binary = options.binary;
    this.args = args;
    this.timeoutMs = assertTimeout(options.timeoutMs ?? 600_000, 'ASR_TIMEOUT_INVALID');
    this.execFileImpl = options.execFileImpl ?? defaultWhisperExec;
  }

  async transcribe(input: AsrTranscribeInput): Promise<AsrTranscript> {
    if (typeof input.filePath !== 'string' || input.filePath.length === 0 || input.filePath.includes('\0')) fail('ASR_FILE_INVALID');
    const args = this.args.map((arg) => arg === '{input}' ? input.filePath : arg);
    let stdout: string;
    try {
      ({ stdout } = await this.execFileImpl(this.binary, args, {
        timeout: this.timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
        ...(input.signal ? { signal: input.signal } : {}),
      }));
    } catch {
      fail('ASR_LOCAL_FAILED');
    }
    const transcript = parseAsrOutput(stdout);
    if (!transcript.words || (transcript.segments.length > 0 && transcript.words.length === 0)) fail('ASR_WORDS_MISSING');
    return {
      ...transcript,
      engine: this.identity,
      timingCaution: { wordEndMayLeadSec: 0.2, fillerMayExtendSec: 0.5 },
    };
  }
}

export class WhisperCliAsrClient implements AsrTranscriber {
  private readonly binary: string;
  private readonly flavor: 'cpp' | 'openai';
  private readonly model: string | undefined;
  private readonly extraArgs: readonly string[];
  private readonly timeoutMs: number;
  private readonly execFileImpl: WhisperExecFile;

  constructor(options: WhisperCliOptions) {
    assertDirectBinary(options.binary);
    this.binary = options.binary;
    this.flavor = flavorOf(options.binary, options.flavor);
    this.model = options.model?.trim() || undefined;
    this.extraArgs = assertArgv(options.extraArgs ?? []);
    this.timeoutMs = assertTimeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 'ASR_TIMEOUT_INVALID');
    this.execFileImpl = options.execFileImpl ?? defaultWhisperExec;
  }

  async transcribe(input: AsrTranscribeInput): Promise<AsrTranscript> {
    if (typeof input.filePath !== 'string' || input.filePath.length === 0 || input.filePath.includes('\0')) fail('ASR_FILE_INVALID');
    const outputDir = await mkdtemp(path.join(tmpdir(), 'crewos-asr-'));
    try {
      const outputBase = path.join(outputDir, 'out');
      const language = input.language?.trim();
      const args = this.flavor === 'cpp'
        ? [
          ...(this.model ? ['-m', this.model] : []),
          '-f', input.filePath,
          '-oj',
          '-of', outputBase,
          ...(language ? ['-l', language] : []),
          ...this.extraArgs,
        ]
        : [
          input.filePath,
          ...(this.model ? ['--model', this.model] : []),
          '--output_format', 'json',
          '--output_dir', outputDir,
          ...(language ? ['--language', language] : []),
          ...this.extraArgs,
        ];
      const argv = assertArgv(args);
      const result = await this.execFileImpl(this.binary, argv, {
        timeout: this.timeoutMs,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      const stdout = result.stdout.trim();
      if (stdout.startsWith('{') || stdout.startsWith('[') || stdout.includes('-->')) return parseAsrOutput(stdout);
      const produced = await readProducedTranscript(outputDir, outputBase);
      if (produced) return produced;
      if (stdout) return parseAsrOutput(stdout);
      fail('ASR_EMPTY');
    } finally {
      await rm(outputDir, { recursive: true, force: true });
    }
  }
}

async function readProducedTranscript(outputDir: string, outputBase: string): Promise<AsrTranscript | undefined> {
  const preferred = [`${outputBase}.json`, `${outputBase}.srt`];
  const names = await readdir(outputDir);
  const extras = names
    .filter((name) => name.endsWith('.json') || name.endsWith('.srt'))
    .map((name) => path.join(outputDir, name));
  for (const file of [...preferred, ...extras]) {
    try {
      const text = await readFile(file, 'utf8');
      if (text.trim()) return parseAsrOutput(text);
    } catch (error) {
      const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined;
      if (code !== 'ENOENT') throw error;
    }
  }
  return undefined;
}
