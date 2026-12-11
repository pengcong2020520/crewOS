import { createHash, randomUUID } from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isLocalLoopbackOrHostUrl } from '../../../../packages/protocol/src/model-manifest.js';
import type { AsrTranscript, AsrTranscriber, LocalWordAsrTranscriber, WhisperExecFile } from './asr-client.js';
import { redactHostPathShapes } from './host-path-redaction.js';
import { SandboxedKeyframeAnalyzer, type FrameQuality, type SandboxedKeyframeOptions, type SourceShot } from './local-keyframes.js';
import { verifyC1MaskEvidence, type MaskApprovalVerifier } from './mask-evidence.js';
import type { PrivacyMaskManifest } from './privacy-mask.js';
import { resolveVisionTuple, VisionClient, type VisionClientOptions } from './vision-client.js';

export interface SilenceInterval {
  startSec: number;
  endSec: number;
}

export interface MediaProbeSnapshot {
  kind?: 'video' | 'audio' | 'image';
  hasAudio?: boolean;
  durationSec?: number;
  width?: number;
  height?: number;
  silenceStderr?: string;
  silences?: SilenceInterval[];
}

export interface MediaKeyframe {
  timeSec: number;
  summary: string;
  sourceSha256?: string;
  quality?: FrameQuality;
  subject?: string;
  facesPresent?: boolean;
  onScreenTextSummary?: string;
}

export interface MediaBrief {
  sha256: string;
  kind: 'video' | 'audio' | 'image';
  durationSec?: number;
  resolution?: { width: number; height: number };
  silences: SilenceInterval[];
  transcript?: AsrTranscript;
  shots?: SourceShot[];
  analysis?: {
    schemaVersion: 2;
    cacheKey: string;
    asr?: NonNullable<AsrTranscript['engine']>;
    keyframeVersion?: string;
    visionModel?: { id: string; version?: string };
    frameSource: 'none' | 'masked' | 'reviewed-safe';
    maskedDerivativeSha256?: string;
    maskManifestSha256?: string;
    maskQcSha256?: string;
  };
  keyframes: MediaKeyframe[];
  markdownSummary: string;
}

export interface VisionFrameSummarizer {
  summarizeImage(input: { bytes: Buffer; mimeType: string; prompt?: string; signal?: AbortSignal }): Promise<{ summary: string }>;
}

export interface ExtractedKeyframe {
  timeSec: number;
  bytes: Buffer;
  mimeType: string;
}

export interface PreprocessMediaInput {
  filePath: string;
  sha256: string;
  cacheDir: string;
  probeFn: (filePath: string) => Promise<MediaProbeSnapshot>;
  asr?: AsrTranscriber;
  vision?: VisionFrameSummarizer;
  extractKeyframesFn?: (filePath: string) => Promise<ExtractedKeyframe[]>;
  signal?: AbortSignal;
}

export type EditingPrivacyDecision =
  | { status: 'reviewed-safe'; verifiedNoMaskRequired: true }
  | { status: 'masked'; derivativePath: string; manifestPath: string; qcPath: string };

export interface EditingMediaInput {
  filePath: string;
  sha256: string;
  cacheDir: string;
  probeFn: (filePath: string) => Promise<MediaProbeSnapshot>;
  asr?: LocalWordAsrTranscriber;
  /** Configuration only. The library constructs its own pinned sandbox extractor. */
  keyframes?: Omit<SandboxedKeyframeOptions, 'execFileImpl'>;
  privacy: EditingPrivacyDecision;
  /** Trusted dependency supplied by C9 from the durable owner-review ledger. */
  approvalVerifier?: MaskApprovalVerifier;
  vision?: VisionClientOptions & { modelVersion?: string; allowRemote?: boolean };
  signal?: AbortSignal;
}

const KEYFRAME_PROMPT = 'Describe this video frame for an editor. Mention visible subjects, readable on-screen text, and the setting. Do not guess.';
const MAX_SUMMARY_CHARS = 2_000;
const MAX_KEYFRAMES = 24;

function fail(code: string): never {
  throw new Error(code);
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value: unknown, code: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(code);
  return value;
}

/** Pair `silence_start` / `silence_end` lines from `ffmpeg silencedetect` stderr. Unpaired starts are dropped. */
export function parseSilenceDetectStderr(stderr: string): SilenceInterval[] {
  const intervals: SilenceInterval[] = [];
  let open: number | undefined;
  const pattern = /silence_(start|end):\s*(-?\d+(?:\.\d+)?)/g;
  for (const match of stderr.matchAll(pattern)) {
    const which = match[1];
    const seconds = Number(match[2]);
    if (!Number.isFinite(seconds)) continue;
    if (which === 'start') {
      open = seconds;
      continue;
    }
    if (open === undefined) continue;
    if (open >= 0 && seconds >= open) intervals.push({ startSec: round3(open), endSec: round3(seconds) });
    open = undefined;
  }
  return intervals;
}

export function ffprobeArgv(filePath: string): string[] {
  return ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath];
}

export function silencedetectArgv(filePath: string): string[] {
  return ['-hide_banner', '-nostdin', '-i', filePath, '-af', 'silencedetect=noise=-40dB:d=0.3', '-f', 'null', '-'];
}

function numberValue(value: unknown): number | undefined {
  const numeric = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  return Number.isFinite(numeric) ? numeric : undefined;
}

/** Map `ffprobe -print_format json -show_format -show_streams` into the preprocessor snapshot. Audio-only input stays audio. */
export function summarizeFfprobe(probeJson: unknown): MediaProbeSnapshot {
  let parsed = probeJson;
  if (typeof probeJson === 'string') {
    try {
      parsed = JSON.parse(probeJson) as unknown;
    } catch {
      fail('MEDIA_PROBE_INVALID');
    }
  }
  const root = isRecord(parsed) ? parsed : undefined;
  if (!root) fail('MEDIA_PROBE_INVALID');
  const format = isRecord(root.format) ? root.format : undefined;
  const streams = Array.isArray(root.streams) ? root.streams.map((entry) => isRecord(entry) ? entry : undefined) : [];
  const video = streams.find((stream) => {
    if (!stream || stream.codec_type !== 'video') return false;
    const disposition = isRecord(stream.disposition) ? stream.disposition : undefined;
    return disposition?.attached_pic !== 1;
  });
  const audio = streams.find((stream) => stream?.codec_type === 'audio');
  const durationSec = numberValue(format?.duration) ?? numberValue(video?.duration) ?? numberValue(audio?.duration);
  const width = numberValue(video?.width);
  const height = numberValue(video?.height);
  const codec = typeof video?.codec_name === 'string' ? video.codec_name : '';
  const still = codec === 'png' || codec === 'mjpeg' || codec === 'webp';
  let kind: 'video' | 'audio' | 'image' = 'video';
  if (video && still && !audio && (durationSec === undefined || durationSec <= 0.05)) kind = 'image';
  else if (video && width !== undefined && height !== undefined) kind = 'video';
  else if (audio) kind = 'audio';
  else if (!video) kind = 'audio';
  return {
    kind,
    hasAudio: Boolean(audio),
    ...(durationSec !== undefined && durationSec >= 0 ? { durationSec: round3(durationSec) } : {}),
    ...(width !== undefined && height !== undefined && width > 0 && height > 0
      ? { width: Math.round(width), height: Math.round(height) } : {}),
  };
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe']);

function assertProbeBinary(binary: string): void {
  if (!binary || binary.includes('\0') || SHELLS.has(path.basename(binary).toLowerCase())) fail('MEDIA_PROBE_BINARY');
}

async function defaultProbeExec(file: string, args: readonly string[], options: { timeout: number; windowsHide: true; maxBuffer: number }): Promise<{ stdout: string; stderr: string }> {
  assertProbeBinary(file);
  if (args.some((arg) => arg === '-c' || arg === '--command' || arg.includes('\0'))) fail('MEDIA_PROBE_ARGV');
  return new Promise((resolve, reject) => {
    execFileCallback(file, args, {
      encoding: 'utf8',
      timeout: options.timeout,
      windowsHide: true,
      maxBuffer: options.maxBuffer,
    }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error('MEDIA_PROBE_FAILED'));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

export function createLocalProbeRunner(options: {
  ffprobeBin?: string;
  ffmpegBin?: string;
  timeoutMs?: number;
  execFileImpl?: WhisperExecFile;
} = {}): (filePath: string) => Promise<MediaProbeSnapshot> {
  const ffprobeBin = options.ffprobeBin ?? 'ffprobe';
  const ffmpegBin = options.ffmpegBin ?? 'ffmpeg';
  assertProbeBinary(ffprobeBin);
  assertProbeBinary(ffmpegBin);
  const exec = options.execFileImpl ?? defaultProbeExec;
  const timeout = options.timeoutMs ?? 30_000;
  if (!Number.isFinite(timeout) || timeout <= 0) fail('MEDIA_PROBE_TIMEOUT');
  return async (filePath: string) => {
    if (!filePath || filePath.includes('\0')) fail('MEDIA_PROBE_PATH');
    const probed = await exec(ffprobeBin, ffprobeArgv(filePath), { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    const silence = await exec(ffmpegBin, silencedetectArgv(filePath), { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    const summary = summarizeFfprobe(probed.stdout);
    return { ...summary, silenceStderr: silence.stderr, silences: parseSilenceDetectStderr(silence.stderr) };
  };
}

function inferKind(filePath: string, probe: MediaProbeSnapshot): 'video' | 'audio' | 'image' {
  if (probe.kind === 'video' || probe.kind === 'audio' || probe.kind === 'image') return probe.kind;
  const extension = path.extname(filePath).toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.webp'].includes(extension)) return 'image';
  if (['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg'].includes(extension)) return 'audio';
  if ((probe.width || probe.height) && (probe.durationSec ?? 0) > 0) return 'video';
  if ((probe.durationSec ?? 0) > 0) return 'audio';
  return 'video';
}

function absoluteSecrets(paths: readonly string[]): string[] {
  const secrets = new Set<string>();
  for (const candidate of paths) {
    if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) continue;
    const normalized = path.normalize(candidate);
    if (normalized === path.parse(normalized).root) continue;
    secrets.add(candidate);
    secrets.add(normalized);
  }
  return [...secrets].sort((left, right) => right.length - left.length);
}

export function redactHostPaths(text: string, extraPaths: readonly string[] = []): string {
  let out = text;
  for (const secret of absoluteSecrets(extraPaths)) out = out.split(secret).join('[path]');
  return redactHostPathShapes(out);
}

function redactText(text: string, secrets: readonly string[], cap = false): string {
  const cleaned = redactHostPaths(text, secrets);
  return cap ? cleaned.slice(0, MAX_SUMMARY_CHARS) : cleaned;
}

export function renderMediaMarkdown(brief: Omit<MediaBrief, 'markdownSummary'>): string {
  const lines = [
    '# Media brief',
    '',
    `- kind: ${brief.kind}`,
    `- sha256: ${brief.sha256}`,
  ];
  if (brief.durationSec !== undefined) lines.push(`- durationSec: ${brief.durationSec.toFixed(3)}`);
  if (brief.resolution) lines.push(`- resolution: ${brief.resolution.width}x${brief.resolution.height}`);
  lines.push(brief.silences.length === 0
    ? '- silences: none'
    : `- silences: ${brief.silences.map((interval) => `${interval.startSec.toFixed(3)}-${interval.endSec.toFixed(3)}`).join(', ')}`);
  if (brief.transcript) {
    lines.push('', '## Transcript', '', brief.transcript.plainText || '(empty)');
    if (brief.transcript.words) {
      lines.push('', '### Source words', '');
      for (const word of brief.transcript.words) {
        lines.push(`- ${word.startSec.toFixed(3)}-${word.endSec.toFixed(3)}s ${word.text}${word.confidence === undefined ? '' : ` (confidence ${word.confidence.toFixed(3)})`}`);
      }
    }
    if (brief.transcript.engine) {
      const engine = brief.transcript.engine;
      lines.push('', `- ASR: ${engine.engineId} ${engine.engineVersion}; ${engine.modelId} ${engine.modelVersion}`);
    }
    if (brief.transcript.timingCaution) {
      lines.push(`- Timing caution: word ends may lead audio by ~${brief.transcript.timingCaution.wordEndMayLeadSec.toFixed(1)}s; fillers may extend ~${brief.transcript.timingCaution.fillerMayExtendSec.toFixed(1)}s. Original timestamps retained.`);
    }
  }
  if (brief.shots) {
    lines.push('', '## Shots', '');
    for (const [index, shot] of brief.shots.entries()) lines.push(`- ${index + 1}: ${shot.startSec.toFixed(3)}-${shot.endSec.toFixed(3)}s [${shot.sourceSha256}]`);
  }
  if (brief.keyframes.length > 0) {
    lines.push('', '## Keyframes', '');
    for (const frame of brief.keyframes) {
      lines.push(`- ${frame.timeSec.toFixed(3)}s: ${frame.summary}`);
      if (frame.quality) lines.push(`  - blurdetect: ${frame.quality.blurScore ?? 'unmeasurable'}; exposure YAVG: ${frame.quality.exposureYAvg} (${frame.quality.exposure})`);
      if (frame.subject !== undefined) lines.push(`  - subject: ${frame.subject}; faces: ${frame.facesPresent ? 'yes' : 'no'}; screen text: ${frame.onScreenTextSummary ?? ''}`);
      if (frame.sourceSha256) lines.push(`  - source sha256: ${frame.sourceSha256}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

function assertSilences(value: unknown): SilenceInterval[] {
  if (!Array.isArray(value)) fail('MEDIA_CACHE_CORRUPT');
  return value.map((entry) => {
    if (!isRecord(entry)) fail('MEDIA_CACHE_CORRUPT');
    const startSec = finiteNumber(entry.startSec, 'MEDIA_CACHE_CORRUPT');
    const endSec = finiteNumber(entry.endSec, 'MEDIA_CACHE_CORRUPT');
    if (startSec < 0 || endSec < startSec) fail('MEDIA_CACHE_CORRUPT');
    return { startSec, endSec };
  });
}

function assertKeyframes(value: unknown, sha256: string): MediaKeyframe[] {
  if (!Array.isArray(value)) fail('MEDIA_CACHE_CORRUPT');
  return value.map((entry) => {
    if (!isRecord(entry) || typeof entry.summary !== 'string') fail('MEDIA_CACHE_CORRUPT');
    const timeSec = finiteNumber(entry.timeSec, 'MEDIA_CACHE_CORRUPT');
    if (timeSec < 0) fail('MEDIA_CACHE_CORRUPT');
    let quality: FrameQuality | undefined;
    if (entry.quality !== undefined) {
      if (!isRecord(entry.quality)) fail('MEDIA_CACHE_CORRUPT');
      const blur = entry.quality.blurScore;
      if (blur !== null && (typeof blur !== 'number' || !Number.isFinite(blur) || blur < 0)) fail('MEDIA_CACHE_CORRUPT');
      const yavg = finiteNumber(entry.quality.exposureYAvg, 'MEDIA_CACHE_CORRUPT');
      if (yavg < 0 || yavg > 255 || (entry.quality.exposure !== 'dark' && entry.quality.exposure !== 'balanced' && entry.quality.exposure !== 'bright')) fail('MEDIA_CACHE_CORRUPT');
      quality = { blurScore: blur, exposureYAvg: yavg, exposure: entry.quality.exposure };
    }
    if (entry.sourceSha256 !== undefined && entry.sourceSha256 !== sha256) fail('MEDIA_CACHE_CORRUPT');
    if (entry.subject !== undefined && typeof entry.subject !== 'string') fail('MEDIA_CACHE_CORRUPT');
    if (entry.facesPresent !== undefined && typeof entry.facesPresent !== 'boolean') fail('MEDIA_CACHE_CORRUPT');
    if (entry.onScreenTextSummary !== undefined && typeof entry.onScreenTextSummary !== 'string') fail('MEDIA_CACHE_CORRUPT');
    return {
      timeSec, summary: entry.summary,
      ...(entry.sourceSha256 ? { sourceSha256: entry.sourceSha256 } : {}),
      ...(quality ? { quality } : {}),
      ...(entry.subject !== undefined ? { subject: entry.subject } : {}),
      ...(entry.facesPresent !== undefined ? { facesPresent: entry.facesPresent } : {}),
      ...(entry.onScreenTextSummary !== undefined ? { onScreenTextSummary: entry.onScreenTextSummary } : {}),
    };
  });
}

function assertTranscript(value: unknown, sha256: string): AsrTranscript {
  if (!isRecord(value) || !Array.isArray(value.segments) || typeof value.srt !== 'string' || typeof value.plainText !== 'string') {
    fail('MEDIA_CACHE_CORRUPT');
  }
  const parseItem = (entry: unknown) => {
    if (!isRecord(entry) || typeof entry.text !== 'string') fail('MEDIA_CACHE_CORRUPT');
    const confidence = entry.confidence === undefined ? undefined : finiteNumber(entry.confidence, 'MEDIA_CACHE_CORRUPT');
    if (confidence !== undefined && (confidence < 0 || confidence > 1)) fail('MEDIA_CACHE_CORRUPT');
    if (entry.sourceSha256 !== undefined && entry.sourceSha256 !== sha256) fail('MEDIA_CACHE_CORRUPT');
    return {
      startSec: finiteNumber(entry.startSec, 'MEDIA_CACHE_CORRUPT'),
      endSec: finiteNumber(entry.endSec, 'MEDIA_CACHE_CORRUPT'),
      text: entry.text,
      ...(confidence !== undefined ? { confidence } : {}),
      ...(entry.sourceSha256 !== undefined ? { sourceSha256: sha256 } : {}),
    };
  };
  const segments = value.segments.map(parseItem);
  const words = value.words === undefined ? undefined : Array.isArray(value.words) ? value.words.map(parseItem) : fail('MEDIA_CACHE_CORRUPT');
  let engine: AsrTranscript['engine'];
  if (value.engine !== undefined) {
    if (!isRecord(value.engine) || value.engine.execution !== 'local'
      || ['engineId', 'engineVersion', 'modelId', 'modelVersion'].some((key) => typeof (value.engine as Record<string, unknown>)[key] !== 'string')) fail('MEDIA_CACHE_CORRUPT');
    engine = value.engine as unknown as NonNullable<AsrTranscript['engine']>;
  }
  let timingCaution: AsrTranscript['timingCaution'];
  if (value.timingCaution !== undefined) {
    if (!isRecord(value.timingCaution)) fail('MEDIA_CACHE_CORRUPT');
    timingCaution = {
      wordEndMayLeadSec: finiteNumber(value.timingCaution.wordEndMayLeadSec, 'MEDIA_CACHE_CORRUPT'),
      fillerMayExtendSec: finiteNumber(value.timingCaution.fillerMayExtendSec, 'MEDIA_CACHE_CORRUPT'),
    };
  }
  return { segments, ...(words ? { words } : {}), ...(engine ? { engine } : {}),
    ...(timingCaution ? { timingCaution } : {}), srt: value.srt, plainText: value.plainText };
}

function assertShots(value: unknown, sha256: string): SourceShot[] {
  if (!Array.isArray(value)) fail('MEDIA_CACHE_CORRUPT');
  return value.map((entry) => {
    if (!isRecord(entry) || entry.sourceSha256 !== sha256) fail('MEDIA_CACHE_CORRUPT');
    const startSec = finiteNumber(entry.startSec, 'MEDIA_CACHE_CORRUPT');
    const endSec = finiteNumber(entry.endSec, 'MEDIA_CACHE_CORRUPT');
    if (startSec < 0 || endSec <= startSec) fail('MEDIA_CACHE_CORRUPT');
    return { sourceSha256: sha256, startSec, endSec };
  });
}

function assertAnalysis(value: unknown): NonNullable<MediaBrief['analysis']> {
  if (!isRecord(value) || value.schemaVersion !== 2 || typeof value.cacheKey !== 'string' || !/^[a-f0-9]{64}$/.test(value.cacheKey)
    || (value.frameSource !== 'none' && value.frameSource !== 'masked' && value.frameSource !== 'reviewed-safe')) fail('MEDIA_CACHE_CORRUPT');
  if (value.keyframeVersion !== undefined && typeof value.keyframeVersion !== 'string') fail('MEDIA_CACHE_CORRUPT');
  if (value.maskedDerivativeSha256 !== undefined && (typeof value.maskedDerivativeSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.maskedDerivativeSha256))) fail('MEDIA_CACHE_CORRUPT');
  if (value.maskManifestSha256 !== undefined && (typeof value.maskManifestSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.maskManifestSha256))) fail('MEDIA_CACHE_CORRUPT');
  if (value.maskQcSha256 !== undefined && (typeof value.maskQcSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.maskQcSha256))) fail('MEDIA_CACHE_CORRUPT');
  if (value.frameSource === 'masked' && (value.maskedDerivativeSha256 === undefined
    || value.maskManifestSha256 === undefined || value.maskQcSha256 === undefined)) fail('MEDIA_CACHE_CORRUPT');
  if (value.asr !== undefined && (!isRecord(value.asr) || value.asr.execution !== 'local'
    || ['engineId', 'engineVersion', 'modelId', 'modelVersion'].some((key) => typeof (value.asr as Record<string, unknown>)[key] !== 'string'))) fail('MEDIA_CACHE_CORRUPT');
  if (value.visionModel !== undefined && (!isRecord(value.visionModel) || typeof value.visionModel.id !== 'string'
    || (value.visionModel.version !== undefined && typeof value.visionModel.version !== 'string'))) fail('MEDIA_CACHE_CORRUPT');
  return value as unknown as NonNullable<MediaBrief['analysis']>;
}

function assertBrief(value: unknown, sha256: string): MediaBrief {
  if (!isRecord(value) || value.sha256 !== sha256) fail('MEDIA_CACHE_CORRUPT');
  if (value.kind !== 'video' && value.kind !== 'audio' && value.kind !== 'image') fail('MEDIA_CACHE_CORRUPT');
  if (typeof value.markdownSummary !== 'string') fail('MEDIA_CACHE_CORRUPT');
  const durationSec = value.durationSec === undefined ? undefined : finiteNumber(value.durationSec, 'MEDIA_CACHE_CORRUPT');
  let resolution: MediaBrief['resolution'];
  if (value.resolution !== undefined) {
    if (!isRecord(value.resolution)) fail('MEDIA_CACHE_CORRUPT');
    const width = finiteNumber(value.resolution.width, 'MEDIA_CACHE_CORRUPT');
    const height = finiteNumber(value.resolution.height, 'MEDIA_CACHE_CORRUPT');
    resolution = { width, height };
  }
  return {
    sha256,
    kind: value.kind,
    ...(durationSec !== undefined ? { durationSec } : {}),
    ...(resolution ? { resolution } : {}),
    silences: assertSilences(value.silences),
    ...(value.transcript !== undefined ? { transcript: assertTranscript(value.transcript, sha256) } : {}),
    ...(value.shots !== undefined ? { shots: assertShots(value.shots, sha256) } : {}),
    ...(value.analysis !== undefined ? { analysis: assertAnalysis(value.analysis) } : {}),
    keyframes: assertKeyframes(value.keyframes, sha256),
    markdownSummary: value.markdownSummary,
  };
}

function redactBrief(brief: MediaBrief, secrets: readonly string[]): MediaBrief {
  const transcript = brief.transcript ? {
    ...brief.transcript,
    plainText: redactText(brief.transcript.plainText, secrets),
    srt: redactText(brief.transcript.srt, secrets),
    segments: brief.transcript.segments.map((segment) => ({ ...segment, text: redactText(segment.text, secrets) })),
    ...(brief.transcript.words ? { words: brief.transcript.words.map((word) => ({ ...word, text: redactText(word.text, secrets) })) } : {}),
    ...(brief.transcript.engine ? { engine: {
      ...brief.transcript.engine,
      engineId: redactText(brief.transcript.engine.engineId, secrets),
      engineVersion: redactText(brief.transcript.engine.engineVersion, secrets),
      modelId: redactText(brief.transcript.engine.modelId, secrets),
      modelVersion: redactText(brief.transcript.engine.modelVersion, secrets),
    } } : {}),
  } : undefined;
  const keyframes = brief.keyframes.map((frame) => ({ ...frame,
    summary: redactText(frame.summary, secrets, true),
    ...(frame.subject !== undefined ? { subject: redactText(frame.subject, secrets, true) } : {}),
    ...(frame.onScreenTextSummary !== undefined ? { onScreenTextSummary: redactText(frame.onScreenTextSummary, secrets, true) } : {}),
  }));
  const redacted: MediaBrief = {
    ...brief,
    ...(transcript ? { transcript } : {}),
    ...(brief.analysis ? { analysis: { ...brief.analysis,
      ...(brief.analysis.asr ? { asr: {
        ...brief.analysis.asr,
        engineId: redactText(brief.analysis.asr.engineId, secrets),
        engineVersion: redactText(brief.analysis.asr.engineVersion, secrets),
        modelId: redactText(brief.analysis.asr.modelId, secrets),
        modelVersion: redactText(brief.analysis.asr.modelVersion, secrets),
      } } : {}),
      ...(brief.analysis.keyframeVersion ? { keyframeVersion: redactText(brief.analysis.keyframeVersion, secrets) } : {}),
      ...(brief.analysis.visionModel ? { visionModel: {
        id: redactText(brief.analysis.visionModel.id, secrets),
        ...(brief.analysis.visionModel.version ? { version: redactText(brief.analysis.visionModel.version, secrets) } : {}),
      } } : {}),
    } } : {}),
    keyframes,
    markdownSummary: redactText(brief.markdownSummary, secrets),
  };
  return redacted;
}

async function readCache(cacheFile: string, sha256: string, secrets: readonly string[], analysisKey?: string): Promise<MediaBrief | undefined> {
  let stat;
  try {
    stat = await lstat(cacheFile);
  } catch (error) {
    const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined;
    if (code === 'ENOENT') return undefined;
    throw error;
  }
  if (stat.isSymbolicLink()) fail('MEDIA_CACHE_SYMLINK');
  if (!stat.isFile()) fail('MEDIA_CACHE_CORRUPT');
  const text = await readFile(cacheFile, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    fail('MEDIA_CACHE_CORRUPT');
  }
  const brief = assertBrief(parsed, sha256);
  if (analysisKey !== undefined && brief.analysis?.cacheKey !== analysisKey) fail('MEDIA_CACHE_CORRUPT');
  return redactBrief(brief, secrets);
}

async function writeCache(cacheDir: string, sha256: string, brief: MediaBrief, analysisKey?: string): Promise<void> {
  const dest = path.join(cacheDir, `${sha256}${analysisKey ? `-${analysisKey}` : ''}.json`);
  const tmp = path.join(cacheDir, `.${sha256}.${randomUUID()}.tmp`);
  await writeFile(tmp, `${JSON.stringify(brief)}\n`, { mode: 0o600, flag: 'wx' });
  try {
    await chmod(tmp, 0o600);
    await rename(tmp, dest);
    await chmod(dest, 0o600);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

/**
 * Content-addressed media brief. A cache hit reads `<cacheDir>/<sha256>.json` and does not call probe, ASR, or vision.
 * The JSON is written with `tmp` + `rename` and mode `0o600`. Host absolute paths are removed before it is stored.
 */
export async function preprocessMediaAsset(input: PreprocessMediaInput): Promise<MediaBrief> {
  const sha256 = input.sha256.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(sha256)) fail('MEDIA_PREPROCESS_HASH');
  if (!input.filePath || input.filePath.includes('\0') || !input.cacheDir || input.cacheDir.includes('\0')) {
    fail('MEDIA_PREPROCESS_PATH');
  }
  await mkdir(input.cacheDir, { recursive: true });
  const cacheStat = await lstat(input.cacheDir);
  if (cacheStat.isSymbolicLink() || !cacheStat.isDirectory()) fail('MEDIA_CACHE_SYMLINK');
  const secrets = absoluteSecrets([input.filePath, path.resolve(input.filePath), path.dirname(path.resolve(input.filePath)), input.cacheDir, path.resolve(input.cacheDir)]);
  const cacheFile = path.join(input.cacheDir, `${sha256}.json`);
  const cached = await readCache(cacheFile, sha256, secrets);
  if (cached) return cached;

  const probe = await input.probeFn(input.filePath);
  const kind = inferKind(input.filePath, probe);
  const silences = probe.silences ?? parseSilenceDetectStderr(probe.silenceStderr ?? '');
  const durationSec = probe.durationSec !== undefined && Number.isFinite(probe.durationSec) ? round3(probe.durationSec) : undefined;
  const resolution = probe.width !== undefined && probe.height !== undefined && probe.width > 0 && probe.height > 0
    ? { width: Math.round(probe.width), height: Math.round(probe.height) } : undefined;
  let transcript: AsrTranscript | undefined;
  if ((kind === 'video' || kind === 'audio') && input.asr) {
    transcript = await input.asr.transcribe({ filePath: input.filePath, ...(input.signal ? { signal: input.signal } : {}) });
  }
  const keyframes: MediaKeyframe[] = [];
  if ((kind === 'video' || kind === 'image') && input.vision && input.extractKeyframesFn) {
    const frames = await input.extractKeyframesFn(input.filePath);
    if (frames.length > MAX_KEYFRAMES) fail('MEDIA_KEYFRAME_LIMIT');
    for (const frame of frames) {
      if (!Number.isFinite(frame.timeSec) || frame.timeSec < 0 || !Buffer.isBuffer(frame.bytes)) fail('MEDIA_KEYFRAME_INVALID');
      const result = await input.vision.summarizeImage({
        bytes: frame.bytes,
        mimeType: frame.mimeType,
        prompt: KEYFRAME_PROMPT,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      keyframes.push({ timeSec: round3(frame.timeSec), summary: result.summary.trim() });
    }
  }
  const draft: Omit<MediaBrief, 'markdownSummary'> = {
    sha256,
    kind,
    ...(durationSec !== undefined ? { durationSec } : {}),
    ...(resolution ? { resolution } : {}),
    silences,
    ...(transcript ? { transcript } : {}),
    keyframes,
  };
  const withMarkdown: MediaBrief = { ...draft, markdownSummary: renderMediaMarkdown(draft) };
  const brief = redactBrief(withMarkdown, secrets);
  brief.markdownSummary = renderMediaMarkdown(brief);
  await writeCache(input.cacheDir, sha256, brief);
  return brief;
}

async function sha256File(filePath: string): Promise<string> {
  const stat = await lstat(filePath);
  if (!stat.isFile() || stat.isSymbolicLink()) fail('MEDIA_EDITING_FILE_INVALID');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

function parseFrameUnderstanding(text: string): { summary: string; subject: string; facesPresent: boolean; onScreenTextSummary: string } {
  let value: unknown;
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  try { value = JSON.parse(fenced?.[1] ?? trimmed) as unknown; } catch { fail('MEDIA_VISION_RESPONSE_INVALID'); }
  if (!isRecord(value) || typeof value.summary !== 'string' || typeof value.subject !== 'string'
    || typeof value.facesPresent !== 'boolean' || typeof value.onScreenTextSummary !== 'string'
    || !value.summary.trim() || !value.subject.trim()
    || [value.summary, value.subject, value.onScreenTextSummary].some((item) => (item as string).length > MAX_SUMMARY_CHARS)) {
    fail('MEDIA_VISION_RESPONSE_INVALID');
  }
  return { summary: value.summary.trim(), subject: value.subject.trim(),
    facesPresent: value.facesPresent, onScreenTextSummary: value.onScreenTextSummary.trim() };
}

const EDITING_VISION_PROMPT = 'Return only JSON with keys summary, subject, facesPresent (boolean), onScreenTextSummary. Describe visible subjects and setting briefly. Summarize on-screen text without transcribing names or accounts. If face presence is uncertain, report an error instead of guessing.';

/**
 * Opt-in, reviewable source-timecode brief. The live Feishu inbox continues to call
 * `preprocessMediaAsset`; C9 will wire this library after C1 owner review.
 */
export async function preprocessMediaAssetForEditing(input: EditingMediaInput): Promise<MediaBrief> {
  const sha256 = input.sha256?.trim().toLowerCase();
  if (!sha256 || !/^[a-f0-9]{64}$/.test(sha256)) fail('MEDIA_PREPROCESS_HASH');
  if (!input.filePath || input.filePath.includes('\0') || !input.cacheDir || input.cacheDir.includes('\0')) fail('MEDIA_PREPROCESS_PATH');
  if (await sha256File(input.filePath) !== sha256) fail('MEDIA_EDITING_SHA_MISMATCH');
  const privacy = input.privacy;
  if (!privacy || (privacy.status !== 'reviewed-safe' && privacy.status !== 'masked')) fail('MEDIA_PRIVACY_UNDECIDED');
  let framePath = input.filePath;
  let maskedDerivativeSha256: string | undefined;
  let maskManifestSha256: string | undefined;
  let maskQcSha256: string | undefined;
  let maskManifest: PrivacyMaskManifest | undefined;
  if (privacy.status === 'reviewed-safe') {
    if (privacy.verifiedNoMaskRequired !== true) fail('MEDIA_PRIVACY_UNDECIDED');
  } else {
    if (!privacy.derivativePath || !privacy.manifestPath || !privacy.qcPath || !input.approvalVerifier
      || path.resolve(privacy.derivativePath) === path.resolve(input.filePath)) {
      fail('MEDIA_MASK_REQUIRED');
    }
    let verified;
    try {
      verified = verifyC1MaskEvidence({ sourceSha256: sha256, derivativePath: privacy.derivativePath,
        manifestPath: privacy.manifestPath, qcPath: privacy.qcPath, approvalVerifier: input.approvalVerifier });
    } catch { fail('MEDIA_MASK_REQUIRED'); }
    maskedDerivativeSha256 = verified.binding.derivativeSha256;
    maskManifestSha256 = verified.binding.manifestSha256;
    maskQcSha256 = verified.binding.qcSha256;
    maskManifest = verified.manifest;
    framePath = privacy.derivativePath;
  }
  const asrId = input.asr?.identity;
  if (input.asr && (!asrId || asrId.execution !== 'local')) fail('MEDIA_ASR_LOCAL_REQUIRED');
  const tuple = input.vision ? resolveVisionTuple(input.vision.env ?? process.env, input.vision) : undefined;
  const visionVersion = input.vision?.modelVersion?.trim();
  if (visionVersion?.includes('\0')) fail('MEDIA_VISION_VERSION_REQUIRED');
  const localVision = tuple ? isLocalLoopbackOrHostUrl(tuple.baseUrl) : false;
  if (tuple && !localVision && (input.vision?.allowRemote !== true || privacy.status !== 'masked')) fail('MEDIA_VISION_REMOTE');
  // Do not pass an injected extractor or executor through. Only these declarative
  // settings reach the library-owned sandbox implementation.
  const keyframeAnalyzer = input.keyframes ? new SandboxedKeyframeAnalyzer({
    image: input.keyframes.image, dockerBin: input.keyframes.dockerBin,
    sceneThreshold: input.keyframes.sceneThreshold, intervalSec: input.keyframes.intervalSec,
    maxFrames: input.keyframes.maxFrames, timeoutMs: input.keyframes.timeoutMs, tempRoot: input.keyframes.tempRoot,
  }) : undefined;
  const keyframeVersion = keyframeAnalyzer?.version;
  const cacheable = !tuple || Boolean(visionVersion);
  const cacheKey = createHash('sha256').update(JSON.stringify({
    schemaVersion: 2, sha256, asr: asrId ?? null,
    keyframeVersion: keyframeVersion ?? null,
    visionBaseUrl: tuple?.baseUrl ?? null, visionModel: tuple?.model ?? null,
    visionVersion: visionVersion ?? null,
    frameSource: privacy.status,
    maskedDerivativeSha256: maskedDerivativeSha256 ?? null,
    maskManifestSha256: maskManifestSha256 ?? null,
    maskQcSha256: maskQcSha256 ?? null,
  })).digest('hex');
  await mkdir(input.cacheDir, { recursive: true });
  const cacheStat = await lstat(input.cacheDir);
  if (cacheStat.isSymbolicLink() || !cacheStat.isDirectory()) fail('MEDIA_CACHE_SYMLINK');
  const secrets = absoluteSecrets([input.filePath, path.resolve(input.filePath), path.dirname(path.resolve(input.filePath)),
    input.cacheDir, path.resolve(input.cacheDir), framePath, path.resolve(framePath), path.dirname(path.resolve(framePath)),
    ...(privacy.status === 'masked' ? [privacy.manifestPath, privacy.qcPath] : [])]);
  if (cacheable) {
    const cached = await readCache(path.join(input.cacheDir, `${sha256}-${cacheKey}.json`), sha256, secrets, cacheKey);
    if (cached) return cached;
  }

  const probe = await input.probeFn(input.filePath);
  const kind = inferKind(input.filePath, probe);
  if (kind === 'image') fail('MEDIA_EDITING_KIND_UNSUPPORTED');
  const durationSec = probe.durationSec;
  if (durationSec === undefined || !Number.isFinite(durationSec) || durationSec <= 0) fail('MEDIA_EDITING_DURATION_INVALID');
  const needsAsr = kind === 'audio' || (kind === 'video' && probe.hasAudio !== false);
  if (needsAsr && !input.asr) fail('MEDIA_ASR_LOCAL_REQUIRED');
  if (kind === 'video' && (!keyframeAnalyzer || !tuple)) fail('MEDIA_VIDEO_ANALYSIS_REQUIRED');
  if (kind === 'audio' && privacy.status === 'masked') fail('MEDIA_PRIVACY_DECISION_INVALID');
  let sourcedTranscript: AsrTranscript | undefined;
  if (needsAsr && input.asr && asrId) {
    const transcript = await input.asr.transcribe({ filePath: input.filePath, ...(input.signal ? { signal: input.signal } : {}) });
    if (!transcript.words || !transcript.engine || transcript.engine.execution !== 'local'
      || transcript.engine.engineId !== asrId.engineId || transcript.engine.engineVersion !== asrId.engineVersion
      || transcript.engine.modelId !== asrId.modelId || transcript.engine.modelVersion !== asrId.modelVersion) {
      fail('MEDIA_ASR_WORDS_REQUIRED');
    }
    if (transcript.segments.length > 0 && transcript.words.length === 0) fail('MEDIA_ASR_WORDS_REQUIRED');
    for (const item of [...transcript.segments, ...transcript.words]) {
      if (!Number.isFinite(item.startSec) || !Number.isFinite(item.endSec) || item.startSec < 0
        || item.endSec < item.startSec || item.endSec > durationSec + 0.25
        || (item.confidence !== undefined && (!Number.isFinite(item.confidence) || item.confidence < 0 || item.confidence > 1))) {
        fail('MEDIA_ASR_TIMING_INVALID');
      }
    }
    sourcedTranscript = {
      ...transcript,
      segments: transcript.segments.map((segment) => ({ ...segment, sourceSha256: sha256 })),
      words: transcript.words.map((word) => ({ ...word, sourceSha256: sha256 })),
    };
  }
  const shots: SourceShot[] = [];
  const keyframes: MediaKeyframe[] = [];
  if (kind === 'video' && keyframeAnalyzer && tuple && input.vision) {
    const underlyingFetch = input.vision.fetchImpl ?? fetch;
    const permittedOrigin = new URL(tuple.baseUrl).origin;
    const guardedFetch: typeof fetch = async (url, init) => {
      const target = new URL(String(url));
      if (target.origin !== permittedOrigin || (!localVision && (input.vision?.allowRemote !== true || privacy.status !== 'masked'))
        || (localVision && !isLocalLoopbackOrHostUrl(target.toString()))) fail('MEDIA_VISION_REMOTE');
      const response = await underlyingFetch(url, { ...init, redirect: 'error' });
      if (response.redirected || (response.url && new URL(response.url).origin !== permittedOrigin)
        || (response.status >= 300 && response.status < 400)) fail('MEDIA_VISION_REDIRECT');
      return response;
    };
    const client = new VisionClient({ ...input.vision, ...tuple, env: {}, fetchImpl: guardedFetch });
    const analyzed = await keyframeAnalyzer.analyze({ filePath: framePath, sourceSha256: sha256, durationSec,
      ...(maskManifest ? { maskManifest } : {}), ...(input.signal ? { signal: input.signal } : {}) });
    if (!Array.isArray(analyzed.shots) || !Array.isArray(analyzed.frames) || analyzed.frames.length > 256) fail('MEDIA_KEYFRAME_INVALID');
    for (const shot of analyzed.shots) {
      if (shot.sourceSha256 !== sha256 || !Number.isFinite(shot.startSec) || !Number.isFinite(shot.endSec)
        || shot.startSec < 0 || shot.endSec <= shot.startSec || shot.endSec > durationSec + 0.001) fail('MEDIA_SHOT_INVALID');
      shots.push(shot);
    }
    if (shots.length === 0 || Math.abs(shots[0]!.startSec) > 0.001
      || Math.abs(shots[shots.length - 1]!.endSec - durationSec) > 0.01
      || shots.some((shot, index) => index > 0 && Math.abs(shot.startSec - shots[index - 1]!.endSec) > 0.001)) {
      fail('MEDIA_SHOT_INVALID');
    }
    for (const frame of analyzed.frames) {
      if (frame.sourceSha256 !== sha256 || frame.frameSourceSha256 !== (maskedDerivativeSha256 ?? sha256)
        || !Number.isFinite(frame.timeSec) || frame.timeSec < 0 || frame.timeSec >= durationSec
        || !Buffer.isBuffer(frame.bytes) || frame.mimeType !== 'image/png' || !frame.quality
        || (frame.quality.blurScore !== null && (!Number.isFinite(frame.quality.blurScore) || frame.quality.blurScore < 0))
        || !Number.isFinite(frame.quality.exposureYAvg) || frame.quality.exposureYAvg < 0
        || frame.quality.exposureYAvg > 255) fail('MEDIA_KEYFRAME_INVALID');
      const result = await client.summarizeImage({ bytes: frame.bytes, mimeType: frame.mimeType,
        prompt: EDITING_VISION_PROMPT, ...(input.signal ? { signal: input.signal } : {}) });
      const understood = parseFrameUnderstanding(result.summary);
      keyframes.push({ timeSec: frame.timeSec, sourceSha256: sha256, quality: frame.quality, ...understood });
    }
    if (shots.some((shot) => !keyframes.some((frame) => Math.abs(frame.timeSec - shot.startSec) <= 0.001))) fail('MEDIA_KEYFRAME_MISSING_SHOT');
  }
  const draft: Omit<MediaBrief, 'markdownSummary'> = {
    sha256, kind, durationSec: round3(durationSec),
    ...(probe.width && probe.height ? { resolution: { width: Math.round(probe.width), height: Math.round(probe.height) } } : {}),
    silences: probe.silences ?? parseSilenceDetectStderr(probe.silenceStderr ?? ''),
    ...(sourcedTranscript ? { transcript: sourcedTranscript } : {}),
    ...(kind === 'video' ? { shots } : {}), keyframes,
    analysis: { schemaVersion: 2, cacheKey, ...(sourcedTranscript && asrId ? { asr: asrId } : {}),
      ...(keyframeVersion ? { keyframeVersion } : {}),
      ...(tuple ? { visionModel: { id: tuple.model, ...(visionVersion ? { version: visionVersion } : {}) } } : {}),
      frameSource: kind === 'audio' ? 'none' : privacy.status,
      ...(maskedDerivativeSha256 ? { maskedDerivativeSha256 } : {}),
      ...(maskManifestSha256 ? { maskManifestSha256 } : {}),
      ...(maskQcSha256 ? { maskQcSha256 } : {}) },
  };
  const brief = redactBrief({ ...draft, markdownSummary: renderMediaMarkdown(draft) }, secrets);
  brief.markdownSummary = renderMediaMarkdown(brief);
  if (cacheable) await writeCache(input.cacheDir, sha256, brief, cacheKey);
  return brief;
}
