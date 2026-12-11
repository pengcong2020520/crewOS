import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import path from 'node:path';
import {
  editPlanDurationSec, editPlanV2DurationSec, edlV2BlurPadForegroundSize, validateEditPlan, validateEditPlanV2,
  type EditClip, type EditPlan, type EditPlanV2, type EditTitleCard, type EdlV2Source, type EdlV2TextCue, type EdlV2VideoSegment,
} from './edl-schema.js';
import type { EdlTextBox } from './text-layout.js';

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
  /** v2 only: run these in order before renderArgs, in the same sandbox mounts. */
  stageArgs?: string[][];
  /** v2 only: write these UTF-8 concat and text files before stage commands. */
  manifestFiles?: Array<{ path: string; contents: string }>;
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
  /** Immediate child of outputsDir. The executor creates and cleans this private directory. */
  stageDir?: string;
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

function filterNumber(value: number): string {
  if (!Number.isFinite(value)) fail('MEDIA_FILTER_INVALID');
  return value.toFixed(6).replace(/0+$/, '').replace(/\.$/, '') || '0';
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

const V2_GRADE_FILTER: Record<NonNullable<EdlV2VideoSegment['grade']>, string> = {
  neutral: '',
  warm: 'eq=contrast=1.04:saturation=1.08,colorbalance=rs=0.03:gs=0.01:bs=-0.02',
  cool: 'eq=contrast=1.03:saturation=1.04,colorbalance=rs=-0.02:gs=0.01:bs=0.03',
  crisp: 'eq=contrast=1.10:saturation=1.05:brightness=-0.01',
};

/** Fontconfig resolves the SC face (index 2) of the pinned Noto Sans CJK TTC. */
export const MEDIA_CJK_FONT = 'Noto Sans CJK SC';

function v2DrawtextFilters(textBox: EdlTextBox, textFiles: Map<EdlTextBox, string[]>, enable?: string): string[] {
  const lines = textBox.text.split('\n');
  const files = textFiles.get(textBox);
  if (!files || files.length !== lines.length) fail('EDL_V2_TEXT_FILE_INVALID');
  const lineHeight = Math.ceil(textBox.fontSize * 1.25);
  const firstY = textBox.box.y + Math.floor((textBox.box.h - lines.length * lineHeight) / 2) + 4;
  const color = textBox.style.endsWith('yellow') ? '0xFFE066' : 'white';
  return lines.map((_, index) => [
    `drawtext=font='${MEDIA_CJK_FONT}'`,
    `textfile='${escapeFilterPath(files[index]!)}'`,
    `fontsize=${textBox.fontSize}`,
    `fontcolor=${color}`,
    'expansion=none',
    'borderw=2',
    'bordercolor=black',
    `x=${textBox.box.x}+(${textBox.box.w}-text_w)/2`,
    `y=${firstY + index * lineHeight}`,
    ...(enable ? [`enable='${enable}'`] : []),
  ].join(':'));
}

function v2StageTextFilter(plan: EditPlanV2, startFrame: number, count: number, textFiles: Map<EdlTextBox, string[]>): string {
  const filters: string[] = [];
  const cues: EdlV2TextCue[] = [...(plan.subtitles ?? []), ...(plan.hooks ?? [])];
  for (const cue of cues) {
    const from = Math.max(0, Math.round(cue.startSec * 30) - startFrame);
    const to = Math.min(count, Math.round(cue.endSec * 30) - startFrame);
    if (to <= from) continue;
    filters.push(...v2DrawtextFilters(cue, textFiles, `between(n,${from},${to - 1})`));
  }
  return filters.length ? `[vbase]${filters.join(',')}[vout]` : '[vbase]null[vout]';
}

function v2Perspective(segment: EdlV2VideoSegment, source: EdlV2Source, pieceStartFrame: number, width: number, height: number): string {
  const panZoom = segment.panZoom;
  if (!panZoom) fail('EDL_V2_INVALID_PAN_ZOOM');
  const segmentStartFrame = Math.round(segment.outputInSec * 30);
  const segmentFrames = Math.round(segment.outputOutSec * 30) - segmentStartFrame;
  const progress = segmentFrames <= 1 ? '0' : `(on+${pieceStartFrame - segmentStartFrame})/${segmentFrames - 1}`;
  const eased = panZoom.easing === 'ease-in-out' ? `(${progress})*(${progress})*(3-2*(${progress}))` : progress;
  const sx = width / source.width!;
  const sy = height / source.height!;
  const coordinate = (from: number, to: number, scale: number): string =>
    `${filterNumber(from * scale)}+(${filterNumber((to - from) * scale)})*(${eased})`;
  const start = panZoom.startRect;
  const end = panZoom.endRect;
  const corners = {
    x0: coordinate(start.x, end.x, sx), y0: coordinate(start.y, end.y, sy),
    x1: coordinate(start.x + start.w, end.x + end.w, sx), y1: coordinate(start.y, end.y, sy),
    x2: coordinate(start.x, end.x, sx), y2: coordinate(start.y + start.h, end.y + end.h, sy),
    x3: coordinate(start.x + start.w, end.x + end.w, sx), y3: coordinate(start.y + start.h, end.y + end.h, sy),
  };
  return `perspective=${Object.entries(corners).map(([key, value]) => `${key}=${value}`).join(':')}:sense=source:eval=frame:interpolation=linear`;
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
  for (const track of normalized.videoTracks) for (const segment of track.segments) {
    if (segment.lut) fail('EDL_V2_UNSUPPORTED_LUT');
  }
  const inputsDir = absoluteDir(paths.inputsDir);
  const outputsDir = absoluteDir(paths.outputsDir);
  const stageDir = absoluteDir(paths.stageDir ?? path.join(outputsDir, '.edl-v2-stage'));
  if (path.dirname(stageDir) !== outputsDir) fail('EDL_V2_STAGE_DIR_INVALID');
  const textFiles = new Map<EdlTextBox, string[]>();
  const textManifestFiles: Array<{ path: string; contents: string }> = [];
  for (const textBox of [...(normalized.subtitles ?? []), ...(normalized.hooks ?? []),
    ...(normalized.coverHook ? [normalized.coverHook] : [])]) {
    const files = textBox.text.split('\n').map((line) => {
      const file = path.join(stageDir, `text${String(textManifestFiles.length).padStart(4, '0')}.txt`);
      textManifestFiles.push({ path: file, contents: line });
      return file;
    });
    textFiles.set(textBox, files);
  }
  const sources = new Map(normalized.sources.map((source) => [source.id, source]));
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
  const headFrames = frameCounts.map(() => 0);
  const tailFrames = frameCounts.map(() => 0);
  const transitions = new Map<number, NonNullable<EdlV2VideoSegment['transition']>>();
  const usedTransitions = new Set<EdlV2VideoSegment>();
  for (const [index, piece] of videoPieces.entries()) {
    const transition = piece.segment.transition;
    if (!transition || transition.type === 'cut') continue;
    if (piece.startMs !== Math.round(piece.segment.outputInSec * 1000)) continue;
    const previous = videoPieces[index - 1];
    if (!previous || previous.holdOf !== undefined || piece.holdOf !== undefined
      || previous.endMs !== piece.startMs || usedTransitions.has(piece.segment)) fail('EDL_V2_TRANSITION_BOUNDARY_INVALID');
    if (transition.type === 'slide-left' && (previous.segment.subjectBox || piece.segment.subjectBox)) {
      fail('EDL_V2_SUBJECT_UNSAFE');
    }
    headFrames[index] = Math.ceil(transition.durationFrames / 2);
    tailFrames[index - 1] = Math.floor(transition.durationFrames / 2);
    transitions.set(index, transition);
    usedTransitions.add(piece.segment);
  }
  for (const track of normalized.videoTracks) for (const segment of track.segments) {
    if (segment.transition && segment.transition.type !== 'cut' && !usedTransitions.has(segment)) {
      fail('EDL_V2_TRANSITION_BOUNDARY_INVALID');
    }
  }
  for (const [index, count] of frameCounts.entries()) {
    if (count - headFrames[index]! - tailFrames[index]! < 1) fail('EDL_V2_TRANSITION_TOO_LONG');
  }
  const stageArgs: string[][] = [];
  const videoName = (index: number): string => `v${String(index).padStart(3, '0')}.mp4`;
  const bodyName = (index: number): string => `b${String(index).padStart(3, '0')}.mp4`;
  const transitionName = (index: number): string => `t${String(index).padStart(3, '0')}.mp4`;
  const audioName = (index: number): string => `a${String(index).padStart(3, '0')}.wav`;
  // Each command has one decoder and one video filter chain, so a long edit does
  // not keep many full-resolution branches or split queues alive at once.
  for (const [pieceIndex, piece] of videoPieces.entries()) {
    const count = frameCounts[pieceIndex]!;
    let input: string;
    let filter: string;
    if (piece.holdOf !== undefined) {
      input = path.join(stageDir, videoName(piece.holdOf));
      const heldFrames = frameCounts[piece.holdOf]!;
      filter = `[0:v]trim=start_frame=${heldFrames - 1}:end_frame=${heldFrames},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=${decimal((count + 1) / 30)},trim=end_frame=${count},setpts=N/(30*TB)[vbase]`;
    } else {
      const source = sources.get(piece.segment.sourceId);
      if (!source) fail('EDL_V2_INVALID_VIDEO_SOURCE');
      input = containedFile(inputsDir, source.path);
      const sourceIn = piece.segment.sourceInSec + (piece.startMs / 1000 - piece.segment.outputInSec);
      const sourceOut = sourceIn + (piece.endMs - piece.startMs) / 1000;
      const prefix = `[0:v]trim=start=${decimal(sourceIn)}:end=${decimal(sourceOut)},setpts=PTS-STARTPTS,fps=30,tpad=stop_mode=clone:stop_duration=${decimal(count / 30 + 0.034)},trim=end_frame=${count},setpts=N/(30*TB)`;
      const grade = V2_GRADE_FILTER[piece.segment.grade ?? 'neutral'];
      const finish = `${grade ? `,${grade}` : ''},format=yuv420p,setsar=1[vbase]`;
      if (piece.segment.panZoom && piece.segment.fit === 'crop') {
        filter = `${prefix},scale=1080:1920,format=yuv444p,${v2Perspective(piece.segment, source, Math.round(piece.startMs * 30 / 1000), 1080, 1920)}${finish}`;
      } else if (piece.segment.panZoom) {
        const foreground = edlV2BlurPadForegroundSize(piece.segment.panZoom.startRect);
        filter = [
          `${prefix},split=2[bg][fg]`,
          '[bg]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=12:2,scale=1080:1920[blur]',
          `[fg]scale=${foreground.width}:${foreground.height},format=yuv444p,${v2Perspective(piece.segment, source, Math.round(piece.startMs * 30 / 1000), foreground.width, foreground.height)}[front]`,
          `[blur][front]overlay=(W-w)/2:(H-h)/2:shortest=1${finish}`,
        ].join(';');
      } else if (piece.segment.fit === 'crop') {
        const crop = piece.segment.crop!;
        filter = `${prefix},crop=${crop.w}:${crop.h}:${crop.x}:${crop.y}:exact=1,scale=1080:1920${finish}`;
      } else {
        filter = [
          `${prefix},split=2[bg][fg]`,
          '[bg]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=12:2,scale=1080:1920[blur]',
          '[fg]scale=1080:1920:force_original_aspect_ratio=decrease[front]',
          `[blur][front]overlay=(W-w)/2:(H-h)/2:shortest=1${finish}`,
        ].join(';');
      }
    }
    if (!headFrames[pieceIndex] && !tailFrames[pieceIndex]) {
      filter += `;${v2StageTextFilter(normalized, Math.round(piece.startMs * 30 / 1000), count, textFiles)}`;
    } else filter += ';[vbase]null[vout]';
    stageArgs.push([
      '-y', '-hide_banner', '-nostdin', '-filter_complex_threads', '1',
      '-threads', '2', '-i', input, '-filter_complex', filter, '-map', '[vout]', '-an',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '10', '-threads', '2',
      '-pix_fmt', 'yuv420p', '-r', '30', '-g', '30', '-bf', '0',
      '-video_track_timescale', '30000', '-frames:v', String(count),
      path.join(stageDir, videoName(pieceIndex)),
    ]);
  }
  for (const [index, count] of frameCounts.entries()) {
    const first = headFrames[index]!;
    const last = count - tailFrames[index]!;
    if (first === 0 && last === count) continue;
    stageArgs.push([
      '-y', '-hide_banner', '-nostdin', '-threads', '2', '-i', path.join(stageDir, videoName(index)),
      '-filter_complex', `[0:v]trim=start_frame=${first}:end_frame=${last},setpts=N/(30*TB)[vbase];${v2StageTextFilter(normalized, Math.round(videoPieces[index]!.startMs * 30 / 1000) + first, last - first, textFiles)}`,
      '-map', '[vout]', '-an',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '10', '-threads', '2',
      '-pix_fmt', 'yuv420p', '-r', '30', '-g', '30', '-bf', '0',
      '-video_track_timescale', '30000', '-frames:v', String(last - first),
      path.join(stageDir, bodyName(index)),
    ]);
  }
  for (const [index, transition] of transitions) {
    const count = transition.durationFrames;
    const outgoingCount = frameCounts[index - 1]!;
    const tailCount = tailFrames[index - 1]!;
    const headCount = headFrames[index]!;
    if (transition.type === 'cut') fail('EDL_V2_TRANSITION_BOUNDARY_INVALID');
    const effect = { dissolve: 'fade', 'fade-through-black': 'fadeblack', 'slide-left': 'slideleft' }[transition.type];
    stageArgs.push([
      '-y', '-hide_banner', '-nostdin', '-filter_complex_threads', '1', '-threads', '2',
      '-i', path.join(stageDir, videoName(index - 1)), '-i', path.join(stageDir, videoName(index)),
      '-filter_complex', [
        `[0:v]trim=start_frame=${outgoingCount - tailCount}:end_frame=${outgoingCount},settb=1/30,setpts=N,tpad=stop_mode=clone:stop=${headCount}[tail]`,
        `[1:v]trim=start_frame=0:end_frame=${headCount},settb=1/30,setpts=N,tpad=start_mode=clone:start=${tailCount}[head]`,
        `[tail][head]xfade=transition=${effect}:duration=${decimal((count - 1) / 30)}:offset=0,trim=end_frame=${count},setpts=N/(30*TB)[vbase]`,
        v2StageTextFilter(normalized, Math.round(videoPieces[index]!.startMs * 30 / 1000) - tailCount, count, textFiles),
      ].join(';'), '-map', '[vout]', '-an',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '10', '-threads', '2',
      '-pix_fmt', 'yuv420p', '-r', '30', '-g', '30', '-bf', '0',
      '-video_track_timescale', '30000', '-frames:v', String(count),
      path.join(stageDir, transitionName(index)),
    ]);
  }
  for (const [segmentIndex, segment] of normalized.audioTrack.segments.entries()) {
    const source = sources.get(segment.sourceId);
    if (!source) fail('EDL_V2_INVALID_AUDIO_SOURCE');
    const segmentMs = Math.round((segment.outputOutSec - segment.outputInSec) * 1000);
    const segmentSamples = segmentMs * 48;
    const fadeSamples = Math.min(normalized.narrationSeamFadeMs * 48, Math.floor(segmentSamples / 2));
    const fadeIn = segmentIndex > 0 && fadeSamples > 0 ? `,afade=t=in:ns=${fadeSamples}` : '';
    const fadeOut = segmentIndex + 1 < normalized.audioTrack.segments.length && fadeSamples > 0
      ? `,afade=t=out:st=${decimal((segmentSamples - fadeSamples) / 48000)}:ns=${fadeSamples}` : '';
    stageArgs.push([
      '-y', '-hide_banner', '-nostdin', '-threads', '2', '-i', containedFile(inputsDir, source.path),
      '-vn', '-af', `atrim=start=${decimal(segment.sourceInSec)}:end=${decimal(segment.sourceOutSec)},asetpts=PTS-STARTPTS,aresample=48000:async=1:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo,apad=whole_dur=${decimal(segmentMs / 1000 + 0.001)},atrim=end_sample=${segmentSamples},asetpts=N/(48000*TB)${fadeIn}${fadeOut}`,
      '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', '-f', 'wav',
      path.join(stageDir, audioName(segmentIndex)),
    ]);
  }
  const manifestFiles = [
    { path: path.join(stageDir, 'video.ffconcat'), contents: `ffconcat version 1.0\n${videoPieces.map((_, index) => {
      const body = headFrames[index] || tailFrames[index] ? bodyName(index) : videoName(index);
      return `file '${body}'\n${transitions.has(index + 1) ? `file '${transitionName(index + 1)}'\n` : ''}`;
    }).join('')}` },
    { path: path.join(stageDir, 'audio.ffconcat'), contents: `ffconcat version 1.0\n${normalized.audioTrack.segments.map((_, index) => `file '${audioName(index)}'\n`).join('')}` },
    ...textManifestFiles,
  ];
  const videoPath = outputFile(outputsDir, MEDIA_OUTPUT.video);
  const renderArgs = [
    '-y', '-hide_banner', '-nostdin', '-threads', '2',
    '-f', 'concat', '-safe', '1', '-i', manifestFiles[0]!.path,
    '-f', 'concat', '-safe', '1', '-i', manifestFiles[1]!.path,
    '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-threads', '2',
    '-pix_fmt', 'yuv420p', '-r', '30', '-g', '30',
    '-af', `aresample=48000:async=1:first_pts=0,apad=whole_dur=${decimal(durationMs / 1000 + 0.001)},atrim=end_sample=${durationMs * 48},asetpts=N/(48000*TB)`,
    '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2',
    '-movflags', '+faststart', '-t', decimal(durationMs / 1000), '-frames:v', String(Math.round(durationMs * 30 / 1000)), videoPath,
  ];
  if ([...stageArgs, renderArgs].some((command) => command.length + 1 > 256
    || command.some((arg) => arg.length > 16_000))) fail('EDL_V2_FILTER_TOO_LARGE');
  const durationSec = durationMs / 1000;
  const thumb = thumbnailSize(1080, 1920);
  const contactSheetArgs = [
    '-y', '-hide_banner', '-nostdin', '-an', '-i', videoPath,
    '-vf', `fps=${decimal(9 / durationSec)},scale=${thumb.width}:${thumb.height}:force_original_aspect_ratio=decrease,pad=${thumb.width}:${thumb.height}:(ow-iw)/2:(oh-ih)/2:color=black,tile=3x3:padding=4:margin=4:color=black`,
    '-frames:v', '1', '-q:v', '3', outputFile(outputsDir, MEDIA_OUTPUT.contactSheet),
  ];
  const compiled: CompiledFfmpegArgs = { renderArgs, stageArgs, manifestFiles, contactSheetArgs };
  if (normalized.coverFrameSec !== undefined) {
    compiled.coverArgs = [
      '-y', '-hide_banner', '-nostdin', '-an', '-ss', decimal(normalized.coverFrameSec), '-i', videoPath,
      ...(normalized.coverHook ? ['-vf', v2DrawtextFilters(normalized.coverHook, textFiles).join(',')] : []),
      '-frames:v', '1', '-q:v', '2', outputFile(outputsDir, MEDIA_OUTPUT.cover),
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
  for (const [index, arg] of args.entries()) {
    const maxLength = args[index - 1] === '-filter_complex' ? 60_000 : 16_000;
    if (typeof arg !== 'string' || arg.length === 0 || arg.length > maxLength || /[\0\r\n]/.test(arg)) {
      fail('MEDIA_SANDBOX_COMMAND_INVALID');
    }
    copy.push(arg);
  }
  const bin = copy[0];
  if (bin !== 'ffmpeg' && bin !== 'ffprobe'
    && !(bin === 'capabilities' && copy.length === 2 && copy[1] === '--check')) fail('MEDIA_SANDBOX_COMMAND_INVALID');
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
