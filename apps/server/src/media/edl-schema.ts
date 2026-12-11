/** Declarative edit plan. Callers compile this to ffmpeg argv; they never assemble a shell command. */

import { layoutEdlText, type EdlTextBox } from './text-layout.js';

export const EDL_SCHEMA_VERSION = 1 as const;
export const EDL_MAX_CLIPS = 100;
export const EDL_MAX_DURATION_MS = 3_600_000;
export const EDL_MAX_SUBTITLES = 400;
export const EDL_MAX_SUBTITLE_CHARS = 180;
export const EDL_MAX_TITLE_CHARS = 80;
export const EDL_DEFAULT_TITLE_MS = 3_000;
export const EDL_DEFAULT_FPS = 30;

export type AspectRatio = '16:9' | '9:16' | '1:1';
export type EditFps = 24 | 25 | 30 | 60;
export type EditTransition = 'cut' | 'fade';

export interface EditResolution { width: number; height: number }
export interface EditClip {
  source: string;
  startSec: number;
  endSec: number;
  trimSilence?: boolean;
  transition?: EditTransition;
}
export interface EditSubtitle { startSec: number; endSec: number; text: string }
export interface EditTitleCard { text: string; subtitle?: string; durationSec?: number }
export interface EditBgm { source: string; volumeRatio: number }
export interface EditPlan {
  schemaVersion: typeof EDL_SCHEMA_VERSION;
  aspectRatio: AspectRatio;
  resolution?: EditResolution;
  fps?: EditFps;
  clips: EditClip[];
  subtitles?: EditSubtitle[];
  titleCard?: EditTitleCard;
  bgm?: EditBgm;
  coverFrameSec?: number;
}

const ASPECTS = new Set<AspectRatio>(['16:9', '9:16', '1:1']);
const FPS = new Set<EditFps>([24, 25, 30, 60]);
const DEFAULT_RESOLUTION: Record<AspectRatio, EditResolution> = {
  '16:9': { width: 1920, height: 1080 },
  '9:16': { width: 1080, height: 1920 },
  '1:1': { width: 1080, height: 1080 },
};

function fail(code: string): never {
  throw new Error(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], code: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(code);
  }
}

function codePoints(value: string): number {
  return [...value].length;
}

/** Relative media path: no absolute form, no `..`, no NUL, no shell metacharacters. */
export function assertRelativeMediaPath(value: unknown): string {
  if (typeof value !== 'string') fail('EDL_INVALID_PATH');
  const text = value.startsWith('./') ? value.slice(2) : value;
  if (text.length === 0 || text.length > 180 || text.includes('\0')) fail('EDL_INVALID_PATH');
  if (text.startsWith('/') || text.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(text)) fail('EDL_INVALID_PATH');
  const parts = text.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) fail('EDL_INVALID_PATH');
  if (parts.some((part) => !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part))) fail('EDL_INVALID_PATH');
  return parts.join('/');
}

function millis(value: unknown, code: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(code);
  const ms = Math.round(value * 1000);
  if (ms < 0 || ms > EDL_MAX_DURATION_MS) fail(code);
  return ms;
}

function seconds(ms: number): number {
  return ms / 1000;
}

function matchesAspect(aspect: AspectRatio, width: number, height: number): boolean {
  if (aspect === '16:9') return width * 9 === height * 16;
  if (aspect === '9:16') return width * 16 === height * 9;
  return width === height;
}

function validateResolution(value: unknown, aspect: AspectRatio): EditResolution {
  if (value === undefined) return { ...DEFAULT_RESOLUTION[aspect] };
  if (!isRecord(value)) fail('EDL_INVALID_RESOLUTION');
  exactKeys(value, ['width', 'height'], 'EDL_INVALID_RESOLUTION');
  const { width, height } = value;
  if (typeof width !== 'number' || typeof height !== 'number') fail('EDL_INVALID_RESOLUTION');
  if (!Number.isInteger(width) || !Number.isInteger(height)) fail('EDL_INVALID_RESOLUTION');
  if (width < 160 || height < 160 || width > 3840 || height > 3840) fail('EDL_INVALID_RESOLUTION');
  if (width % 2 !== 0 || height % 2 !== 0) fail('EDL_INVALID_RESOLUTION');
  if (!matchesAspect(aspect, width, height)) fail('EDL_INVALID_RESOLUTION');
  return { width, height };
}

function validateClip(value: unknown): { clip: EditClip; durationMs: number } {
  if (!isRecord(value)) fail('EDL_INVALID_CLIP');
  exactKeys(value, ['source', 'startSec', 'endSec', 'trimSilence', 'transition'], 'EDL_INVALID_CLIP');
  const source = assertRelativeMediaPath(value.source);
  const startMs = millis(value.startSec, 'EDL_INVALID_TIMING');
  const endMs = millis(value.endSec, 'EDL_INVALID_TIMING');
  if (endMs <= startMs) fail('EDL_INVALID_TIMING');
  const clip: EditClip = { source, startSec: seconds(startMs), endSec: seconds(endMs) };
  if (value.trimSilence !== undefined) {
    if (typeof value.trimSilence !== 'boolean') fail('EDL_INVALID_CLIP');
    clip.trimSilence = value.trimSilence;
  }
  if (value.transition !== undefined) {
    if (value.transition !== 'cut' && value.transition !== 'fade') fail('EDL_INVALID_CLIP');
    clip.transition = value.transition;
  }
  return { clip, durationMs: endMs - startMs };
}

function validateDisplayText(value: unknown, maxChars: number, code: string, allowNewline: boolean): string {
  if (typeof value !== 'string') fail(code);
  const text = value.trim();
  if (text.length === 0 || codePoints(text) > maxChars) fail(code);
  if (text.includes('\0')) fail(code);
  const controls = allowNewline
    ? /[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f]/
    : /[\u0000-\u001f\u007f]/;
  if (controls.test(text)) fail(code);
  return text;
}

function validateSubtitles(value: unknown, totalMs: number): EditSubtitle[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > EDL_MAX_SUBTITLES) fail('EDL_INVALID_SUBTITLES');
  let previousEnd = 0;
  const cues: EditSubtitle[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) fail('EDL_INVALID_SUBTITLES');
    exactKeys(entry, ['startSec', 'endSec', 'text'], 'EDL_INVALID_SUBTITLES');
    const startMs = millis(entry.startSec, 'EDL_INVALID_SUBTITLES');
    const endMs = millis(entry.endSec, 'EDL_INVALID_SUBTITLES');
    if (endMs <= startMs || startMs < previousEnd || endMs > totalMs) fail('EDL_INVALID_SUBTITLES');
    const text = validateDisplayText(entry.text, EDL_MAX_SUBTITLE_CHARS, 'EDL_INVALID_SUBTITLES', true);
    cues.push({ startSec: seconds(startMs), endSec: seconds(endMs), text });
    previousEnd = endMs;
  }
  return cues;
}

function validateTitle(value: unknown): { card?: EditTitleCard; durationMs: number } {
  if (value === undefined) return { durationMs: 0 };
  if (!isRecord(value)) fail('EDL_INVALID_TITLE_CARD');
  exactKeys(value, ['text', 'subtitle', 'durationSec'], 'EDL_INVALID_TITLE_CARD');
  const text = validateDisplayText(value.text, EDL_MAX_TITLE_CHARS, 'EDL_INVALID_TITLE_CARD', false);
  const card: EditTitleCard = { text };
  if (value.subtitle !== undefined) {
    card.subtitle = validateDisplayText(value.subtitle, 120, 'EDL_INVALID_TITLE_CARD', false);
  }
  const durationMs = value.durationSec === undefined
    ? EDL_DEFAULT_TITLE_MS
    : millis(value.durationSec, 'EDL_INVALID_TITLE_CARD');
  if (durationMs < 500 || durationMs > 15_000) fail('EDL_INVALID_TITLE_CARD');
  card.durationSec = seconds(durationMs);
  return { card, durationMs };
}

function validateBgm(value: unknown): EditBgm | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) fail('EDL_INVALID_BGM');
  exactKeys(value, ['source', 'volumeRatio'], 'EDL_INVALID_BGM');
  const source = assertRelativeMediaPath(value.source);
  const volume = value.volumeRatio;
  if (typeof volume !== 'number' || !Number.isFinite(volume) || volume < 0 || volume > 1) fail('EDL_INVALID_BGM');
  return { source, volumeRatio: Math.round(volume * 1000) / 1000 };
}

/** Fail closed. The returned plan has resolution, fps, and title duration filled in. */
export function validateEditPlan(raw: unknown): EditPlan {
  if (!isRecord(raw)) fail('EDL_INVALID_PLAN');
  exactKeys(raw, ['schemaVersion', 'aspectRatio', 'resolution', 'fps', 'clips', 'subtitles', 'titleCard', 'bgm', 'coverFrameSec'], 'EDL_INVALID_FIELD');
  if (raw.schemaVersion !== EDL_SCHEMA_VERSION) fail('EDL_INVALID_SCHEMA_VERSION');
  if (typeof raw.aspectRatio !== 'string' || !ASPECTS.has(raw.aspectRatio as AspectRatio)) fail('EDL_INVALID_ASPECT_RATIO');
  const aspectRatio = raw.aspectRatio as AspectRatio;
  const resolution = validateResolution(raw.resolution, aspectRatio);
  if (raw.fps !== undefined && (typeof raw.fps !== 'number' || !FPS.has(raw.fps as EditFps))) fail('EDL_INVALID_FPS');
  const fps = (raw.fps ?? EDL_DEFAULT_FPS) as EditFps;
  if (!Array.isArray(raw.clips) || raw.clips.length === 0 || raw.clips.length > EDL_MAX_CLIPS) fail('EDL_INVALID_CLIPS');
  const clips: EditClip[] = [];
  let totalMs = 0;
  for (const entry of raw.clips) {
    const validated = validateClip(entry);
    clips.push(validated.clip);
    totalMs += validated.durationMs;
  }
  const title = validateTitle(raw.titleCard);
  totalMs += title.durationMs;
  if (totalMs <= 0 || totalMs > EDL_MAX_DURATION_MS) fail('EDL_INVALID_DURATION');
  const subtitles = validateSubtitles(raw.subtitles, totalMs);
  const bgm = validateBgm(raw.bgm);
  const plan: EditPlan = { schemaVersion: EDL_SCHEMA_VERSION, aspectRatio, resolution, fps, clips };
  if (subtitles !== undefined) plan.subtitles = subtitles;
  if (title.card) plan.titleCard = title.card;
  if (bgm) plan.bgm = bgm;
  if (raw.coverFrameSec !== undefined) {
    const coverMs = millis(raw.coverFrameSec, 'EDL_INVALID_COVER');
    if (coverMs >= totalMs) fail('EDL_INVALID_COVER');
    plan.coverFrameSec = seconds(coverMs);
  }
  return plan;
}

/** v2 describes independent audio and silent B-roll on a common output timeline. */
export const EDL_V2_SCHEMA_VERSION = 2 as const;
export const EDL_V2_MAX_SOURCES = 48;
export const EDL_V2_MAX_AUDIO_SEGMENTS = 64;
export const EDL_V2_MAX_VIDEO_SEGMENTS = 64;
export const EDL_V2_MAX_VIDEO_TRACKS = 8;
export const EDL_V2_MAX_OVERLAYS = 16;
export const EDL_V2_MAX_TEXT_CUES = 400;

export interface EdlV2MaskRef {
  sourceSha256: string;
  derivativeSha256: string;
  manifestSha256: string;
  qcSha256: string;
}
export interface EdlV2Privacy { requiresMask: boolean; mask?: EdlV2MaskRef }
export interface EdlV2Source {
  id: string;
  path: string;
  kind: 'audio' | 'video' | 'image';
  durationSec?: number;
  width?: number;
  height?: number;
  privacy: EdlV2Privacy;
}
export interface EdlV2Range {
  sourceId: string;
  sourceInSec: number;
  sourceOutSec: number;
  outputInSec: number;
  outputOutSec: number;
}
export interface EdlV2Rect { x: number; y: number; w: number; h: number }
export function edlV2BlurPadForegroundSize(viewport: EdlV2Rect): { width: number; height: number } {
  const ratio = viewport.w / viewport.h;
  if (ratio >= 1080 / 1920) return { width: 1080, height: Math.max(2, Math.round(1080 / ratio / 2) * 2) };
  return { width: Math.max(2, Math.round(1920 * ratio / 2) * 2), height: 1920 };
}
export interface EdlV2AudioSegment extends EdlV2Range {}
export type EdlV2TransitionType = 'cut' | 'dissolve' | 'fade-through-black' | 'slide-left';
export type EdlV2Grade = 'neutral' | 'warm' | 'cool' | 'crisp';
export interface EdlV2VideoSegment extends EdlV2Range {
  fit: 'blur-pad' | 'crop';
  crop?: EdlV2Rect;
  panZoom?: { startRect: EdlV2Rect; endRect: EdlV2Rect; easing: 'linear' | 'ease-in-out' };
  subjectBox?: EdlV2Rect;
  transition?: { type: EdlV2TransitionType; durationFrames: number };
  grade?: EdlV2Grade;
  lut?: { source: string; sha256: string };
}
export interface EdlV2VideoTrack { segments: EdlV2VideoSegment[] }
export interface EdlV2Hold { outputInSec: number; outputOutSec: number }
export interface EdlV2Overlay { sourceId: string; outputInSec: number; outputOutSec: number; box: EdlV2Rect }
export interface EdlV2TextCue extends EdlTextBox { startSec: number; endSec: number }
export interface EdlV2CoverHook extends EdlTextBox {}
export interface EditPlanV2 {
  schemaVersion: typeof EDL_V2_SCHEMA_VERSION;
  resolution: { width: 1080; height: 1920 };
  fps: 30;
  sources: EdlV2Source[];
  audioTrack: { segments: EdlV2AudioSegment[] };
  narrationSeamFadeMs: number;
  videoTracks: EdlV2VideoTrack[];
  videoHolds?: EdlV2Hold[];
  overlays?: EdlV2Overlay[];
  subtitles?: EdlV2TextCue[];
  hooks?: EdlV2TextCue[];
  coverFrameSec?: number;
  coverHook?: EdlV2CoverHook;
}

const V2_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256 = /^[a-f0-9]{64}$/;

function v2Id(value: unknown): string {
  if (typeof value !== 'string' || !V2_ID.test(value)) fail('EDL_V2_INVALID_ID');
  return value;
}

function v2Sha(value: unknown): string {
  if (typeof value !== 'string' || !SHA256.test(value)) fail('EDL_V2_INVALID_SHA');
  return value;
}

function v2Dimension(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 2 || value > 8192) fail('EDL_V2_INVALID_DIMENSION');
  return value;
}

function v2Source(value: unknown): EdlV2Source {
  if (!isRecord(value)) fail('EDL_V2_INVALID_SOURCE');
  exactKeys(value, ['id', 'path', 'kind', 'durationSec', 'width', 'height', 'privacy'], 'EDL_V2_INVALID_SOURCE');
  const id = v2Id(value.id);
  const sourcePath = assertRelativeMediaPath(value.path);
  if (value.kind !== 'audio' && value.kind !== 'video' && value.kind !== 'image') fail('EDL_V2_INVALID_SOURCE');
  const kind = value.kind;
  if (!isRecord(value.privacy)) fail('EDL_V2_INVALID_PRIVACY');
  exactKeys(value.privacy, ['requiresMask', 'mask'], 'EDL_V2_INVALID_PRIVACY');
  if (typeof value.privacy.requiresMask !== 'boolean') fail('EDL_V2_INVALID_PRIVACY');
  const privacy: EdlV2Privacy = { requiresMask: value.privacy.requiresMask };
  if (value.privacy.mask !== undefined) {
    if (!privacy.requiresMask) fail('EDL_V2_INVALID_PRIVACY');
    if (!isRecord(value.privacy.mask)) fail('EDL_V2_INVALID_MASK');
    exactKeys(value.privacy.mask, ['sourceSha256', 'derivativeSha256', 'manifestSha256', 'qcSha256'], 'EDL_V2_INVALID_MASK');
    privacy.mask = {
      sourceSha256: v2Sha(value.privacy.mask.sourceSha256),
      derivativeSha256: v2Sha(value.privacy.mask.derivativeSha256),
      manifestSha256: v2Sha(value.privacy.mask.manifestSha256),
      qcSha256: v2Sha(value.privacy.mask.qcSha256),
    };
  }
  const source: EdlV2Source = { id, path: sourcePath, kind, privacy };
  if (kind === 'image') {
    if (value.durationSec !== undefined) fail('EDL_V2_INVALID_SOURCE');
  } else {
    const durationMs = millis(value.durationSec, 'EDL_V2_INVALID_SOURCE');
    if (durationMs <= 0) fail('EDL_V2_INVALID_SOURCE');
    source.durationSec = seconds(durationMs);
  }
  if (kind === 'audio') {
    if (value.width !== undefined || value.height !== undefined) fail('EDL_V2_INVALID_SOURCE');
  } else {
    source.width = v2Dimension(value.width);
    source.height = v2Dimension(value.height);
  }
  return source;
}

function v2Range(value: Record<string, unknown>, source: EdlV2Source, code: string): EdlV2Range {
  const sourceInMs = millis(value.sourceInSec, code);
  const sourceOutMs = millis(value.sourceOutSec, code);
  const outputInMs = millis(value.outputInSec, code);
  const outputOutMs = millis(value.outputOutSec, code);
  if (sourceOutMs <= sourceInMs || outputOutMs <= outputInMs
    || sourceOutMs > Math.round((source.durationSec ?? 0) * 1000)
    || sourceOutMs - sourceInMs !== outputOutMs - outputInMs) fail(code);
  return {
    sourceId: source.id,
    sourceInSec: seconds(sourceInMs), sourceOutSec: seconds(sourceOutMs),
    outputInSec: seconds(outputInMs), outputOutSec: seconds(outputOutMs),
  };
}

function v2Rect(value: unknown, width: number, height: number, code: string): EdlV2Rect {
  if (!isRecord(value)) fail(code);
  exactKeys(value, ['x', 'y', 'w', 'h'], code);
  const { x, y, w, h } = value;
  if ([x, y, w, h].some((part) => typeof part !== 'number' || !Number.isInteger(part))) fail(code);
  const rect = { x: x as number, y: y as number, w: w as number, h: h as number };
  if (rect.x < 0 || rect.y < 0 || rect.w < 2 || rect.h < 2
    || rect.x + rect.w > width || rect.y + rect.h > height) fail(code);
  return rect;
}

function v2AudioSegment(value: unknown, sources: Map<string, EdlV2Source>): EdlV2AudioSegment {
  if (!isRecord(value)) fail('EDL_V2_INVALID_AUDIO');
  exactKeys(value, ['sourceId', 'sourceInSec', 'sourceOutSec', 'outputInSec', 'outputOutSec'], 'EDL_V2_INVALID_AUDIO');
  const source = sources.get(v2Id(value.sourceId));
  if (source?.kind !== 'audio') fail('EDL_V2_INVALID_AUDIO_SOURCE');
  return v2Range(value, source, 'EDL_V2_INVALID_AUDIO');
}

function v2VideoSegment(value: unknown, sources: Map<string, EdlV2Source>): EdlV2VideoSegment {
  if (!isRecord(value)) fail('EDL_V2_INVALID_VIDEO');
  exactKeys(value, ['sourceId', 'sourceInSec', 'sourceOutSec', 'outputInSec', 'outputOutSec', 'fit', 'crop', 'panZoom', 'subjectBox', 'transition', 'grade', 'lut'], 'EDL_V2_INVALID_VIDEO');
  const source = sources.get(v2Id(value.sourceId));
  if (source?.kind !== 'video') fail('EDL_V2_INVALID_VIDEO_SOURCE');
  const range = v2Range(value, source, 'EDL_V2_INVALID_VIDEO');
  const fit = value.fit === undefined ? 'blur-pad' : value.fit;
  if (fit !== 'blur-pad' && fit !== 'crop') fail('EDL_V2_INVALID_FIT');
  const segment: EdlV2VideoSegment = { ...range, fit };
  if (fit === 'crop') {
    if (value.crop !== undefined) {
      const crop = v2Rect(value.crop, source.width!, source.height!, 'EDL_V2_INVALID_CROP');
      if (Math.abs(crop.w / crop.h - 9 / 16) > 0.01) fail('EDL_V2_INVALID_CROP');
      segment.crop = crop;
    } else if (value.panZoom === undefined) fail('EDL_V2_INVALID_CROP');
  } else if (value.crop !== undefined) fail('EDL_V2_INVALID_CROP');
  if (value.panZoom !== undefined) {
    if (!isRecord(value.panZoom)) fail('EDL_V2_INVALID_PAN_ZOOM');
    exactKeys(value.panZoom, ['startRect', 'endRect', 'easing'], 'EDL_V2_INVALID_PAN_ZOOM');
    const easing = value.panZoom.easing ?? 'linear';
    if (easing !== 'linear' && easing !== 'ease-in-out') fail('EDL_V2_INVALID_PAN_ZOOM');
    const startRect = v2Rect(value.panZoom.startRect, source.width!, source.height!, 'EDL_V2_INVALID_PAN_ZOOM');
    const endRect = v2Rect(value.panZoom.endRect, source.width!, source.height!, 'EDL_V2_INVALID_PAN_ZOOM');
    if (Math.abs(startRect.w / startRect.h - endRect.w / endRect.h) > 0.005
      || (fit === 'crop' && (Math.abs(startRect.w / startRect.h - 9 / 16) > 0.01
        || Math.abs(endRect.w / endRect.h - 9 / 16) > 0.01))) fail('EDL_V2_INVALID_PAN_ZOOM');
    if (segment.crop && Object.keys(segment.crop).some((key) =>
      segment.crop![key as keyof EdlV2Rect] !== startRect[key as keyof EdlV2Rect])) fail('EDL_V2_INVALID_PAN_ZOOM');
    segment.panZoom = {
      startRect, endRect, easing,
    };
  }
  if (value.subjectBox !== undefined) {
    segment.subjectBox = v2Rect(value.subjectBox, source.width!, source.height!, 'EDL_V2_INVALID_SUBJECT_BOX');
    const startFrame = Math.round(segment.outputInSec * 30);
    const endFrame = Math.round(segment.outputOutSec * 30);
    if (endFrame <= startFrame) fail('EDL_V2_SEGMENT_TOO_SHORT');
    for (let frame = startFrame; frame < endFrame; frame += 1) {
      const progress = endFrame - startFrame <= 1 ? 0 : (frame - startFrame) / (endFrame - startFrame - 1);
      const eased = segment.panZoom?.easing === 'ease-in-out' ? progress * progress * (3 - 2 * progress) : progress;
      const from = segment.panZoom?.startRect ?? segment.crop ?? { x: 0, y: 0, w: source.width!, h: source.height! };
      const to = segment.panZoom?.endRect ?? from;
      const viewport = {
        x: from.x + (to.x - from.x) * eased, y: from.y + (to.y - from.y) * eased,
        w: from.w + (to.w - from.w) * eased, h: from.h + (to.h - from.h) * eased,
      };
      const foreground = fit === 'crop' ? { width: 1080, height: 1920 } : edlV2BlurPadForegroundSize(from);
      const scaleX = foreground.width / viewport.w;
      const scaleY = foreground.height / viewport.h;
      const offsetX = (1080 - foreground.width) / 2;
      const offsetY = (1920 - foreground.height) / 2;
      const box = segment.subjectBox;
      const left = offsetX + (box.x - viewport.x) * scaleX;
      const top = offsetY + (box.y - viewport.y) * scaleY;
      const right = offsetX + (box.x + box.w - viewport.x) * scaleX;
      const bottom = offsetY + (box.y + box.h - viewport.y) * scaleY;
      if (left < 0 || top < 0 || right > 1080 || bottom > 1440) fail('EDL_V2_SUBJECT_UNSAFE');
    }
  }
  if (value.transition !== undefined) {
    if (!isRecord(value.transition)) fail('EDL_V2_INVALID_TRANSITION');
    exactKeys(value.transition, ['type', 'durationFrames'], 'EDL_V2_INVALID_TRANSITION');
    const type = value.transition.type;
    const durationFrames = value.transition.durationFrames;
    if (type !== 'cut' && type !== 'dissolve' && type !== 'fade-through-black' && type !== 'slide-left') fail('EDL_V2_INVALID_TRANSITION');
    if (typeof durationFrames !== 'number' || !Number.isInteger(durationFrames)
      || (type === 'cut' ? durationFrames !== 0 : durationFrames < 2 || durationFrames > 30)) fail('EDL_V2_INVALID_TRANSITION');
    segment.transition = { type, durationFrames };
  }
  if (value.grade !== undefined) {
    if (value.grade !== 'neutral' && value.grade !== 'warm' && value.grade !== 'cool' && value.grade !== 'crisp') fail('EDL_V2_INVALID_GRADE');
    segment.grade = value.grade;
  }
  if (value.lut !== undefined) {
    if (!isRecord(value.lut)) fail('EDL_V2_INVALID_LUT');
    exactKeys(value.lut, ['source', 'sha256'], 'EDL_V2_INVALID_LUT');
    segment.lut = { source: assertRelativeMediaPath(value.lut.source), sha256: v2Sha(value.lut.sha256) };
  }
  return segment;
}

function v2OutputRange(value: Record<string, unknown>, durationMs: number, code: string): { outputInSec: number; outputOutSec: number } {
  const start = millis(value.outputInSec, code);
  const end = millis(value.outputOutSec, code);
  if (end <= start || end > durationMs) fail(code);
  return { outputInSec: seconds(start), outputOutSec: seconds(end) };
}

/** Validate v2 without mutating caller data. The compiler separately rejects reserved overlays and LUT files. */
export function validateEditPlanV2(raw: unknown): EditPlanV2 {
  if (!isRecord(raw)) fail('EDL_INVALID_PLAN');
  exactKeys(raw, ['schemaVersion', 'resolution', 'fps', 'sources', 'audioTrack', 'narrationSeamFadeMs', 'videoTracks', 'videoHolds', 'overlays', 'subtitles', 'hooks', 'coverFrameSec', 'coverHook'], 'EDL_INVALID_FIELD');
  if (raw.schemaVersion !== EDL_V2_SCHEMA_VERSION) fail('EDL_INVALID_SCHEMA_VERSION');
  if (raw.resolution !== undefined) {
    if (!isRecord(raw.resolution)) fail('EDL_INVALID_RESOLUTION');
    exactKeys(raw.resolution, ['width', 'height'], 'EDL_INVALID_RESOLUTION');
    if (raw.resolution.width !== 1080 || raw.resolution.height !== 1920) fail('EDL_INVALID_RESOLUTION');
  }
  if (raw.fps !== undefined && raw.fps !== 30) fail('EDL_INVALID_FPS');
  if (!Array.isArray(raw.sources) || raw.sources.length === 0 || raw.sources.length > EDL_V2_MAX_SOURCES) fail('EDL_V2_INVALID_SOURCES');
  const sources = raw.sources.map(v2Source);
  const sourceMap = new Map<string, EdlV2Source>();
  for (const source of sources) {
    if (sourceMap.has(source.id)) fail('EDL_V2_DUPLICATE_SOURCE');
    sourceMap.set(source.id, source);
  }
  if (!isRecord(raw.audioTrack)) fail('EDL_V2_INVALID_AUDIO_TRACK');
  exactKeys(raw.audioTrack, ['segments'], 'EDL_V2_INVALID_AUDIO_TRACK');
  if (!Array.isArray(raw.audioTrack.segments) || raw.audioTrack.segments.length === 0
    || raw.audioTrack.segments.length > EDL_V2_MAX_AUDIO_SEGMENTS) fail('EDL_V2_INVALID_AUDIO_TRACK');
  const audioSegments = raw.audioTrack.segments.map((value) => v2AudioSegment(value, sourceMap));
  let audioEndMs = 0;
  for (const segment of audioSegments) {
    if (Math.round(segment.outputInSec * 1000) !== audioEndMs) fail('EDL_V2_AUDIO_GAP_OR_OVERLAP');
    audioEndMs = Math.round(segment.outputOutSec * 1000);
  }
  if (audioEndMs <= 0 || audioEndMs > EDL_MAX_DURATION_MS) fail('EDL_INVALID_DURATION');
  const narrationSeamFadeMs = raw.narrationSeamFadeMs ?? 5;
  if (typeof narrationSeamFadeMs !== 'number' || !Number.isInteger(narrationSeamFadeMs)
    || narrationSeamFadeMs < 0 || narrationSeamFadeMs > 10) fail('EDL_V2_INVALID_SEAM_FADE');
  if (!Array.isArray(raw.videoTracks) || raw.videoTracks.length === 0
    || raw.videoTracks.length > EDL_V2_MAX_VIDEO_TRACKS) fail('EDL_V2_INVALID_VIDEO_TRACKS');
  let videoCount = 0;
  const videoTracks = raw.videoTracks.map((entry): EdlV2VideoTrack => {
    if (!isRecord(entry)) fail('EDL_V2_INVALID_VIDEO_TRACKS');
    exactKeys(entry, ['segments'], 'EDL_V2_INVALID_VIDEO_TRACKS');
    if (!Array.isArray(entry.segments) || entry.segments.length === 0) fail('EDL_V2_INVALID_VIDEO_TRACKS');
    const segments = entry.segments.map((value) => v2VideoSegment(value, sourceMap));
    videoCount += segments.length;
    let previousEnd = 0;
    for (const segment of segments) {
      const start = Math.round(segment.outputInSec * 1000);
      const end = Math.round(segment.outputOutSec * 1000);
      if (start < previousEnd) fail('EDL_V2_VIDEO_TRACK_OVERLAP');
      if (end > audioEndMs) fail('EDL_V2_INVALID_VIDEO');
      previousEnd = end;
    }
    return { segments };
  });
  if (videoCount > EDL_V2_MAX_VIDEO_SEGMENTS) fail('EDL_V2_INVALID_VIDEO_TRACKS');
  const plan: EditPlanV2 = {
    schemaVersion: EDL_V2_SCHEMA_VERSION, resolution: { width: 1080, height: 1920 }, fps: 30,
    sources, audioTrack: { segments: audioSegments }, narrationSeamFadeMs, videoTracks,
  };
  if (raw.videoHolds !== undefined) {
    if (!Array.isArray(raw.videoHolds) || raw.videoHolds.length > EDL_V2_MAX_VIDEO_SEGMENTS) fail('EDL_V2_INVALID_HOLDS');
    plan.videoHolds = raw.videoHolds.map((entry): EdlV2Hold => {
      if (!isRecord(entry)) fail('EDL_V2_INVALID_HOLDS');
      exactKeys(entry, ['outputInSec', 'outputOutSec'], 'EDL_V2_INVALID_HOLDS');
      return v2OutputRange(entry, audioEndMs, 'EDL_V2_INVALID_HOLDS');
    });
  }
  if (raw.overlays !== undefined) {
    if (!Array.isArray(raw.overlays) || raw.overlays.length > EDL_V2_MAX_OVERLAYS) fail('EDL_V2_INVALID_OVERLAYS');
    plan.overlays = raw.overlays.map((entry): EdlV2Overlay => {
      if (!isRecord(entry)) fail('EDL_V2_INVALID_OVERLAYS');
      exactKeys(entry, ['sourceId', 'outputInSec', 'outputOutSec', 'box'], 'EDL_V2_INVALID_OVERLAYS');
      const source = sourceMap.get(v2Id(entry.sourceId));
      if (source?.kind !== 'image') fail('EDL_V2_INVALID_OVERLAYS');
      return {
        sourceId: source.id,
        ...v2OutputRange(entry, audioEndMs, 'EDL_V2_INVALID_OVERLAYS'),
        box: v2Rect(entry.box, 1080, 1920, 'EDL_V2_INVALID_OVERLAYS'),
      };
    });
  }
  if (raw.coverFrameSec !== undefined) {
    const coverMs = millis(raw.coverFrameSec, 'EDL_INVALID_COVER');
    if (coverMs >= audioEndMs) fail('EDL_INVALID_COVER');
    plan.coverFrameSec = seconds(coverMs);
  }
  const textCues = (input: unknown, kind: 'subtitle' | 'hook'): EdlV2TextCue[] | undefined => {
    if (input === undefined) return undefined;
    if (!Array.isArray(input) || input.length > EDL_V2_MAX_TEXT_CUES) fail('EDL_V2_TEXT_CUES_INVALID');
    let previousEndFrame = 0;
    return input.map((entry): EdlV2TextCue => {
      if (!isRecord(entry)) fail('EDL_V2_TEXT_CUES_INVALID');
      exactKeys(entry, ['text', 'startSec', 'endSec', 'style', 'box', 'fontSize'], 'EDL_V2_TEXT_CUES_INVALID');
      const startMs = millis(entry.startSec, 'EDL_V2_TEXT_TIMING_INVALID');
      const endMs = millis(entry.endSec, 'EDL_V2_TEXT_TIMING_INVALID');
      const startFrame = Math.round(startMs * 30 / 1000);
      const endFrame = Math.round(endMs * 30 / 1000);
      if (endMs <= startMs || endMs > audioEndMs || endFrame <= startFrame || startFrame < previousEndFrame) {
        fail('EDL_V2_TEXT_TIMING_INVALID');
      }
      previousEndFrame = endFrame;
      return { ...layoutEdlText(entry, kind), startSec: seconds(startMs), endSec: seconds(endMs) };
    });
  };
  const subtitles = textCues(raw.subtitles, 'subtitle');
  const hooks = textCues(raw.hooks, 'hook');
  if (subtitles) plan.subtitles = subtitles;
  if (hooks) plan.hooks = hooks;
  if (raw.coverHook !== undefined) {
    if (plan.coverFrameSec === undefined) fail('EDL_V2_COVER_HOOK_WITHOUT_FRAME');
    if (!isRecord(raw.coverHook)) fail('EDL_V2_TEXT_INVALID');
    exactKeys(raw.coverHook, ['text', 'style', 'box', 'fontSize'], 'EDL_V2_TEXT_INVALID');
    plan.coverHook = layoutEdlText(raw.coverHook, 'hook');
  }
  for (const subtitle of plan.subtitles ?? []) for (const hook of plan.hooks ?? []) {
    if (Math.round(subtitle.startSec * 30) < Math.round(hook.endSec * 30)
      && Math.round(hook.startSec * 30) < Math.round(subtitle.endSec * 30)
      && subtitle.box.x < hook.box.x + hook.box.w && hook.box.x < subtitle.box.x + subtitle.box.w
      && subtitle.box.y < hook.box.y + hook.box.h && hook.box.y < subtitle.box.y + subtitle.box.h) {
      fail('EDL_V2_TEXT_OVERLAP');
    }
  }

  const boundaries = new Set<number>([0, audioEndMs]);
  for (const track of videoTracks) for (const segment of track.segments) {
    boundaries.add(Math.round(segment.outputInSec * 1000));
    boundaries.add(Math.round(segment.outputOutSec * 1000));
  }
  for (const hold of plan.videoHolds ?? []) {
    boundaries.add(Math.round(hold.outputInSec * 1000));
    boundaries.add(Math.round(hold.outputOutSec * 1000));
  }
  const ordered = [...boundaries].sort((a, b) => a - b);
  let hasPreviousFrame = false;
  for (let index = 0; index + 1 < ordered.length; index += 1) {
    const start = ordered[index]!;
    const end = ordered[index + 1]!;
    if (end <= start) continue;
    const videos = videoTracks.flatMap((track) => track.segments).filter((segment) =>
      Math.round(segment.outputInSec * 1000) <= start && Math.round(segment.outputOutSec * 1000) >= end);
    const holds = (plan.videoHolds ?? []).filter((hold) =>
      Math.round(hold.outputInSec * 1000) <= start && Math.round(hold.outputOutSec * 1000) >= end);
    if (holds.length > 1 || (holds.length && videos.length)) fail('EDL_V2_HOLD_OVERLAP');
    if (videos.length === 0 && holds.length === 0) fail('EDL_V2_VIDEO_GAP');
    if (holds.length && !hasPreviousFrame) fail('EDL_V2_HOLD_WITHOUT_FRAME');
    if (videos.length) hasPreviousFrame = true;
  }
  return plan;
}

export function editPlanV2DurationSec(plan: EditPlanV2): number {
  const normalized = validateEditPlanV2(plan);
  return normalized.audioTrack.segments.at(-1)!.outputOutSec;
}

export function editPlanDurationSec(plan: EditPlan): number {
  const normalized = validateEditPlan(plan);
  let totalMs = 0;
  for (const clip of normalized.clips) totalMs += Math.round((clip.endSec - clip.startSec) * 1000);
  if (normalized.titleCard?.durationSec !== undefined) totalMs += Math.round(normalized.titleCard.durationSec * 1000);
  return totalMs / 1000;
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

/** `HH:MM:SS,mmm` cue sheet. Input is validated again so a hand-built list cannot skip the schema. */
export function generateSrt(subtitles: readonly EditSubtitle[]): string {
  const totalMs = subtitles.reduce((sum, cue) => Math.max(sum, millis(cue.endSec, 'EDL_INVALID_SUBTITLES')), 0);
  const cues = validateSubtitles([...subtitles], Math.max(totalMs, 1));
  if (!cues) return '';
  return cues.map((cue, index) => {
    const text = cue.text.replace(/\r\n?/g, '\n');
    return `${index + 1}\n${formatTimestamp(cue.startSec)} --> ${formatTimestamp(cue.endSec)}\n${text}\n`;
  }).join('\n');
}

function formatTimestamp(sec: number): string {
  const ms = Math.round(sec * 1000);
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  const secondsPart = Math.floor((ms % 60_000) / 1000);
  const millisPart = ms % 1000;
  return `${pad(hours, 2)}:${pad(minutes, 2)}:${pad(secondsPart, 2)},${pad(millisPart, 3)}`;
}
