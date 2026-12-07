/** Declarative edit plan. Callers compile this to ffmpeg argv; they never assemble a shell command. */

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
