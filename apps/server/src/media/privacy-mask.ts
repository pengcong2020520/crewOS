import { createHash, randomUUID } from 'node:crypto';
import { execFile as execFileCallback, spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildMediaSandboxDockerArgs } from './render-edl.js';
import { resolveVisionTuple, VisionClient, type VisionClientOptions } from './vision-client.js';

export type PrivacyReason = 'browser-chrome' | 'browser-avatar' | 'account-name' | 'feishu-workspace' | 'popup' | 'private-text' | 'other-private-ui';
export type PrivacyCandidateSource = 'local-ocr' | 'local-vision';
export interface SourceRect { x: number; y: number; width: number; height: number }
export interface PrivacySourceProbe {
  width: number;
  height: number;
  durationSec: number;
  frameCount: number;
  frameRateNum: number;
  frameRateDen: number;
  constantFrameRate: true;
  /** Display rotation from the source stream matrix. Boxes remain in coded-frame coordinates. */
  displayRotationDeg: 0 | 180;
}
export interface PrivacyCandidate {
  source: PrivacyCandidateSource;
  reason: PrivacyReason;
  rect: SourceRect;
  confidence: number;
  /** Required when a UI region changes position or size. One ID cannot disappear and reappear. */
  trackId?: string;
}
export interface PrivacyFrameObservation {
  frameIndex: number;
  /** A complete local scan is required even if candidates is empty. */
  coverage: 'complete' | 'uncertain';
  tracking: 'none' | 'tracked' | 'untracked';
  candidates: PrivacyCandidate[];
}
export interface FixedPrivacyRegion { reason: PrivacyReason; rect: SourceRect }
export interface PrivacyMaskSegment {
  startFrame: number;
  endFrame: number;
  startSec: number;
  endSec: number;
  sourceRect: SourceRect;
  confidence: number;
  reason: PrivacyReason;
  source: PrivacyCandidateSource | 'fixed-geometry';
  trackId?: string;
}
export interface PrivacyMaskManifest {
  schemaVersion: 1;
  sourceSha256: string;
  probe: PrivacySourceProbe;
  mask: 'opaque-black';
  paddingPx: number;
  confidenceThreshold: number;
  segments: PrivacyMaskSegment[];
}
export type PrivacyMaskPlan = { status: 'PASS'; manifest: PrivacyMaskManifest } | { status: 'BLOCK'; reasons: string[] };
export interface PlanPrivacyMaskInput {
  sourceSha256: string;
  probe: PrivacySourceProbe;
  observations: readonly PrivacyFrameObservation[];
  fixedRegions?: readonly FixedPrivacyRegion[];
  confidenceThreshold?: number;
  paddingPx?: number;
  /** Required if any candidate came from a vision model. Only literal loopback IPs are accepted. */
  visionBaseUrl?: string;
}

const REASONS = new Set<PrivacyReason>([
  'browser-chrome', 'browser-avatar', 'account-name', 'feishu-workspace', 'popup', 'private-text', 'other-private-ui',
]);
const SHA = /^[a-f0-9]{64}$/;
const TRACK_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SOURCE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:mp4|mov|mkv|webm|m4v)$/i;
const OUTPUT_NAME = 'privacy-masked.mkv';
const MAX_FRAMES = 18_000;
const MAX_PIXELS = 16_000_000;

function privacyLoopbackUrl(value: string): boolean {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  return (url.protocol === 'http:' || url.protocol === 'https:')
    && (url.hostname === '127.0.0.1' || url.hostname === '[::1]')
    && !url.username && !url.password && !url.search && !url.hash;
}

function finitePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function validRect(rect: SourceRect, width: number, height: number): boolean {
  return rect !== null && typeof rect === 'object'
    && [rect.x, rect.y, rect.width, rect.height].every(Number.isSafeInteger)
    && rect.x >= 0 && rect.y >= 0 && rect.width > 0 && rect.height > 0
    && rect.x + rect.width <= width && rect.y + rect.height <= height;
}

function paddedRect(rect: SourceRect, padding: number, width: number, height: number): SourceRect {
  const extra = Math.max(padding, Math.ceil(Math.min(rect.width, rect.height) * 0.1));
  const left = Math.max(0, rect.x - extra);
  const top = Math.max(0, rect.y - extra);
  const right = Math.min(width, rect.x + rect.width + extra);
  const bottom = Math.min(height, rect.y + rect.height + extra);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function unionRect(left: SourceRect, right: SourceRect): SourceRect {
  const x = Math.min(left.x, right.x);
  const y = Math.min(left.y, right.y);
  return {
    x, y,
    width: Math.max(left.x + left.width, right.x + right.width) - x,
    height: Math.max(left.y + left.height, right.y + right.height) - y,
  };
}

function seconds(frame: number, probe: PrivacySourceProbe): number {
  return Math.round((frame * probe.frameRateDen / probe.frameRateNum) * 1_000_000) / 1_000_000;
}

/** Fail-closed planning from complete, source-frame-indexed observations. No detector text enters the manifest. */
export function planPrivacyMask(input: PlanPrivacyMaskInput): PrivacyMaskPlan {
  const blocked = (reason: string): PrivacyMaskPlan => ({ status: 'BLOCK', reasons: [reason] });
  const probe = input.probe;
  if (!probe || !Number.isSafeInteger(probe.width) || !Number.isSafeInteger(probe.height)
    || probe.width <= 0 || probe.height <= 0 || probe.width * probe.height > MAX_PIXELS
    || !finitePositive(probe.durationSec) || !Number.isSafeInteger(probe.frameCount)
    || probe.frameCount <= 0 || probe.frameCount > MAX_FRAMES
    || !Number.isSafeInteger(probe.frameRateNum) || !Number.isSafeInteger(probe.frameRateDen)
    || probe.frameRateNum <= 0 || probe.frameRateDen <= 0 || probe.constantFrameRate !== true
    || Math.abs(probe.durationSec - seconds(probe.frameCount, probe)) > 1 / (probe.frameRateNum / probe.frameRateDen)) {
    return blocked('PRIVACY_PROBE_INVALID');
  }
  if (probe.displayRotationDeg !== 0 && probe.displayRotationDeg !== 180) return blocked('PRIVACY_ROTATION_UNSUPPORTED');
  if (!SHA.test(input.sourceSha256)) return blocked('PRIVACY_SHA_INVALID');
  const threshold = input.confidenceThreshold ?? 0.9;
  const padding = input.paddingPx ?? 12;
  if (!Number.isFinite(threshold) || threshold < 0.5 || threshold > 1
    || !Number.isSafeInteger(padding) || padding < 0 || padding > 256) return blocked('PRIVACY_POLICY_INVALID');
  if (!Array.isArray(input.observations) || input.observations.length !== probe.frameCount) return blocked('PRIVACY_FRAME_UNLABELLED');
  if (input.visionBaseUrl !== undefined && !privacyLoopbackUrl(input.visionBaseUrl)) return blocked('PRIVACY_VISION_REMOTE');

  const fixed = input.fixedRegions ?? [];
  if (!Array.isArray(fixed)) return blocked('PRIVACY_FIXED_INVALID');
  const segments: PrivacyMaskSegment[] = [];
  for (const region of fixed) {
    if (!REASONS.has(region.reason) || !validRect(region.rect, probe.width, probe.height)) return blocked('PRIVACY_FIXED_INVALID');
    segments.push({
      startFrame: 0, endFrame: probe.frameCount - 1,
      startSec: 0, endSec: seconds(probe.frameCount, probe),
      sourceRect: paddedRect(region.rect, padding, probe.width, probe.height),
      confidence: 1, reason: region.reason, source: 'fixed-geometry',
    });
  }

  type Working = PrivacyMaskSegment & { lastSeen: number };
  const active = new Map<string, Working>();
  const seenTrackIds = new Set<string>();
  for (let frame = 0; frame < probe.frameCount; frame += 1) {
    const observation = input.observations[frame];
    if (!observation || observation.frameIndex !== frame || observation.coverage !== 'complete'
      || (observation.tracking !== 'none' && observation.tracking !== 'tracked')) return blocked('PRIVACY_FRAME_UNLABELLED');
    if (!Array.isArray(observation.candidates)) return blocked('PRIVACY_FRAME_UNLABELLED');
    const current = new Set<string>();
    for (const candidate of observation.candidates) {
      if (!candidate || !REASONS.has(candidate.reason) || !validRect(candidate.rect, probe.width, probe.height)
        || (candidate.source !== 'local-ocr' && candidate.source !== 'local-vision')) return blocked('PRIVACY_CANDIDATE_INVALID');
      if (!Number.isFinite(candidate.confidence) || candidate.confidence < threshold || candidate.confidence > 1) {
        return blocked('PRIVACY_LOW_CONFIDENCE');
      }
      if (candidate.source === 'local-vision' && !input.visionBaseUrl) return blocked('PRIVACY_VISION_ENDPOINT_MISSING');
      if (candidate.trackId !== undefined && !TRACK_ID.test(candidate.trackId)) return blocked('PRIVACY_TRACK_INVALID');
      if (candidate.trackId && observation.tracking !== 'tracked') return blocked('PRIVACY_TRACK_INVALID');
      const rect = paddedRect(candidate.rect, padding, probe.width, probe.height);
      const key = candidate.trackId
        ? `track:${candidate.trackId}`
        : `${candidate.reason}:${candidate.source}:${rect.x}:${rect.y}:${rect.width}:${rect.height}`;
      if (current.has(key)) return blocked('PRIVACY_TRACK_DUPLICATE');
      current.add(key);
      const prior = active.get(key);
      if (prior) {
        if (prior.reason !== candidate.reason || prior.source !== candidate.source) return blocked('PRIVACY_TRACK_INVALID');
        prior.sourceRect = unionRect(prior.sourceRect, rect);
        prior.endFrame = frame;
        prior.endSec = seconds(frame + 1, probe);
        prior.confidence = Math.min(prior.confidence, candidate.confidence);
        prior.lastSeen = frame;
      } else {
        if (candidate.trackId && seenTrackIds.has(candidate.trackId)) return blocked('PRIVACY_TRACK_GAP');
        if (candidate.trackId) seenTrackIds.add(candidate.trackId);
        active.set(key, {
          startFrame: frame, endFrame: frame, startSec: seconds(frame, probe), endSec: seconds(frame + 1, probe),
          sourceRect: rect, confidence: candidate.confidence, reason: candidate.reason,
          source: candidate.source, ...(candidate.trackId ? { trackId: candidate.trackId } : {}), lastSeen: frame,
        });
      }
    }
    for (const [key, region] of active) {
      if (!current.has(key)) {
        const { lastSeen: _lastSeen, ...segment } = region;
        segments.push(segment);
        active.delete(key);
      }
    }
  }
  for (const region of active.values()) {
    const { lastSeen: _lastSeen, ...segment } = region;
    segments.push(segment);
  }
  if (segments.length === 0) return blocked('PRIVACY_NO_MASKS');
  if (segments.length > 150) return blocked('PRIVACY_MASK_COMPLEXITY');
  segments.sort((a, b) => a.startFrame - b.startFrame || a.sourceRect.y - b.sourceRect.y || a.sourceRect.x - b.sourceRect.x);
  return { status: 'PASS', manifest: {
    schemaVersion: 1, sourceSha256: input.sourceSha256, probe, mask: 'opaque-black',
    paddingPx: padding, confidenceThreshold: threshold, segments,
  } };
}

/** The VisionClient may only receive raw frame bytes when its three-element route resolves locally. */
export async function inspectPrivacyFrameWithLocalVision(input: {
  frameIndex: number;
  pngBytes: Buffer;
  config: VisionClientOptions;
}): Promise<PrivacyFrameObservation> {
  const tuple = resolveVisionTuple(input.config.env ?? process.env, input.config);
  if (!privacyLoopbackUrl(tuple.baseUrl)) throw new Error('PRIVACY_VISION_REMOTE');
  const underlyingFetch = input.config.fetchImpl ?? fetch;
  const privacyFetch: typeof fetch = async (url, init) => {
    if (!privacyLoopbackUrl(String(url))) throw new Error('PRIVACY_VISION_REMOTE');
    const response = await underlyingFetch(url, { ...init, redirect: 'error' });
    if (response.redirected || (response.url && !privacyLoopbackUrl(response.url))
      || (response.status >= 300 && response.status < 400)) throw new Error('PRIVACY_VISION_REDIRECT');
    return response;
  };
  const client = new VisionClient({ ...input.config, ...tuple, fetchImpl: privacyFetch });
  const result = await client.summarizeImage({
    bytes: input.pngBytes, mimeType: 'image/png',
    prompt: 'Return only JSON: {"coverage":"complete|uncertain","tracking":"none|tracked|untracked","candidates":[{"reason":"browser-chrome|browser-avatar|account-name|feishu-workspace|popup|private-text|other-private-ui","rect":{"x":0,"y":0,"width":1,"height":1},"confidence":0.0,"trackId":"optional"}]}. Inspect all account UI and pop-ups. Coordinates are source pixels. Use uncertain if any area cannot be inspected. Never include recognized text.',
  });
  let parsed: unknown;
  try { parsed = JSON.parse(result.summary) as unknown; }
  catch { throw new Error('PRIVACY_VISION_RESPONSE'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('PRIVACY_VISION_RESPONSE');
  const data = parsed as Record<string, unknown>;
  if ((data.coverage !== 'complete' && data.coverage !== 'uncertain')
    || (data.tracking !== 'none' && data.tracking !== 'tracked' && data.tracking !== 'untracked')
    || !Array.isArray(data.candidates)) throw new Error('PRIVACY_VISION_RESPONSE');
  const candidates = data.candidates.map((candidate) => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) throw new Error('PRIVACY_VISION_RESPONSE');
    const item = candidate as Record<string, unknown>;
    return { ...item, source: 'local-vision' } as PrivacyCandidate;
  });
  return { frameIndex: input.frameIndex, coverage: data.coverage, tracking: data.tracking, candidates };
}

export interface MaskOcrSample {
  frameIndex: number;
  /** Rectangle in displayed derivative coordinates, after the supported 180° rotation. */
  outputRect: SourceRect;
  width: number;
  height: number;
  /** Grayscale RGB24 pixels cropped from the masked derivative; this callback must run locally. */
  rgb24: Buffer;
}
export interface LocalMaskOcr {
  id: string;
  rescan(sample: MaskOcrSample): Promise<{ readableText: boolean }>;
}
export interface ExecutePrivacyMaskInput extends PlanPrivacyMaskInput {
  sourceFile: string;
  privateOutputRoot: string;
  image: string;
  localOcr: LocalMaskOcr;
  dockerBin?: string;
  timeoutMs?: number;
}
export type PrivacyMaskExecution =
  | { status: 'PENDING_OWNER_REVIEW'; runDir: string; derivativePath: string; manifestPath: string; qcPath: string; previewPaths: string[]; contactSheetPath: string; manifest: PrivacyMaskManifest }
  | { status: 'BLOCK'; reasons: string[] };

function safeBinary(bin: string): boolean {
  return typeof bin === 'string' && bin.length > 0 && bin.length <= 512
    && !/[\0\r\n'"`$;|&<>(){}]/.test(bin)
    && !['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'cmd', 'cmd.exe', 'powershell', 'pwsh'].includes(path.basename(bin).toLowerCase());
}

async function safeFile(file: string): Promise<string> {
  if (!path.isAbsolute(file) || !SOURCE_NAME.test(path.basename(file)) || /[\0\r\n]/.test(file)) throw new Error('PRIVACY_SOURCE_INVALID');
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('PRIVACY_SOURCE_INVALID');
  const actual = await realpath(file);
  if (actual !== path.resolve(file)) throw new Error('PRIVACY_SOURCE_INVALID');
  return actual;
}

async function safeOutputRoot(dir: string): Promise<string> {
  if (!path.isAbsolute(dir) || /[\0\r\n,]/.test(dir)) throw new Error('PRIVACY_OUTPUT_INVALID');
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('PRIVACY_OUTPUT_INVALID');
  const actual = await realpath(dir);
  if (actual !== path.resolve(dir) || actual === path.parse(actual).root) throw new Error('PRIVACY_OUTPUT_INVALID');
  return actual;
}

async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function exec(file: string, args: readonly string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFileCallback(file, args, { encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => error ? reject(new Error('PRIVACY_SANDBOX_EXEC')) : resolve(String(stdout ?? '')));
  });
}

function dockerArgs(image: string, inputsDir: string, outputsDir: string, command: readonly string[], readOnly = false): string[] {
  return buildMediaSandboxDockerArgs({
    image, inputsDir, outputsDir, outputsReadOnly: readOnly,
    commandArgs: [...command],
  });
}

function parseRate(value: unknown): number {
  if (typeof value !== 'string' || !/^\d+\/\d+$/.test(value)) return Number.NaN;
  const [numerator, denominator] = value.split('/').map(Number);
  return numerator && denominator ? numerator / denominator : Number.NaN;
}

/** Recognize only exact identity and half-turn display matrices; every other affine transform blocks. */
function displayRotation(video: Record<string, unknown>): 0 | 180 | undefined {
  const sideData = Array.isArray(video.side_data_list) ? video.side_data_list : [];
  let matrixRotation: 0 | 180 | undefined;
  for (const raw of sideData) {
    if (!raw || typeof raw !== 'object') return undefined;
    const side = raw as Record<string, unknown>;
    if (side.side_data_type !== 'Display Matrix') {
      if (side.rotation !== undefined || side.displaymatrix !== undefined) return undefined;
      continue;
    }
    if (matrixRotation !== undefined || typeof side.displaymatrix !== 'string') return undefined;
    const lines = side.displaymatrix.trim().split(/\r?\n/);
    if (lines.length !== 3) return undefined;
    const values: number[] = [];
    for (let row = 0; row < 3; row += 1) {
      const line = lines[row];
      const parsed = line?.match(/^([0-9a-f]{8}):\s*(-?\d+)\s+(-?\d+)\s+(-?\d+)\s*$/i);
      if (!parsed || Number.parseInt(parsed[1] ?? '', 16) !== row) return undefined;
      values.push(Number(parsed[2]), Number(parsed[3]), Number(parsed[4]));
    }
    const identity = [65536, 0, 0, 0, 65536, 0, 0, 0, 1073741824];
    const halfTurn = [-65536, 0, 0, 0, -65536, 0, 0, 0, 1073741824];
    if (values.every((value, index) => value === identity[index])) matrixRotation = 0;
    else if (values.every((value, index) => value === halfTurn[index])) matrixRotation = 180;
    else return undefined;
    const angle = Number(side.rotation);
    if (!Number.isFinite(angle) || ((angle % 360) + 360) % 360 !== matrixRotation) return undefined;
  }
  const tags = video.tags && typeof video.tags === 'object' ? video.tags as Record<string, unknown> : {};
  if (tags.rotate !== undefined) {
    const tagRotation = Number(tags.rotate);
    if (!Number.isFinite(tagRotation) || !Number.isInteger(tagRotation)) return undefined;
    const normalized = ((tagRotation % 360) + 360) % 360;
    if (normalized !== 0 && normalized !== 180) return undefined;
    if (matrixRotation === undefined && normalized !== 0) return undefined;
    if (matrixRotation !== undefined && normalized !== matrixRotation) return undefined;
  }
  return matrixRotation ?? 0;
}

function actualProbeMatches(raw: string, expected: PrivacySourceProbe): boolean {
  let parsed: unknown;
  try { parsed = JSON.parse(raw) as unknown; } catch { return false; }
  if (!parsed || typeof parsed !== 'object') return false;
  const record = parsed as Record<string, unknown>;
  const streams = Array.isArray(record.streams) ? record.streams : [];
  const videos = streams.filter((stream) => stream && typeof stream === 'object' && (stream as Record<string, unknown>).codec_type === 'video');
  if (videos.length !== 1) return false;
  const video = videos[0] as Record<string, unknown>;
  const format = record.format && typeof record.format === 'object' ? record.format as Record<string, unknown> : {};
  const fps = expected.frameRateNum / expected.frameRateDen;
  const avg = parseRate(video.avg_frame_rate);
  const nominal = parseRate(video.r_frame_rate);
  const count = Number(video.nb_read_frames);
  const duration = Number(format.duration);
  const start = Number(format.start_time ?? 0);
  return video.width === expected.width && video.height === expected.height
    && displayRotation(video) === expected.displayRotationDeg
    && Number.isFinite(avg) && Number.isFinite(nominal)
    && Math.abs(avg - fps) < 0.0001 && Math.abs(nominal - fps) < 0.0001
    && count === expected.frameCount && Number.isFinite(duration)
    && Math.abs(duration - expected.durationSec) <= 1 / fps
    && Number.isFinite(start) && Math.abs(start) <= 0.002;
}

function outputOrientationMatches(raw: string, expected: PrivacySourceProbe): boolean {
  let parsed: unknown;
  try { parsed = JSON.parse(raw) as unknown; } catch { return false; }
  if (!parsed || typeof parsed !== 'object') return false;
  const streams = (parsed as Record<string, unknown>).streams;
  if (!Array.isArray(streams)) return false;
  const videos = streams.filter((stream) => stream && typeof stream === 'object' && (stream as Record<string, unknown>).codec_type === 'video');
  if (videos.length !== 1) return false;
  const video = videos[0] as Record<string, unknown>;
  return video.width === expected.width && video.height === expected.height && displayRotation(video) === 0;
}

function actualFrameTimesMatch(raw: string, expected: PrivacySourceProbe): boolean {
  let parsed: unknown;
  try { parsed = JSON.parse(raw) as unknown; } catch { return false; }
  if (!parsed || typeof parsed !== 'object') return false;
  const frames = (parsed as Record<string, unknown>).frames;
  if (!Array.isArray(frames) || frames.length !== expected.frameCount) return false;
  for (let index = 0; index < frames.length; index += 1) {
    const frame = frames[index];
    if (!frame || typeof frame !== 'object') return false;
    const timestamp = Number((frame as Record<string, unknown>).best_effort_timestamp_time);
    if (!Number.isFinite(timestamp) || Math.abs(timestamp - seconds(index, expected)) > 0.002) return false;
  }
  return true;
}

/** Drawboxes are first, in coded source coordinates; display rotation follows the masks. */
export function compilePrivacyMaskFilter(manifest: PrivacyMaskManifest): string {
  if (!manifest || manifest.schemaVersion !== 1 || manifest.mask !== 'opaque-black'
    || !Array.isArray(manifest.segments) || manifest.segments.length === 0
    || !manifest.probe || !Number.isSafeInteger(manifest.probe.frameCount)
    || !Number.isSafeInteger(manifest.probe.width) || !Number.isSafeInteger(manifest.probe.height)) {
    throw new Error('PRIVACY_MANIFEST_INVALID');
  }
  const filters = manifest.segments.map((segment) => {
    if (!Number.isSafeInteger(segment.startFrame) || !Number.isSafeInteger(segment.endFrame)
      || segment.startFrame < 0 || segment.endFrame < segment.startFrame
      || segment.endFrame >= manifest.probe.frameCount
      || !validRect(segment.sourceRect, manifest.probe.width, manifest.probe.height)) {
      throw new Error('PRIVACY_MANIFEST_INVALID');
    }
    const r = segment.sourceRect;
    return `drawbox=x=${r.x}:y=${r.y}:w=${r.width}:h=${r.height}:color=black:t=fill:enable=between(n\\,${segment.startFrame}\\,${segment.endFrame})`;
  });
  if (manifest.probe.displayRotationDeg === 180) filters.push('hflip', 'vflip');
  else if (manifest.probe.displayRotationDeg !== 0) throw new Error('PRIVACY_ROTATION_UNSUPPORTED');
  const graph = filters.join(',');
  if (!graph || graph.length > 15_000) throw new Error('PRIVACY_MASK_COMPLEXITY');
  return graph;
}

function renderArgs(sourceName: string, manifest: PrivacyMaskManifest): string[] {
  return [
    'ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-display_rotation:v:0', '0', '-noautorotate', '-i', `/inputs/${sourceName}`,
    '-map', '0:v:0', '-vf', compilePrivacyMaskFilter(manifest),
    '-an', '-sn', '-dn', '-map_metadata', '-1', '-metadata:s:v:0', 'rotate=0', '-c:v', 'ffv1', '-level', '3',
    '-pix_fmt', 'yuv420p', '-fps_mode', 'passthrough', '-f', 'matroska', `/outputs/${OUTPUT_NAME}`,
  ];
}

function displayRect(rect: SourceRect, probe: PrivacySourceProbe): SourceRect {
  if (probe.displayRotationDeg === 180) {
    return {
      x: probe.width - rect.x - rect.width,
      y: probe.height - rect.y - rect.height,
      width: rect.width, height: rect.height,
    };
  }
  return rect;
}

function frameRects(manifest: PrivacyMaskManifest): SourceRect[][] {
  const frames: SourceRect[][] = Array.from({ length: manifest.probe.frameCount }, () => []);
  for (const segment of manifest.segments) {
    const outputRect = displayRect(segment.sourceRect, manifest.probe);
    for (let frame = segment.startFrame; frame <= segment.endFrame; frame += 1) frames[frame]?.push(outputRect);
  }
  return frames;
}

function sampleFrameSet(manifest: PrivacyMaskManifest): Set<number> {
  const fps = manifest.probe.frameRateNum / manifest.probe.frameRateDen;
  const every = Math.max(1, Math.round(2 * fps));
  const samples = new Set<number>([0, manifest.probe.frameCount - 1]);
  for (let frame = 0; frame < manifest.probe.frameCount; frame += every) samples.add(frame);
  for (const segment of manifest.segments) {
    samples.add(segment.startFrame);
    samples.add(segment.endFrame);
  }
  return samples;
}

function cropRgb(frame: Buffer, frameWidth: number, rect: SourceRect): Buffer {
  const pixels = Buffer.allocUnsafe(rect.width * rect.height * 3);
  for (let row = 0; row < rect.height; row += 1) {
    const sourceStart = (rect.y + row) * frameWidth + rect.x;
    for (let column = 0; column < rect.width; column += 1) {
      const luminance = frame[sourceStart + column] ?? 255;
      const target = (row * rect.width + column) * 3;
      pixels[target] = luminance;
      pixels[target + 1] = luminance;
      pixels[target + 2] = luminance;
    }
  }
  return pixels;
}

function rectIsBlack(frame: Buffer, frameWidth: number, rect: SourceRect): boolean {
  for (let row = rect.y; row < rect.y + rect.height; row += 1) {
    const start = row * frameWidth + rect.x;
    const end = start + rect.width;
    for (let index = start; index < end; index += 1) {
      if ((frame[index] ?? 255) > 2) return false;
    }
  }
  return true;
}

async function verifyEveryFrame(
  dockerBin: string, image: string, inputsDir: string, outputsDir: string,
  manifest: PrivacyMaskManifest, localOcr: LocalMaskOcr, timeout: number,
): Promise<{ framesChecked: number; ocrRegionsChecked: number }> {
  const { width, height, frameCount } = manifest.probe;
  const bytesPerFrame = width * height;
  const rects = frameRects(manifest);
  const sampled = sampleFrameSet(manifest);
  const argv = dockerArgs(image, inputsDir, outputsDir, [
    'ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin', '-noautorotate', '-i', `/outputs/${OUTPUT_NAME}`,
    '-map', '0:v:0', '-an', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1',
  ], true);
  const child = spawn(dockerBin, argv, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-2000); });
  const closed = new Promise<number>((resolve, reject) => {
    child.once('error', () => reject(new Error('PRIVACY_QC_EXEC')));
    child.once('close', (code) => resolve(code ?? -1));
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
  let frameIndex = 0;
  let ocrRegionsChecked = 0;
  let filled = 0;
  const frame = Buffer.allocUnsafe(bytesPerFrame);
  try {
    for await (const chunk of child.stdout) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let offset = 0;
      while (offset < bytes.length) {
        const take = Math.min(bytesPerFrame - filled, bytes.length - offset);
        bytes.copy(frame, filled, offset, offset + take);
        offset += take;
        filled += take;
        if (filled !== bytesPerFrame) continue;
        if (frameIndex >= frameCount) throw new Error('PRIVACY_QC_FRAME_COUNT');
        for (const rect of rects[frameIndex] ?? []) {
          if (!rectIsBlack(frame, width, rect)) throw new Error('PRIVACY_QC_PIXEL');
          if (sampled.has(frameIndex)) {
            const result = await localOcr.rescan({
              frameIndex, outputRect: rect, width: rect.width, height: rect.height,
              rgb24: cropRgb(frame, width, rect),
            });
            ocrRegionsChecked += 1;
            if (!result || result.readableText !== false) throw new Error('PRIVACY_QC_OCR');
          }
        }
        frameIndex += 1;
        filled = 0;
      }
    }
    const exitCode = await closed;
    if (exitCode !== 0 || stderr) throw new Error('PRIVACY_QC_DECODE');
    if (filled !== 0 || frameIndex !== frameCount || ocrRegionsChecked === 0) throw new Error('PRIVACY_QC_FRAME_COUNT');
    return { framesChecked: frameIndex, ocrRegionsChecked };
  } catch (error) {
    child.kill('SIGKILL');
    await closed.catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function makePreviews(
  dockerBin: string, image: string, inputsDir: string, outputsDir: string,
  manifest: PrivacyMaskManifest, timeout: number,
): Promise<{ previewNames: string[]; contactSheetName: string }> {
  const frameCount = manifest.probe.frameCount;
  const essential = [0, Math.floor((frameCount - 1) / 2), frameCount - 1];
  const keyframes = [...new Set([...essential, ...manifest.segments.map((segment) => segment.startFrame).slice(0, 21)])]
    .sort((a, b) => a - b);
  const names: string[] = [];
  for (const frame of keyframes) {
    const name = `mask-preview-${String(frame).padStart(6, '0')}.png`;
    const boxes = manifest.segments.filter((segment) => segment.startFrame <= frame && frame <= segment.endFrame)
      .map((segment) => {
        const r = displayRect(segment.sourceRect, manifest.probe);
        return `drawbox=x=${r.x}:y=${r.y}:w=${r.width}:h=${r.height}:color=red:t=3`;
      });
    const filter = [`select=eq(n\\,${frame})`, ...boxes].join(',');
    await exec(dockerBin, dockerArgs(image, inputsDir, outputsDir, [
      'ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-noautorotate', '-i', `/outputs/${OUTPUT_NAME}`, '-vf', filter, '-frames:v', '1', `/outputs/${name}`,
    ]), timeout);
    names.push(name);
  }
  const fps = manifest.probe.frameRateNum / manifest.probe.frameRateDen;
  const count = Math.ceil(frameCount / (2 * fps));
  const rows = Math.ceil(count / 3);
  if (rows > 60) throw new Error('PRIVACY_PREVIEW_TOO_LONG');
  const contactSheetName = 'mask-contact-sheet-2s.png';
  await exec(dockerBin, dockerArgs(image, inputsDir, outputsDir, [
    'ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-noautorotate', '-i', `/outputs/${OUTPUT_NAME}`,
    '-vf', `fps=1/2,scale=320:-2,tile=3x${Math.max(1, rows)}:padding=4:margin=4:color=black`,
    '-frames:v', '1', `/outputs/${contactSheetName}`,
  ]), timeout);
  return { previewNames: names, contactSheetName };
}

/** Make one private derivative. A blocked run removes all media; a successful run awaits local owner review. */
export async function executePrivacyMask(input: ExecutePrivacyMaskInput): Promise<PrivacyMaskExecution> {
  const plan = planPrivacyMask(input);
  if (plan.status === 'BLOCK') return plan;
  if (!input.localOcr || !TRACK_ID.test(input.localOcr.id) || typeof input.localOcr.rescan !== 'function') {
    return { status: 'BLOCK', reasons: ['PRIVACY_OCR_REQUIRED'] };
  }
  const dockerBin = input.dockerBin ?? process.env.CREWOS_DOCKER_BIN ?? 'docker';
  const timeout = input.timeoutMs ?? 600_000;
  if (!safeBinary(dockerBin) || !Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 1_800_000) {
    return { status: 'BLOCK', reasons: ['PRIVACY_EXEC_CONFIG'] };
  }
  let runDir: string | undefined;
  try {
    const source = await safeFile(input.sourceFile);
    const root = await safeOutputRoot(input.privateOutputRoot);
    if (root === path.dirname(source)) throw new Error('PRIVACY_OUTPUT_INVALID');
    if (await sha256(source) !== plan.manifest.sourceSha256) throw new Error('PRIVACY_SHA_MISMATCH');
    runDir = path.join(root, `privacy-${randomUUID()}`);
    const inputsDir = path.join(runDir, 'inputs');
    const outputsDir = path.join(runDir, 'outputs');
    await mkdir(runDir, { mode: 0o700 });
    await mkdir(inputsDir, { mode: 0o700 });
    // The container opens a known basename. Grant traversal on this mount only, even under umask 077.
    await chmod(inputsDir, 0o711);
    await mkdir(outputsDir, { mode: 0o777 });
    await chmod(outputsDir, 0o777);
    const stagedSource = path.join(inputsDir, path.basename(source));
    await copyFile(source, stagedSource);
    await chmod(stagedSource, 0o644);
    if (await sha256(stagedSource) !== plan.manifest.sourceSha256) throw new Error('PRIVACY_SHA_MISMATCH');
    const rawProbe = await exec(dockerBin, dockerArgs(input.image, inputsDir, outputsDir, [
      'ffprobe', '-v', 'error', '-count_frames', '-print_format', 'json', '-show_format', '-show_streams',
      `/inputs/${path.basename(source)}`,
    ], true), timeout);
    if (!actualProbeMatches(rawProbe, plan.manifest.probe)) throw new Error('PRIVACY_PROBE_MISMATCH');
    const frameTimes = await exec(dockerBin, dockerArgs(input.image, inputsDir, outputsDir, [
      'ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_frames',
      '-show_entries', 'frame=best_effort_timestamp_time', '-print_format', 'json',
      `/inputs/${path.basename(source)}`,
    ], true), timeout);
    if (!actualFrameTimesMatch(frameTimes, plan.manifest.probe)) throw new Error('PRIVACY_FRAME_TIMING');
    await exec(dockerBin, dockerArgs(input.image, inputsDir, outputsDir, renderArgs(path.basename(source), plan.manifest)), timeout);
    const derivativePath = path.join(outputsDir, OUTPUT_NAME);
    const stat = await lstat(derivativePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0) throw new Error('PRIVACY_DERIVATIVE_INVALID');
    const outputProbe = await exec(dockerBin, dockerArgs(input.image, inputsDir, outputsDir, [
      'ffprobe', '-v', 'error', '-print_format', 'json', '-show_streams', `/outputs/${OUTPUT_NAME}`,
    ], true), timeout);
    if (!outputOrientationMatches(outputProbe, plan.manifest.probe)) throw new Error('PRIVACY_OUTPUT_ORIENTATION');
    const qc = await verifyEveryFrame(dockerBin, input.image, inputsDir, outputsDir, plan.manifest, input.localOcr, timeout);
    const previews = await makePreviews(dockerBin, input.image, inputsDir, outputsDir, plan.manifest, timeout);
    const manifestPath = path.join(runDir, 'mask-manifest-v1.json');
    const qcPath = path.join(runDir, 'mask-qc-v1.json');
    await writeFile(manifestPath, `${JSON.stringify(plan.manifest, null, 2)}\n`, { mode: 0o600 });
    await writeFile(qcPath, `${JSON.stringify({ schemaVersion: 1, status: 'PASS', ...qc, ocrProviderId: input.localOcr.id, derivativeSha256: await sha256(derivativePath) }, null, 2)}\n`, { mode: 0o600 });
    await rm(inputsDir, { recursive: true, force: true });
    await chmod(outputsDir, 0o700);
    return {
      status: 'PENDING_OWNER_REVIEW', runDir, derivativePath, manifestPath, qcPath,
      previewPaths: previews.previewNames.map((name) => path.join(outputsDir, name)),
      contactSheetPath: path.join(outputsDir, previews.contactSheetName), manifest: plan.manifest,
    };
  } catch (error) {
    if (runDir) await rm(runDir, { recursive: true, force: true }).catch(() => {});
    const code = error instanceof Error && /^PRIVACY_[A-Z_]+$/.test(error.message) ? error.message : 'PRIVACY_EXEC_FAILED';
    return { status: 'BLOCK', reasons: [code] };
  }
}
