import path from 'node:path';
import { editPlanDurationSec, validateEditPlan, type EditClip, type EditPlan, type EditTitleCard } from './edl-schema.js';

/** Image contract: the media-ffmpeg rootfs contains this font. The compiler never shells out. */
export const MEDIA_FFMPEG_FONT = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
export const MEDIA_OUTPUT = {
  video: 'final-video.mp4',
  contactSheet: 'preview-sheet.jpg',
  cover: 'cover.jpg',
  captions: 'captions.srt',
} as const;

export interface CompiledFfmpegArgs {
  renderArgs: string[];
  contactSheetArgs: string[];
  coverArgs?: string[];
}
export interface MediaSandboxSpec {
  image: string;
  inputsDir: string;
  outputsDir: string;
  commandArgs: readonly string[];
  memoryLimit?: string;
  cpuLimit?: string;
  outputsReadOnly?: boolean;
}
export interface MediaProbeExpectations {
  minDurationSec?: number;
  maxDurationSec?: number;
  requireAudio?: boolean;
  minWidth?: number;
  minHeight?: number;
}
export interface MediaProbeSummary {
  durationSec: number;
  width: number;
  height: number;
  hasAudio: boolean;
  videoCodec: string;
  audioCodec?: string;
}
export interface MediaProbeReport {
  ok: boolean;
  issues: string[];
  summary?: MediaProbeSummary;
}

const PINNED_IMAGE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*@sha256:[a-f0-9]{64}$/;

function fail(code: string): never {
  throw new Error(code);
}

function decimal(value: number): string {
  if (!Number.isFinite(value) || value < 0) fail('MEDIA_FILTER_INVALID');
  return value.toFixed(3).replace(/0+$/, '').replace(/\.$/, '') || '0';
}

function escapeDrawtext(value: string): string {
  return value.replace(/[\\'%:,;[\]]/g, (char) => `\\${char}`);
}

function escapeFilterPath(value: string): string {
  return value.replace(/\\/g, '/').replace(/'/g, "\\'").replace(/:/g, '\\:').replace(/ /g, '\\ ');
}

function absoluteDir(value: string): string {
  if (typeof value !== 'string' || !path.isAbsolute(value)) fail('MEDIA_PATH_INVALID');
  if (/[\0\r\n'`;$|&<>,[\] ]/.test(value) || value.split(path.sep).includes('..')) fail('MEDIA_PATH_INVALID');
  return path.resolve(value);
}

function thumbnailSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, 480 / Math.max(width, height));
  return {
    width: Math.max(2, Math.round(width * scale / 2) * 2),
    height: Math.max(2, Math.round(height * scale / 2) * 2),
  };
}

function containedFile(root: string, relativePath: string): string {
  const base = absoluteDir(root);
  const parts = relativePath.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) fail('MEDIA_PATH_ESCAPE');
  const full = path.resolve(base, ...parts);
  const relative = path.relative(base, full);
  if (relative.startsWith('..') || path.isAbsolute(relative)) fail('MEDIA_PATH_ESCAPE');
  return full;
}

function outputFile(outputsDir: string, name: string): string {
  return path.join(absoluteDir(outputsDir), name);
}

function titleFilter(index: number, card: EditTitleCard, width: number, height: number, fps: number): string {
  const draws = [
    `drawtext=fontfile=${MEDIA_FFMPEG_FONT}:text=${escapeDrawtext(card.text)}:fontsize=64:fontcolor=white:x=(w-text_w)/2:y=(h-text_h)/2`,
  ];
  if (card.subtitle) {
    draws.push(`drawtext=fontfile=${MEDIA_FFMPEG_FONT}:text=${escapeDrawtext(card.subtitle)}:fontsize=32:fontcolor=0xD1D5DB:x=(w-text_w)/2:y=(h/2+48)`);
  }
  return `[${index}:v]format=yuv420p,setsar=1,fps=${fps},${draws.join(',')}[vtitle]`;
}

function clipVideo(index: number, clip: EditClip, label: string, width: number, height: number, fps: number): string {
  const duration = clip.endSec - clip.startSec;
  const fade = clip.transition === 'fade' && duration > 0.8 ? ',fade=t=in:st=0:d=0.4' : '';
  return `[${index}:v]trim=start=${decimal(clip.startSec)}:end=${decimal(clip.endSec)},setpts=PTS-STARTPTS,scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,fps=${fps},format=yuv420p,setsar=1${fade}[${label}]`;
}

function clipAudio(index: number, clip: EditClip, label: string): string {
  const duration = decimal(clip.endSec - clip.startSec);
  const silence = clip.trimSilence
    ? ',silenceremove=start_periods=1:start_duration=0.2:start_threshold=-40dB:stop_periods=1:stop_duration=0.3:stop_threshold=-40dB'
    : '';
  const fade = clip.transition === 'fade' && clip.endSec - clip.startSec > 0.8 ? ',afade=t=in:st=0:d=0.4' : '';
  return `[${index}:a]atrim=start=${decimal(clip.startSec)}:end=${decimal(clip.endSec)},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo${silence}${fade},apad=whole_dur=${duration}[${label}]`;
}

/**
 * Pure argv compiler. `inputsDir` and `outputsDir` are the paths ffmpeg itself will open
 * (`/inputs` and `/outputs` inside the sandbox). Write `captions.srt` before the render argv runs.
 * Pass the result to `execFile('ffmpeg', args)`. Never join it into a shell string.
 */
export function compileFfmpegArgs(plan: EditPlan, paths: { inputsDir: string; outputsDir: string }): CompiledFfmpegArgs {
  const normalized = validateEditPlan(plan);
  const width = normalized.resolution?.width;
  const height = normalized.resolution?.height;
  const fps = normalized.fps;
  if (!width || !height || !fps) fail('EDL_INVALID_RESOLUTION');
  const inputsDir = absoluteDir(paths.inputsDir);
  const outputsDir = absoluteDir(paths.outputsDir);
  const args = ['-y', '-hide_banner', '-nostdin'];
  const filters: string[] = [];
  const videoLabels: string[] = [];
  const audioLabels: string[] = [];
  let inputIndex = 0;

  if (normalized.titleCard) {
    const titleSeconds = decimal(normalized.titleCard.durationSec ?? 3);
    args.push('-f', 'lavfi', '-t', titleSeconds, '-i', `color=c=0x111827:s=${width}x${height}:r=${fps}`);
    filters.push(titleFilter(inputIndex, normalized.titleCard, width, height, fps));
    filters.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${titleSeconds},asetpts=PTS-STARTPTS[atitle]`);
    videoLabels.push('vtitle');
    audioLabels.push('atitle');
    inputIndex += 1;
  }

  normalized.clips.forEach((clip, clipIndex) => {
    args.push('-i', containedFile(inputsDir, clip.source));
    const videoLabel = `v${clipIndex}`;
    const audioLabel = `a${clipIndex}`;
    filters.push(clipVideo(inputIndex, clip, videoLabel, width, height, fps));
    filters.push(clipAudio(inputIndex, clip, audioLabel));
    videoLabels.push(videoLabel);
    audioLabels.push(audioLabel);
    inputIndex += 1;
  });

  if (normalized.bgm) {
    args.push('-i', containedFile(inputsDir, normalized.bgm.source));
    filters.push(`[${inputIndex}:a]atrim=0:${decimal(editPlanDurationSec(normalized))},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${decimal(normalized.bgm.volumeRatio)}[bgm]`);
  }

  const pairs = videoLabels.map((label, index) => {
    const audio = audioLabels[index];
    if (!audio) fail('MEDIA_FILTER_INVALID');
    return `[${label}][${audio}]`;
  }).join('');
  filters.push(`${pairs}concat=n=${videoLabels.length}:v=1:a=1[vcat][acat]`);
  let videoOut = 'vcat';
  if (normalized.subtitles && normalized.subtitles.length > 0) {
    filters.push(`[vcat]subtitles=filename='${escapeFilterPath(outputFile(outputsDir, MEDIA_OUTPUT.captions))}'[vsub]`);
    videoOut = 'vsub';
  }
  let audioOut = 'acat';
  if (normalized.bgm) {
    filters.push('[acat][bgm]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[aout]');
    audioOut = 'aout';
  }

  const videoPath = outputFile(outputsDir, MEDIA_OUTPUT.video);
  args.push(
    '-filter_complex', filters.join(';'),
    '-map', `[${videoOut}]`,
    '-map', `[${audioOut}]`,
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '20',
    '-pix_fmt', 'yuv420p',
    '-r', String(fps),
    '-c:a', 'aac',
    '-b:a', '160k',
    '-ar', '48000',
    '-ac', '2',
    '-movflags', '+faststart',
    videoPath,
  );

  const durationSec = editPlanDurationSec(normalized);
  const thumb = thumbnailSize(width, height);
  const thumbW = thumb.width;
  const thumbH = thumb.height;
  const contactSheetArgs = [
    '-y', '-hide_banner', '-nostdin', '-an',
    '-i', videoPath,
    '-vf', `fps=${decimal(9 / durationSec)},scale=${thumbW}:${thumbH}:force_original_aspect_ratio=decrease,pad=${thumbW}:${thumbH}:(ow-iw)/2:(oh-ih)/2:color=black,tile=3x3:padding=4:margin=4:color=black`,
    '-frames:v', '1',
    '-q:v', '3',
    outputFile(outputsDir, MEDIA_OUTPUT.contactSheet),
  ];
  const compiled: CompiledFfmpegArgs = { renderArgs: args, contactSheetArgs };
  if (normalized.coverFrameSec !== undefined) {
    compiled.coverArgs = [
      '-y', '-hide_banner', '-nostdin', '-an',
      '-ss', decimal(normalized.coverFrameSec),
      '-i', videoPath,
      '-frames:v', '1',
      '-q:v', '2',
      outputFile(outputsDir, MEDIA_OUTPUT.cover),
    ];
  }
  return compiled;
}

function memoryFlag(limit: string | undefined): string {
  const value = limit ?? '2g';
  if (!/^(?:128|256|512|1024)m$|^[12]g$/.test(value)) fail('MEDIA_SANDBOX_LIMIT_INVALID');
  return `--memory=${value}`;
}

function cpuFlag(limit: string | undefined): string {
  const value = limit ?? '2';
  if (!/^(?:0\.5|1|1\.5|2)$/.test(value)) fail('MEDIA_SANDBOX_LIMIT_INVALID');
  return `--cpus=${value}`;
}

function sandboxDir(value: string): string {
  if (typeof value !== 'string' || !path.isAbsolute(value)) fail('MEDIA_SANDBOX_PATH_INVALID');
  if (/[\0\r\n,]/.test(value) || value.split(path.sep).includes('..')) fail('MEDIA_SANDBOX_PATH_INVALID');
  const resolved = path.resolve(value);
  if (resolved === path.parse(resolved).root) fail('MEDIA_SANDBOX_PATH_INVALID');
  return resolved;
}

function sandboxCommand(args: readonly string[]): string[] {
  if (!Array.isArray(args) || args.length < 2 || args.length > 256) fail('MEDIA_SANDBOX_COMMAND_INVALID');
  const copy: string[] = [];
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.length === 0 || arg.length > 16_000 || /[\0\r\n]/.test(arg)) {
      fail('MEDIA_SANDBOX_COMMAND_INVALID');
    }
    copy.push(arg);
  }
  const bin = copy[0];
  if (bin !== 'ffmpeg' && bin !== 'ffprobe') fail('MEDIA_SANDBOX_COMMAND_INVALID');
  return copy;
}

/**
 * `docker run` argv for a rootless media container. The image must be `name@sha256:<64 hex>`.
 * Host directories are bind-mounted at `/inputs` (read-only) and `/outputs` (read-write).
 */
export function buildMediaSandboxDockerArgs(spec: MediaSandboxSpec): string[] {
  if (typeof spec.image !== 'string' || !PINNED_IMAGE.test(spec.image)) fail('MEDIA_IMAGE_NOT_PINNED');
  const inputs = sandboxDir(spec.inputsDir);
  const outputs = sandboxDir(spec.outputsDir);
  if (inputs === outputs) fail('MEDIA_SANDBOX_PATH_INVALID');
  return [
    'run', '--rm', '--pull=never',
    '--network=none',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    '--user=65534:65534',
    '--pids-limit=128',
    memoryFlag(spec.memoryLimit),
    cpuFlag(spec.cpuLimit),
    '--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=64m',
    '--env=HOME=/tmp',
    '--mount', `type=bind,source=${inputs},target=/inputs,readonly`,
    '--mount', `type=bind,source=${outputs},target=/outputs${spec.outputsReadOnly ? ',readonly' : ''}`,
    '--workdir=/outputs',
    spec.image,
    ...sandboxCommand(spec.commandArgs),
  ];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function numberValue(value: unknown): number | undefined {
  const numeric = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  return Number.isFinite(numeric) ? numeric : undefined;
}

function codecName(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-z0-9_]+$/.test(value) ? value : undefined;
}

/** `media_probe_valid`: parse `ffprobe -print_format json -show_format -show_streams` and fail closed. */
export function validateMediaProbe(probeJson: unknown, expectations: MediaProbeExpectations = {}): MediaProbeReport {
  let parsed = probeJson;
  if (typeof probeJson === 'string') {
    try { parsed = JSON.parse(probeJson) as unknown; }
    catch { return { ok: false, issues: ['PROBE_INVALID_JSON'] }; }
  }
  const root = asRecord(parsed);
  if (!root) return { ok: false, issues: ['PROBE_INVALID_JSON'] };
  const format = asRecord(root.format);
  const streams = Array.isArray(root.streams) ? root.streams : undefined;
  if (!format || !streams) {
    const issues = [!format ? 'PROBE_MISSING_FORMAT' : '', !streams ? 'PROBE_MISSING_STREAMS' : ''].filter(Boolean);
    return { ok: false, issues };
  }
  const issues: string[] = [];
  const formatName = format.format_name;
  if (typeof formatName !== 'string' || formatName.trim() === '') issues.push('PROBE_CORRUPT');
  const size = numberValue(format.size);
  if (size !== undefined && size <= 0) issues.push('PROBE_ZERO_BYTES');
  const video = streams.map(asRecord).find((stream) => stream?.codec_type === 'video');
  const audio = streams.map(asRecord).find((stream) => stream?.codec_type === 'audio');
  const duration = numberValue(format.duration) ?? numberValue(video?.duration);
  if (duration === undefined || duration <= 0) issues.push('PROBE_ZERO_DURATION');
  const width = numberValue(video?.width);
  const height = numberValue(video?.height);
  const videoCodec = codecName(video?.codec_name);
  if (!video || !videoCodec || width === undefined || height === undefined || width <= 0 || height <= 0
    || !Number.isInteger(width) || !Number.isInteger(height)) {
    issues.push(video ? 'PROBE_CORRUPT_VIDEO' : 'PROBE_MISSING_VIDEO');
  }
  const audioCodec = codecName(audio?.codec_name);
  const hasAudio = Boolean(audio && audioCodec);
  if (audio && !audioCodec) issues.push('PROBE_CORRUPT_AUDIO');
  if (expectations.requireAudio && !hasAudio) issues.push('PROBE_MISSING_AUDIO');
  if (width !== undefined && expectations.minWidth !== undefined && width < expectations.minWidth) issues.push('PROBE_RESOLUTION_TOO_SMALL');
  if (height !== undefined && expectations.minHeight !== undefined && height < expectations.minHeight) issues.push('PROBE_RESOLUTION_TOO_SMALL');
  if (duration !== undefined && duration > 0) {
    if ((expectations.minDurationSec !== undefined && duration + 0.001 < expectations.minDurationSec)
      || (expectations.maxDurationSec !== undefined && duration - 0.001 > expectations.maxDurationSec)) {
      issues.push('PROBE_DURATION_OUT_OF_RANGE');
    }
  }
  const unique = [...new Set(issues)];
  const summary = duration !== undefined && width !== undefined && height !== undefined && videoCodec
    ? { durationSec: duration, width, height, hasAudio, videoCodec, ...(audioCodec ? { audioCodec } : {}) }
    : undefined;
  return { ok: unique.length === 0, issues: unique, ...(summary ? { summary } : {}) };
}
