import { randomUUID } from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AsrTranscript, AsrTranscriber, WhisperExecFile } from './asr-client.js';

export interface SilenceInterval {
  startSec: number;
  endSec: number;
}

export interface MediaProbeSnapshot {
  kind?: 'video' | 'audio' | 'image';
  durationSec?: number;
  width?: number;
  height?: number;
  silenceStderr?: string;
  silences?: SilenceInterval[];
}

export interface MediaKeyframe {
  timeSec: number;
  summary: string;
}

export interface MediaBrief {
  sha256: string;
  kind: 'video' | 'audio' | 'image';
  durationSec?: number;
  resolution?: { width: number; height: number };
  silences: SilenceInterval[];
  transcript?: AsrTranscript;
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
  out = out.replace(/(?:^|(?<=\s|["'`(]))(?:\/(?:Users|home|private|tmp|var|opt|usr|srv|Volumes)\/[^\s"'`)<>]+|[A-Za-z]:\\[^\s"'`)<>]+)/g, '[path]');
  return out;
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
  }
  if (brief.keyframes.length > 0) {
    lines.push('', '## Keyframes', '');
    for (const frame of brief.keyframes) lines.push(`- ${frame.timeSec.toFixed(3)}s: ${frame.summary}`);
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

function assertKeyframes(value: unknown): MediaKeyframe[] {
  if (!Array.isArray(value)) fail('MEDIA_CACHE_CORRUPT');
  return value.map((entry) => {
    if (!isRecord(entry) || typeof entry.summary !== 'string') fail('MEDIA_CACHE_CORRUPT');
    const timeSec = finiteNumber(entry.timeSec, 'MEDIA_CACHE_CORRUPT');
    if (timeSec < 0) fail('MEDIA_CACHE_CORRUPT');
    return { timeSec, summary: entry.summary };
  });
}

function assertTranscript(value: unknown): AsrTranscript {
  if (!isRecord(value) || !Array.isArray(value.segments) || typeof value.srt !== 'string' || typeof value.plainText !== 'string') {
    fail('MEDIA_CACHE_CORRUPT');
  }
  const segments = value.segments.map((entry) => {
    if (!isRecord(entry) || typeof entry.text !== 'string') fail('MEDIA_CACHE_CORRUPT');
    return {
      startSec: finiteNumber(entry.startSec, 'MEDIA_CACHE_CORRUPT'),
      endSec: finiteNumber(entry.endSec, 'MEDIA_CACHE_CORRUPT'),
      text: entry.text,
    };
  });
  return { segments, srt: value.srt, plainText: value.plainText };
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
    ...(value.transcript !== undefined ? { transcript: assertTranscript(value.transcript) } : {}),
    keyframes: assertKeyframes(value.keyframes),
    markdownSummary: value.markdownSummary,
  };
}

function redactBrief(brief: MediaBrief, secrets: readonly string[]): MediaBrief {
  const transcript = brief.transcript ? {
    ...brief.transcript,
    plainText: redactText(brief.transcript.plainText, secrets),
    srt: redactText(brief.transcript.srt, secrets),
    segments: brief.transcript.segments.map((segment) => ({ ...segment, text: redactText(segment.text, secrets) })),
  } : undefined;
  const keyframes = brief.keyframes.map((frame) => ({ ...frame, summary: redactText(frame.summary, secrets, true) }));
  const redacted: MediaBrief = {
    ...brief,
    ...(transcript ? { transcript } : {}),
    keyframes,
    markdownSummary: redactText(brief.markdownSummary, secrets),
  };
  return redacted;
}

async function readCache(cacheFile: string, sha256: string, secrets: readonly string[]): Promise<MediaBrief | undefined> {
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
  return redactBrief(assertBrief(parsed, sha256), secrets);
}

async function writeCache(cacheDir: string, sha256: string, brief: MediaBrief): Promise<void> {
  const dest = path.join(cacheDir, `${sha256}.json`);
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
