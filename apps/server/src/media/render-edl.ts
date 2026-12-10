import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import path from 'node:path';
import {
  editPlanDurationSec, editPlanV2DurationSec, validateEditPlan, validateEditPlanV2,
  type EditClip, type EditPlan, type EditPlanV2, type EditTitleCard, type EdlV2Source, type EdlV2VideoSegment,
} from './edl-schema.js';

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
/** Host-only evidence supplied by a trusted C9 ledger, never by model-authored EDL JSON. */
export interface EdlV2MaskEvidence {
  hostInputsDir: string;
  records: Record<string, {
    manifestPath: string;
    qcPath: string;
    ownerReviewStatus: 'APPROVED' | 'PENDING_OWNER_REVIEW' | 'REJECTED';
  }>;
}
export interface MediaCompilePaths {
  inputsDir: string;
  outputsDir: string;
  v2MaskEvidence?: EdlV2MaskEvidence;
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

function hashedRegularFile(file: string, maxBytes: number, keepBytes = false): { sha256: string; bytes?: Buffer } {
  try {
    if (typeof file !== 'string' || !path.isAbsolute(file)) fail('EDL_V2_MASK_EVIDENCE_INVALID');
    const before = lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || before.size <= 0 || before.size > maxBytes) fail('EDL_V2_MASK_EVIDENCE_INVALID');
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) fail('EDL_V2_MASK_EVIDENCE_INVALID');
      const hash = createHash('sha256');
      const buffer = Buffer.allocUnsafe(64 * 1024);
      const chunks: Buffer[] = [];
      let total = 0;
      for (;;) {
        const count = readSync(fd, buffer, 0, buffer.length, null);
        if (count === 0) break;
        total += count;
        if (total > maxBytes) fail('EDL_V2_MASK_EVIDENCE_INVALID');
        hash.update(buffer.subarray(0, count));
        if (keepBytes) chunks.push(Buffer.from(buffer.subarray(0, count)));
      }
      if (total !== before.size) fail('EDL_V2_MASK_EVIDENCE_INVALID');
      return { sha256: hash.digest('hex'), ...(keepBytes ? { bytes: Buffer.concat(chunks) } : {}) };
    } finally { closeSync(fd); }
  } catch (error) {
    if (error instanceof Error && error.message === 'EDL_V2_MASK_EVIDENCE_INVALID') throw error;
    fail('EDL_V2_MASK_EVIDENCE_INVALID');
  }
}

function evidenceJson(file: string, expectedSha: string): Record<string, unknown> {
  const result = hashedRegularFile(file, 1_000_000, true);
  if (result.sha256 !== expectedSha) fail('EDL_V2_MASK_MISMATCH');
  try {
    const parsed: unknown = JSON.parse(result.bytes!.toString('utf8'));
    const record = asRecord(parsed);
    if (!record) fail('EDL_V2_MASK_EVIDENCE_INVALID');
    return record;
  } catch (error) {
    if (error instanceof Error && error.message === 'EDL_V2_MASK_EVIDENCE_INVALID') throw error;
    fail('EDL_V2_MASK_EVIDENCE_INVALID');
  }
}

function verifyV2MaskedSource(source: EdlV2Source, evidence: EdlV2MaskEvidence | undefined): void {
  const mask = source.privacy.mask;
  if (!mask) fail('EDL_V2_MASK_REQUIRED');
  if (!evidence || !Object.hasOwn(evidence.records ?? {}, source.id)) fail('EDL_V2_MASK_VERIFICATION_REQUIRED');
  const record = evidence.records[source.id]!;
  if (!record || typeof record !== 'object') fail('EDL_V2_MASK_VERIFICATION_REQUIRED');
  if (record.ownerReviewStatus !== 'APPROVED') fail('EDL_V2_MASK_NOT_APPROVED');
  const manifest = evidenceJson(record.manifestPath, mask.manifestSha256);
  const qc = evidenceJson(record.qcPath, mask.qcSha256);
  if (manifest.schemaVersion !== 1 || manifest.sourceSha256 !== mask.sourceSha256
    || manifest.mask !== 'opaque-black' || !Array.isArray(manifest.segments) || manifest.segments.length === 0
    || qc.schemaVersion !== 1 || qc.status !== 'PASS' || qc.derivativeSha256 !== mask.derivativeSha256) {
    fail('EDL_V2_MASK_MISMATCH');
  }
  try {
    const root = absoluteDir(evidence.hostInputsDir);
    if (!lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink()) fail('EDL_V2_MASK_EVIDENCE_INVALID');
    const rootReal = realpathSync(root);
    const actualInput = containedFile(root, source.path);
    const relative = path.relative(rootReal, realpathSync(actualInput));
    if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      fail('EDL_V2_MASK_EVIDENCE_INVALID');
    }
    if (hashedRegularFile(actualInput, 2_147_483_648).sha256 !== mask.derivativeSha256) fail('EDL_V2_MASK_INPUT_MISMATCH');
  } catch (error) {
    if (error instanceof Error && /^EDL_V2_MASK_/.test(error.message)) throw error;
    fail('EDL_V2_MASK_EVIDENCE_INVALID');
  }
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
export function compileFfmpegArgs(plan: EditPlan | EditPlanV2, paths: MediaCompilePaths): CompiledFfmpegArgs {
  if (plan.schemaVersion === 2) return compileFfmpegArgsV2(plan, paths);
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

interface V2VideoPiece {
  segment: EdlV2VideoSegment;
  startMs: number;
  endMs: number;
  holdOf?: number;
}

/** Higher numbered tracks cover lower tracks. Holds clone the last visible frame. */
function v2VideoPieces(plan: EditPlanV2): V2VideoPiece[] {
  const durationMs = Math.round(editPlanV2DurationSec(plan) * 1000);
  const boundaries = new Set<number>([0, durationMs]);
  for (const track of plan.videoTracks) for (const segment of track.segments) {
    boundaries.add(Math.round(segment.outputInSec * 1000));
    boundaries.add(Math.round(segment.outputOutSec * 1000));
  }
  for (const hold of plan.videoHolds ?? []) {
    boundaries.add(Math.round(hold.outputInSec * 1000));
    boundaries.add(Math.round(hold.outputOutSec * 1000));
  }
  const sorted = [...boundaries].sort((a, b) => a - b);
  const pieces: V2VideoPiece[] = [];
  let lastVisibleIndex: number | undefined;
  for (let index = 0; index + 1 < sorted.length; index += 1) {
    const startMs = sorted[index]!;
    const endMs = sorted[index + 1]!;
    if (endMs <= startMs) continue;
    let active: EdlV2VideoSegment | undefined;
    for (const track of plan.videoTracks) {
      const selected = track.segments.find((segment) =>
        Math.round(segment.outputInSec * 1000) <= startMs && Math.round(segment.outputOutSec * 1000) >= endMs);
      if (selected) active = selected;
    }
    if (active) {
      const previous = pieces.at(-1);
      if (previous?.segment === active && previous.holdOf === undefined && previous.endMs === startMs) {
        previous.endMs = endMs;
      } else {
        pieces.push({ segment: active, startMs, endMs });
      }
      lastVisibleIndex = pieces.length - 1;
      continue;
    }
    if (lastVisibleIndex === undefined) fail('EDL_V2_HOLD_WITHOUT_FRAME');
    const previous = pieces.at(-1);
    if (previous?.holdOf === lastVisibleIndex && previous.endMs === startMs) {
      previous.endMs = endMs;
    } else {
      pieces.push({ segment: pieces[lastVisibleIndex]!.segment, startMs, endMs, holdOf: lastVisibleIndex });
    }
  }
  return pieces;
}

function compileFfmpegArgsV2(plan: EditPlanV2, paths: MediaCompilePaths): CompiledFfmpegArgs {
  const normalized = validateEditPlanV2(plan);
  for (const source of normalized.sources) {
    if (source.privacy.requiresMask) verifyV2MaskedSource(source, paths.v2MaskEvidence);
  }
  if (normalized.overlays?.length) fail('EDL_V2_UNSUPPORTED_OVERLAY');
  if (normalized.coverFrameSec !== undefined) fail('EDL_V2_UNSUPPORTED_COVER');
  for (const track of normalized.videoTracks) for (const segment of track.segments) {
    if (segment.panZoom) fail('EDL_V2_UNSUPPORTED_PAN_ZOOM');
    if (segment.transition) fail('EDL_V2_UNSUPPORTED_TRANSITION');
    if (segment.lut) fail('EDL_V2_UNSUPPORTED_LUT');
  }
  const inputsDir = absoluteDir(paths.inputsDir);
  const outputsDir = absoluteDir(paths.outputsDir);
  const sources = new Map(normalized.sources.map((source) => [source.id, source]));
  const args = ['-y', '-hide_banner', '-nostdin', '-filter_complex_threads', '1'];
  const filters: string[] = [];
  const videoPieces = v2VideoPieces(normalized);
  const frameCounts = videoPieces.map((piece) => {
    // Both endpoints are rounded from global time zero; per-piece ceil would drift.
    const startFrame = Math.round(piece.startMs * 30 / 1000);
    const endFrame = Math.round(piece.endMs * 30 / 1000);
    if (endFrame <= startFrame) fail('EDL_V2_SEGMENT_TOO_SHORT');
    return endFrame - startFrame;
  });
  const durationMs = Math.round(editPlanV2DurationSec(normalized) * 1000);
  if (frameCounts.reduce((sum, count) => sum + count, 0) !== Math.round(durationMs * 30 / 1000)) {
    fail('EDL_V2_FRAME_GRID_INVALID');
  }

  // Open each source once. split/asplit gives every segment an independent trim chain.
  const useCounts = new Map<string, number>();
  for (const piece of videoPieces) if (piece.holdOf === undefined) {
    useCounts.set(piece.segment.sourceId, (useCounts.get(piece.segment.sourceId) ?? 0) + 1);
  }
  for (const segment of normalized.audioTrack.segments) {
    useCounts.set(segment.sourceId, (useCounts.get(segment.sourceId) ?? 0) + 1);
  }
  const sourcePads = new Map<string, string[]>();
  let inputIndex = 0;
  for (const source of normalized.sources) {
    const count = useCounts.get(source.id) ?? 0;
    if (count === 0) continue;
    args.push('-i', containedFile(inputsDir, source.path));
    const kind = source.kind === 'audio' ? 'a' : 'v';
    if (count === 1) {
      sourcePads.set(source.id, [`[${inputIndex}:${kind}]`]);
    } else {
      const pads = Array.from({ length: count }, (_, n) => `[v2s${inputIndex}_${n}]`);
      filters.push(`[${inputIndex}:${kind}]${kind === 'a' ? 'asplit' : 'split'}=${count}${pads.join('')}`);
      sourcePads.set(source.id, pads);
    }
    inputIndex += 1;
  }
  const takePad = (sourceId: string): string => {
    const pad = sourcePads.get(sourceId)?.shift();
    if (!pad) fail('MEDIA_FILTER_INVALID');
    return pad;
  };

  for (const [pieceIndex, piece] of videoPieces.entries()) {
    if (piece.holdOf !== undefined) continue;
    const source = sources.get(piece.segment.sourceId);
    if (!source) fail('EDL_V2_INVALID_VIDEO_SOURCE');
    const sourceIn = piece.segment.sourceInSec + (piece.startMs / 1000 - piece.segment.outputInSec);
    const sourceOut = sourceIn + (piece.endMs - piece.startMs) / 1000;
    const prefix = `${takePad(source.id)}trim=start=${decimal(sourceIn)}:end=${decimal(sourceOut)},setpts=PTS-STARTPTS`;
    const afterFit = `fps=30,format=yuv420p,setsar=1,tpad=stop_mode=clone:stop_duration=${decimal(frameCounts[pieceIndex]! / 30 + 0.034)},trim=end_frame=${frameCounts[pieceIndex]},setpts=N/(30*TB)[v2raw${pieceIndex}]`;
    if (piece.segment.fit === 'crop') {
      const crop = piece.segment.crop!;
      filters.push(`${prefix},crop=${crop.w}:${crop.h}:${crop.x}:${crop.y}:exact=1,scale=1080:1920,${afterFit}`);
    } else {
      const bg = `v2bg${pieceIndex}`;
      const fg = `v2fg${pieceIndex}`;
      const blur = `v2blur${pieceIndex}`;
      const front = `v2front${pieceIndex}`;
      filters.push(`${prefix},split=2[${bg}][${fg}]`);
      filters.push(`[${bg}]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=12:2,scale=1080:1920[${blur}]`);
      filters.push(`[${fg}]scale=1080:1920:force_original_aspect_ratio=decrease[${front}]`);
      filters.push(`[${blur}][${front}]overlay=(W-w)/2:(H-h)/2:shortest=1,${afterFit}`);
    }
    const holds = videoPieces.flatMap((candidate, index) => candidate.holdOf === pieceIndex ? [index] : []);
    if (holds.length) {
      filters.push(`[v2raw${pieceIndex}]split=${holds.length + 1}[v2v${pieceIndex}]${holds.map((index) => `[v2holdsrc${index}]`).join('')}`);
    } else {
      filters.push(`[v2raw${pieceIndex}]null[v2v${pieceIndex}]`);
    }
  }
  for (const [pieceIndex, piece] of videoPieces.entries()) {
    if (piece.holdOf === undefined) continue;
    const heldFrames = frameCounts[piece.holdOf]!;
    const outputFrames = frameCounts[pieceIndex]!;
    filters.push(`[v2holdsrc${pieceIndex}]trim=start_frame=${heldFrames - 1}:end_frame=${heldFrames},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=${decimal((outputFrames + 1) / 30)},trim=end_frame=${outputFrames},setpts=N/(30*TB)[v2v${pieceIndex}]`);
  }

  const audioLabels: string[] = [];
  for (const [segmentIndex, segment] of normalized.audioTrack.segments.entries()) {
    const source = sources.get(segment.sourceId);
    if (!source) fail('EDL_V2_INVALID_AUDIO_SOURCE');
    const label = `v2a${segmentIndex}`;
    const segmentMs = Math.round((segment.outputOutSec - segment.outputInSec) * 1000);
    filters.push(`${takePad(source.id)}atrim=start=${decimal(segment.sourceInSec)}:end=${decimal(segment.sourceOutSec)},asetpts=PTS-STARTPTS,aresample=48000:async=1:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo,apad=whole_dur=${decimal(segmentMs / 1000 + 0.001)},atrim=end_sample=${segmentMs * 48},asetpts=N/(48000*TB)[${label}]`);
    audioLabels.push(label);
  }
  const videoLabels = videoPieces.map((_, index) => `v2v${index}`);
  filters.push(`${videoLabels.map((label) => `[${label}]`).join('')}concat=n=${videoLabels.length}:v=1:a=0[v2out]`);
  filters.push(`${audioLabels.map((label) => `[${label}]`).join('')}concat=n=${audioLabels.length}:v=0:a=1[a2cat]`);
  filters.push(`[a2cat]apad=whole_dur=${decimal(durationMs / 1000 + 0.001)},atrim=end_sample=${durationMs * 48},asetpts=N/(48000*TB)[a2out]`);
  const filterComplex = filters.join(';');
  const videoPath = outputFile(outputsDir, MEDIA_OUTPUT.video);
  args.push(
    '-filter_complex', filterComplex,
    '-map', '[v2out]', '-map', '[a2out]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-threads', '2',
    '-pix_fmt', 'yuv420p', '-r', '30',
    '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2',
    '-movflags', '+faststart', '-t', decimal(durationMs / 1000), videoPath,
  );
  if (filterComplex.length > 60_000 || args.length + 1 > 256) fail('EDL_V2_FILTER_TOO_LARGE');
  const durationSec = durationMs / 1000;
  const thumb = thumbnailSize(1080, 1920);
  const contactSheetArgs = [
    '-y', '-hide_banner', '-nostdin', '-an', '-i', videoPath,
    '-vf', `fps=${decimal(9 / durationSec)},scale=${thumb.width}:${thumb.height}:force_original_aspect_ratio=decrease,pad=${thumb.width}:${thumb.height}:(ow-iw)/2:(oh-ih)/2:color=black,tile=3x3:padding=4:margin=4:color=black`,
    '-frames:v', '1', '-q:v', '3', outputFile(outputsDir, MEDIA_OUTPUT.contactSheet),
  ];
  return { renderArgs: args, contactSheetArgs };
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
  for (const [index, arg] of args.entries()) {
    const maxLength = args[index - 1] === '-filter_complex' ? 60_000 : 16_000;
    if (typeof arg !== 'string' || arg.length === 0 || arg.length > maxLength || /[\0\r\n]/.test(arg)) {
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
