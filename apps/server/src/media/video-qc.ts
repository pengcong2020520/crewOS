import { execFile as execFileCallback, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { editPlanV2DurationSec, edlV2BlurPadForegroundSize, validateEditPlanV2, type EditPlanV2, type EdlV2MaskRef, type EdlV2Rect, type EdlV2VideoSegment } from './edl-schema.js';
import { buildMediaSandboxDockerArgs, compileFfmpegArgs, MEDIA_OUTPUT } from './render-edl.js';
import type { AsrTranscript, AsrTranscriber } from './asr-client.js';
import type { PrivacyMaskManifest, SourceRect } from './privacy-mask.js';

export const VIDEO_QC_SCHEMA_VERSION = 1 as const;
export const VIDEO_QC_GATE_IDS = [
  'spec', 'av_sync', 'loudness', 'black', 'freeze', 'silence', 'seam', 'privacy', 'overlay', 'transcript',
] as const;
export type VideoQcGateId = typeof VIDEO_QC_GATE_IDS[number];
export type VideoQcGateVerdict = 'PASS' | 'FAIL' | 'NOT_RUN';
export interface VideoQcTimecode { startSec: number; endSec: number }
export interface VideoQcGate {
  id: VideoQcGateId;
  threshold: Record<string, unknown>;
  rawValue: Record<string, unknown>;
  verdict: VideoQcGateVerdict;
  timecodes: VideoQcTimecode[];
  exceptions: Array<VideoQcTimecode & { reason: string }>;
}
export interface VideoQcReport {
  schemaVersion: typeof VIDEO_QC_SCHEMA_VERSION;
  verdict: 'PASS' | 'BLOCK';
  requiredGates: VideoQcGateId[];
  gates: VideoQcGate[];
  mastering: {
    verdict: 'PASS' | 'FAIL';
    pass1?: { inputI: number; inputLra: number; inputTp: number; inputThresh: number; targetOffset: number };
  };
  reviewArtifacts: 'PASS' | 'FAIL';
  toolVersions: { ffmpeg: string; ffprobe: string };
  imageDigest: string;
  inputSha256: string;
  outputSha256?: string;
  artifacts: Array<{ name: string; sha256: string }>;
}
export interface VideoQcExpectedNarration {
  text: string;
  /** Output-timeline words or phrases, used to locate a swallowed word. */
  segments?: Array<{ startSec: number; endSec: number; text: string }>;
}
export interface VideoQcMaskEvidence { manifestPath: string; qcPath: string; ownerReviewStatus: 'APPROVED' | 'PENDING_OWNER_REVIEW' | 'REJECTED' }
export interface VideoQcOptions {
  editPlan: unknown;
  hostInputsDir: string;
  hostOutputsDir: string;
  inputName: string;
  image: string;
  requiredGates: readonly VideoQcGateId[];
  expectedNarration?: VideoQcExpectedNarration;
  transcriber?: AsrTranscriber;
  maskEvidence?: Record<string, VideoQcMaskEvidence>;
  /** Trusted host dependency, never obtained from the EDL or the evidence JSON. Required for masks. */
  approvalVerifier?: { verifyApproved(binding: Readonly<EdlV2MaskRef>): boolean };
  /** Actual pixel boxes supplied by C6 once present; current EDL v2 itself contains image overlays only. */
  subtitleBoxes?: readonly EdlV2Rect[];
  subtitlePolicy: 'none' | 'required';
  execFileImpl?: VideoQcExecFile;
  dockerBin?: string;
  timeoutMs?: number;
}
export interface VideoQcExecOptions { timeout: number; maxBuffer: number; windowsHide: true }
export type VideoQcExecFile = (
  file: string, args: readonly string[], options: VideoQcExecOptions,
) => Promise<{ stdout: Buffer | string; stderr: Buffer | string }>;

const MASTERED_NAME = 'final-mastered.mp4';
const ASR_NAME = 'qc-asr.wav';
const REPORT_NAME = 'video-qc-v1.json';
const SHEET_NAME = 'contact-sheet.jpg';
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FRAME_SEC = 1 / 30;
const THRESHOLDS: Record<VideoQcGateId, Record<string, unknown>> = {
  spec: { width: 1080, height: 1920, fps: 30, codecVideo: 'h264', pixelFormat: 'yuv420p', codecAudio: 'aac', sampleRateHz: 48000, sar: '1:1', faststart: true, durationToleranceSec: 0.1 },
  av_sync: { maxDifferenceSec: FRAME_SEC },
  loudness: { targetLufs: -14, toleranceLufs: 0.5, maxTruePeakDbtp: -2 },
  black: { pixelThreshold: 0.1, minDurationSec: 0.1 },
  freeze: { noiseDb: -50, minDurationSec: 0.5 },
  silence: { noiseDbfs: -40, minDurationSec: 0.5 },
  seam: { windowSec: 0.005, minStepFullScale: 0.15, minMedianRatio: 8 },
  privacy: { frameCoverage: 'all decoded output frames by EDL replay', maxRgbChannel: 12, edgeInsetOutputPx: 12, minimumMappedBoxPixels: 16 },
  overlay: { leftPx: 86.4, rightPx: 993.6, topPx: 230.4, bottomPx: 1440 },
  transcript: { maxMissingTokens: 0, maxExtraTokens: 0 },
};

function gate(id: VideoQcGateId, verdict: VideoQcGateVerdict, rawValue: Record<string, unknown> = {},
  timecodes: VideoQcTimecode[] = [], exceptions: VideoQcGate['exceptions'] = []): VideoQcGate {
  return { id, threshold: THRESHOLDS[id], rawValue, verdict, timecodes, exceptions };
}

/** Pure verdict logic; missing required gates block just as NOT_RUN does. */
export function finalizeVideoQcReport(report: Omit<VideoQcReport, 'verdict'>): VideoQcReport {
  if (!Array.isArray(report.requiredGates) || report.requiredGates.length !== VIDEO_QC_GATE_IDS.length
    || new Set(report.requiredGates).size !== report.requiredGates.length
    || report.requiredGates.some((id) => !VIDEO_QC_GATE_IDS.includes(id))) throw new Error('VIDEO_QC_REQUIRED_GATES');
  if (new Set(report.gates.map((item) => item.id)).size !== report.gates.length) throw new Error('VIDEO_QC_DUPLICATE_GATE');
  const byId = new Map(report.gates.map((item) => [item.id, item]));
  const passed = report.gates.length === VIDEO_QC_GATE_IDS.length && report.mastering.verdict === 'PASS'
    && report.reviewArtifacts === 'PASS'
    && report.toolVersions.ffmpeg !== 'UNKNOWN' && report.toolVersions.ffprobe !== 'UNKNOWN'
    && report.requiredGates.every((id) => byId.get(id)?.verdict === 'PASS');
  return { ...report, verdict: passed ? 'PASS' : 'BLOCK' };
}

function asText(bytes: Buffer | string): string { return typeof bytes === 'string' ? bytes : bytes.toString('utf8'); }
function asBytes(bytes: Buffer | string): Buffer { return typeof bytes === 'string' ? Buffer.from(bytes, 'binary') : bytes; }
function finite(value: unknown): number {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : typeof value === 'number' ? value : Number.NaN;
  return Number.isFinite(number) ? number : Number.NaN;
}
function round(value: number): number { return Math.round(value * 1_000_000) / 1_000_000; }
function timecode(startSec: number, endSec = startSec): VideoQcTimecode {
  return { startSec: round(Math.max(0, startSec)), endSec: round(Math.max(startSec, endSec)) };
}
function safeName(name: string): string {
  if (!FILE_NAME.test(name) || name === '.' || name === '..') throw new Error('VIDEO_QC_FILE_NAME');
  return name;
}
async function ordinaryFile(filePath: string): Promise<void> {
  const stat = await lstat(filePath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0) throw new Error('VIDEO_QC_FILE_INVALID');
}
async function ordinaryDir(dir: string): Promise<{ path: string; mode: number }> {
  if (!path.isAbsolute(dir) || dir.split(path.sep).includes('..') || /[\0\r\n,]/.test(dir)) throw new Error('VIDEO_QC_DIR');
  const resolved = path.resolve(dir);
  const stat = await lstat(resolved);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('VIDEO_QC_DIR');
  if (await realpath(resolved) !== resolved) throw new Error('VIDEO_QC_DIR');
  return { path: resolved, mode: stat.mode & 0o7777 };
}
async function sha256(filePath: string): Promise<string> {
  await ordinaryFile(filePath);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}
function defaultExec(file: string, args: readonly string[], options: VideoQcExecOptions): Promise<{ stdout: Buffer; stderr: Buffer }> {
  return new Promise((resolve, reject) => {
    execFileCallback(file, args, { encoding: 'buffer', timeout: options.timeout, maxBuffer: options.maxBuffer, windowsHide: true },
      (error, stdout, stderr) => error ? reject(new Error('VIDEO_QC_SANDBOX_EXEC')) : resolve({ stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) }));
  });
}

class Sandbox {
  constructor(private readonly image: string, private readonly inputsDir: string, private readonly outputsDir: string,
    private readonly dockerBin: string, private readonly exec: VideoQcExecFile, private readonly timeout: number) {}
  async run(command: readonly string[], readOnly = true): Promise<{ stdout: Buffer; stderr: string }> {
    const args = buildMediaSandboxDockerArgs({ image: this.image, inputsDir: this.inputsDir,
      outputsDir: this.outputsDir, outputsReadOnly: readOnly, commandArgs: command });
    const result = await this.exec(this.dockerBin, args, { timeout: this.timeout, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
    return { stdout: asBytes(result.stdout), stderr: asText(result.stderr) };
  }

  /** One reusable cropped RGB frame; stdout is consumed with backpressure, never buffered by execFile. */
  async inspectVideoFrames(input: string, crop: SourceRect, onFrame: (index: number, rgb: Buffer) => void): Promise<number> {
    const args = buildMediaSandboxDockerArgs({ image: this.image, inputsDir: this.inputsDir,
      outputsDir: this.outputsDir, outputsReadOnly: true, commandArgs: [
        'ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', input,
        '-map', '0:v:0', '-an', '-vsync', '0', '-vf',
        `format=rgb24,crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}:exact=1`,
        '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-',
      ] });
    const child = spawn(this.dockerBin, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let processError: Error | undefined;
    child.once('error', (error) => { processError = error; });
    const closed = new Promise<number | null>((resolve) => child.once('close', (code) => resolve(code)));
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, this.timeout);
    const frameBytes = crop.width * crop.height * 3;
    const frame = Buffer.allocUnsafe(frameBytes);
    let filled = 0;
    let count = 0;
    try {
      for await (const chunk of child.stdout) {
        let offset = 0;
        while (offset < chunk.length) {
          const bytes = Math.min(frameBytes - filled, chunk.length - offset);
          chunk.copy(frame, filled, offset, offset + bytes);
          filled += bytes;
          offset += bytes;
          if (filled === frameBytes) {
            onFrame(count, frame);
            count += 1;
            filled = 0;
          }
        }
      }
      const code = await closed;
      if (timedOut || processError || code !== 0) throw new Error('VIDEO_QC_SANDBOX_EXEC');
      if (filled !== 0) throw new Error('VIDEO_QC_FRAME_INVALID');
      return count;
    } catch (error) {
      child.kill('SIGKILL');
      await closed;
      throw error;
    } finally { clearTimeout(timer); }
  }
}

export function parseLoudnormPass1(stderr: string): NonNullable<VideoQcReport['mastering']['pass1']> {
  const matches = [...stderr.matchAll(/\{\s*"input_i"[\s\S]*?"target_offset"\s*:\s*"?[+-]?(?:\d+(?:\.\d+)?|inf)"?\s*\}/g)];
  const block = matches.at(-1)?.[0];
  if (!block) throw new Error('VIDEO_QC_LOUDNORM_PARSE');
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(block) as Record<string, unknown>; }
  catch { throw new Error('VIDEO_QC_LOUDNORM_PARSE'); }
  const inputI = finite(parsed.input_i);
  const inputLra = finite(parsed.input_lra);
  const inputTp = finite(parsed.input_tp);
  const inputThresh = finite(parsed.input_thresh);
  const targetOffset = finite(parsed.target_offset);
  if (![inputI, inputLra, inputTp, inputThresh, targetOffset].every(Number.isFinite)) throw new Error('VIDEO_QC_LOUDNORM_PARSE');
  return { inputI, inputLra, inputTp, inputThresh, targetOffset };
}

export function parseEbur128(stderr: string): { integratedLufs: number; truePeakDbtp: number } {
  const summary = stderr.slice(stderr.lastIndexOf('Summary:'));
  const integrated = /Integrated loudness:\s*I:\s*([+-]?\d+(?:\.\d+)?)\s*LUFS/s.exec(summary);
  const peak = /True peak:\s*Peak:\s*([+-]?\d+(?:\.\d+)?)\s*dBFS/s.exec(summary);
  const integratedLufs = finite(integrated?.[1]);
  const truePeakDbtp = finite(peak?.[1]);
  if (!Number.isFinite(integratedLufs) || !Number.isFinite(truePeakDbtp)) throw new Error('VIDEO_QC_EBUR128_PARSE');
  return { integratedLufs, truePeakDbtp };
}

type Interval = { startSec: number; endSec: number; durationSec: number };
export function parseDetectIntervals(stderr: string, kind: 'black' | 'freeze' | 'silence', durationSec: number): Interval[] {
  if (kind === 'black') {
    const complete = [...stderr.matchAll(/black_start:([\d.]+)\s+black_end:([\d.]+)\s+black_duration:([\d.]+)/g)]
      .map((match) => ({ startSec: finite(match[1]), endSec: finite(match[2]), durationSec: finite(match[3]) }));
    const starts = [...stderr.matchAll(/black_start:([\d.]+)/g)].map((match) => finite(match[1]));
    return starts.filter(Number.isFinite).map((startSec, index) => {
      const observed = complete[index];
      return observed?.startSec === startSec ? observed : { startSec, endSec: durationSec, durationSec: durationSec - startSec };
    });
  }
  const starts = [...stderr.matchAll(kind === 'freeze' ? /freeze_start:\s*([\d.]+)/g : /silence_start:\s*([\d.]+)/g)]
    .map((match) => finite(match[1]));
  const ends = [...stderr.matchAll(kind === 'freeze' ? /freeze_end:\s*([\d.]+)/g : /silence_end:\s*([\d.]+)/g)]
    .map((match) => finite(match[1]));
  return starts.filter(Number.isFinite).map((startSec, index) => {
    const endSec = Number.isFinite(ends[index]) ? ends[index]! : durationSec;
    return { startSec, endSec, durationSec: Math.max(0, endSec - startSec) };
  });
}

function classifyIntervals(id: 'black' | 'freeze' | 'silence', intervals: Interval[], plan: EditPlanV2): VideoQcGate {
  const allowed = id === 'freeze' ? (plan.videoHolds ?? []).map((hold) => ({
    startSec: hold.outputInSec, endSec: hold.outputOutSec, reason: 'EDL_VIDEO_HOLD',
  })) : id === 'black' ? fadeBlackIntervals(plan) : [];
  const exceptions: VideoQcGate['exceptions'] = [];
  const violations: VideoQcTimecode[] = [];
  for (const interval of intervals) {
    const slack = id === 'freeze' ? FRAME_SEC : 0.000001;
    const match = allowed.find((hold) => interval.startSec >= hold.startSec - slack && interval.endSec <= hold.endSec + slack);
    if (match) exceptions.push({ ...timecode(interval.startSec, interval.endSec), reason: match.reason });
    else violations.push(timecode(interval.startSec, interval.endSec));
  }
  return gate(id, violations.length ? 'FAIL' : 'PASS', { intervals }, violations, exceptions);
}

/** C5 replaces precisely these global frames with the fadeblack transition stage. */
export function fadeBlackIntervals(plan: EditPlanV2): Array<VideoQcTimecode & { reason: string }> {
  const intervals: Array<VideoQcTimecode & { reason: string }> = [];
  for (const track of plan.videoTracks) for (const entering of track.segments) {
    const transition = entering.transition;
    if (transition?.type !== 'fade-through-black') continue;
    const boundaryFrame = Math.round(entering.outputInSec * 30);
    const outgoing = visibleSegment(plan, (boundaryFrame - 0.5) / 30);
    const incoming = visibleSegment(plan, (boundaryFrame + 0.5) / 30);
    if (!outgoing || incoming !== entering || outgoing === entering
      || (plan.videoHolds ?? []).some((hold) => hold.outputInSec < entering.outputInSec
        && hold.outputOutSec >= entering.outputInSec)) continue;
    const startFrame = boundaryFrame - Math.floor(transition.durationFrames / 2);
    const endFrame = boundaryFrame + Math.ceil(transition.durationFrames / 2);
    intervals.push({ ...timecode(startFrame / 30, endFrame / 30), reason: 'EDL_FADE_THROUGH_BLACK' });
  }
  return intervals;
}

function parseRate(value: unknown): number {
  if (typeof value !== 'string' || !/^\d+\/\d+$/.test(value)) return Number.NaN;
  const [a, b] = value.split('/').map(Number);
  return b ? a! / b : Number.NaN;
}
async function faststart(filePath: string): Promise<boolean> {
  const handle = await open(filePath, 'r');
  try {
    const fileSize = (await handle.stat()).size;
    let offset = 0;
    let moov = Number.POSITIVE_INFINITY;
    let mdat = Number.POSITIVE_INFINITY;
    for (let count = 0; count < 128 && offset + 8 <= fileSize; count += 1) {
      const header = Buffer.alloc(16);
      await handle.read(header, 0, 16, offset);
      let size = header.readUInt32BE(0);
      const type = header.toString('ascii', 4, 8);
      const minimum = size === 1 ? 16 : 8;
      if (size === 1) size = Number(header.readBigUInt64BE(8));
      if (size === 0) size = fileSize - offset;
      if (!Number.isSafeInteger(size) || size < minimum || offset + size > fileSize) return false;
      if (type === 'moov') moov = offset;
      if (type === 'mdat') mdat = offset;
      if (moov !== Number.POSITIVE_INFINITY && mdat !== Number.POSITIVE_INFINITY) break;
      offset += size;
    }
    return moov < mdat;
  } finally { await handle.close(); }
}

type ProbeStream = Record<string, unknown>;
function streamDuration(stream: ProbeStream): number {
  const direct = finite(stream.duration);
  if (Number.isFinite(direct)) return direct;
  const timeBase = parseRate(stream.time_base);
  const ticks = finite(stream.duration_ts);
  return Number.isFinite(timeBase) && Number.isFinite(ticks) ? ticks * timeBase : Number.NaN;
}
function probeDurations(raw: string): { videoDurationSec: number; audioDurationSec: number } {
  let parsed: { format?: Record<string, unknown>; streams?: ProbeStream[] };
  try { parsed = JSON.parse(raw) as typeof parsed; }
  catch { throw new Error('VIDEO_QC_PROBE_PARSE'); }
  const video = parsed.streams?.find((stream) => stream.codec_type === 'video');
  const audio = parsed.streams?.find((stream) => stream.codec_type === 'audio');
  if (!video || !audio) throw new Error('VIDEO_QC_PROBE_PARSE');
  return { videoDurationSec: streamDuration(video), audioDurationSec: streamDuration(audio) };
}
function specGates(raw: string, expectedDurationSec: number, hasFaststart: boolean,
  inputDurations: { videoDurationSec: number; audioDurationSec: number }): [VideoQcGate, VideoQcGate, number] {
  let parsed: { format?: Record<string, unknown>; streams?: ProbeStream[] };
  try { parsed = JSON.parse(raw) as typeof parsed; }
  catch { throw new Error('VIDEO_QC_PROBE_PARSE'); }
  const video = parsed.streams?.find((stream) => stream.codec_type === 'video');
  const audio = parsed.streams?.find((stream) => stream.codec_type === 'audio');
  const durationSec = finite(parsed.format?.duration);
  if (!video || !audio || !Number.isFinite(durationSec)) throw new Error('VIDEO_QC_PROBE_PARSE');
  const fps = parseRate(video.avg_frame_rate);
  const realFps = parseRate(video.r_frame_rate);
  const videoDurationSec = streamDuration(video);
  const audioDurationSec = streamDuration(audio);
  const rawValue = {
    width: video.width, height: video.height, codecVideo: video.codec_name, pixelFormat: video.pix_fmt,
    fps, nominalFps: realFps, codecAudio: audio.codec_name, sampleRateHz: finite(audio.sample_rate),
    sar: video.sample_aspect_ratio, durationSec, targetDurationSec: expectedDurationSec, faststart: hasFaststart,
  };
  const pass = video.width === 1080 && video.height === 1920 && video.codec_name === 'h264'
    && video.pix_fmt === 'yuv420p' && fps === 30 && realFps === 30 && audio.codec_name === 'aac'
    && finite(audio.sample_rate) === 48000 && (video.sample_aspect_ratio === '1:1' || video.sample_aspect_ratio === undefined)
    && hasFaststart && Math.abs(durationSec - expectedDurationSec) <= 0.1;
  const spec = gate('spec', pass ? 'PASS' : 'FAIL', rawValue, pass ? [] : [timecode(0, durationSec)]);
  const differenceSec = Math.abs(videoDurationSec - audioDurationSec);
  const inputDifferenceSec = Math.abs(inputDurations.videoDurationSec - inputDurations.audioDurationSec);
  const syncPass = Number.isFinite(differenceSec) && differenceSec <= FRAME_SEC + 1e-6
    && Number.isFinite(inputDifferenceSec) && inputDifferenceSec <= FRAME_SEC + 1e-6;
  const sync = gate('av_sync', syncPass ? 'PASS' : 'FAIL', {
    videoDurationSec, audioDurationSec, differenceSec,
    inputVideoDurationSec: inputDurations.videoDurationSec,
    inputAudioDurationSec: inputDurations.audioDurationSec, inputDifferenceSec,
  }, syncPass ? [] : [...(differenceSec > FRAME_SEC ? [timecode(Math.min(videoDurationSec, audioDurationSec),
    Math.max(videoDurationSec, audioDurationSec))] : []),
    ...(inputDifferenceSec > FRAME_SEC ? [timecode(Math.min(inputDurations.videoDurationSec, inputDurations.audioDurationSec),
      Math.max(inputDurations.videoDurationSec, inputDurations.audioDurationSec))] : [])]);
  return [spec, sync, durationSec];
}

function seamTimes(plan: EditPlanV2): number[] {
  const times = new Set<number>();
  for (const segment of plan.audioTrack.segments.slice(1)) times.add(segment.outputInSec);
  return [...times].sort((a, b) => a - b);
}
function allSeamTimes(plan: EditPlanV2): number[] {
  const times = new Set<number>(seamTimes(plan));
  for (const track of plan.videoTracks) for (const segment of track.segments) {
    if (segment.outputInSec > 0) times.add(segment.outputInSec);
  }
  for (const hold of plan.videoHolds ?? []) { if (hold.outputInSec > 0) times.add(hold.outputInSec); }
  return [...times].sort((a, b) => a - b);
}
function median(values: readonly number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}
export function measureSeamPcm(bytes: Buffer, seamSec: number, windowStartSec: number): {
  seamSec: number; maxStep: number; medianStep: number; ratio: number; stepTimeSec: number; click: boolean;
} {
  if (bytes.length % 4 !== 0 || bytes.length < 16) throw new Error('VIDEO_QC_PCM_INVALID');
  const samples = bytes.length / 4;
  const center = Math.round((seamSec - windowStartSec) * 48000);
  const half = Math.round(0.005 * 48000);
  const differences: number[] = [];
  for (let index = 1; index < samples; index += 1) {
    const difference = Math.abs(bytes.readFloatLE(index * 4) - bytes.readFloatLE((index - 1) * 4));
    if (!Number.isFinite(difference)) throw new Error('VIDEO_QC_PCM_INVALID');
    differences.push(difference);
  }
  const baseline = median(differences.filter((_, index) => Math.abs(index - center) > half));
  let maxStep = 0;
  let stepIndex = center;
  for (let index = Math.max(1, center - half); index < Math.min(samples, center + half); index += 1) {
    const difference = differences[index - 1]!;
    if (difference > maxStep) { maxStep = difference; stepIndex = index; }
  }
  const ratio = baseline > 0 ? maxStep / baseline : maxStep > 0 ? Number.POSITIVE_INFINITY : 0;
  return { seamSec, maxStep: round(maxStep), medianStep: round(baseline), ratio: Number.isFinite(ratio) ? round(ratio) : 1e9,
    stepTimeSec: round(windowStartSec + stepIndex / 48000), click: maxStep > 0.15 && ratio > 8 };
}

function words(text: string): string[] {
  const normalized = text.normalize('NFKC').toLowerCase();
  return normalized.match(/[\p{Script=Han}]|[\p{L}\p{N}]+/gu) ?? [];
}
function transcriptDiff(expected: VideoQcExpectedNarration, actual: AsrTranscript,
  durationSec: number): { missing: string[]; extra: string[]; timecodes: VideoQcTimecode[] } {
  const left = words(expected.text);
  const right = words(actual.plainText);
  if (!left.length) throw new Error('VIDEO_QC_EXPECTED_TEXT');
  if (left.length * right.length > 4_000_000) throw new Error('VIDEO_QC_TRANSCRIPT_COMPLEXITY');
  const rows: Uint16Array[] = Array.from({ length: left.length + 1 }, () => new Uint16Array(right.length + 1));
  for (let i = left.length - 1; i >= 0; i -= 1) for (let j = right.length - 1; j >= 0; j -= 1) {
    rows[i]![j] = left[i] === right[j] ? 1 + rows[i + 1]![j + 1]! : Math.max(rows[i + 1]![j]!, rows[i]![j + 1]!);
  }
  let i = 0;
  let j = 0;
  const missing: string[] = [];
  const extra: string[] = [];
  const timecodes: VideoQcTimecode[] = [];
  const expectedTokens = expected.segments?.flatMap((segment) => words(segment.text).map((token) => ({ token, startSec: segment.startSec, endSec: segment.endSec }))) ?? [];
  const actualTokens = actual.segments.flatMap((segment) => words(segment.text).map((token) => ({ token,
    startSec: segment.startSec, endSec: segment.endSec })));
  while (i < left.length || j < right.length) {
    if (i < left.length && j < right.length && left[i] === right[j]) { i += 1; j += 1; continue; }
    if (i < left.length && (j >= right.length || rows[i + 1]![j]! >= rows[i]![j + 1]!)) {
      missing.push(left[i]!);
      const location = expectedTokens[i];
      timecodes.push(location && location.token === left[i] ? timecode(location.startSec, location.endSec) : timecode(0, durationSec));
      i += 1;
    } else {
      extra.push(right[j]!);
      const location = actualTokens[j];
      timecodes.push(location && location.token === right[j] ? timecode(location.startSec, location.endSec) : timecode(0, durationSec));
      j += 1;
    }
  }
  return { missing, extra, timecodes };
}

function overlayGate(plan: EditPlanV2, subtitleBoxes: readonly EdlV2Rect[] | undefined, subtitlePolicy: 'none' | 'required'): VideoQcGate {
  if (subtitlePolicy === 'required' && !subtitleBoxes?.length) return gate('overlay', 'NOT_RUN', { reason: 'SUBTITLE_BOXES_MISSING' });
  const boxes = [...(plan.overlays ?? []).map((overlay) => ({ ...overlay.box, kind: 'overlay', startSec: overlay.outputInSec, endSec: overlay.outputOutSec })),
    ...(subtitleBoxes ?? []).map((box) => ({ ...box, kind: 'subtitle', startSec: 0, endSec: editPlanV2DurationSec(plan) }))];
  const invalid = boxes.filter((box) => ![box.x, box.y, box.w, box.h].every(Number.isFinite)
    || box.w <= 0 || box.h <= 0 || box.x < 86.4 || box.y < 230.4 || box.x + box.w > 993.6 || box.y + box.h > 1440);
  return gate('overlay', invalid.length ? 'FAIL' : 'PASS', { boxes }, invalid.map((box) => timecode(box.startSec, box.endSec)));
}

function checkedMaskEvidence(plan: EditPlanV2, options: VideoQcOptions, hostInputsDir: string) {
  const records = options.maskEvidence ?? {};
  const approvalVerifier = options.approvalVerifier ?? { verifyApproved: () => false };
  for (const source of plan.sources) {
    if (!source.privacy.requiresMask) continue;
    const binding = source.privacy.mask;
    const evidence = records[source.id];
    if (!evidence || !binding) throw new Error('VIDEO_QC_MASK_EVIDENCE_MISSING');
    if (evidence.ownerReviewStatus !== 'APPROVED' || typeof approvalVerifier.verifyApproved !== 'function'
      || approvalVerifier.verifyApproved(Object.freeze({ ...binding })) !== true) throw new Error('VIDEO_QC_MASK_OWNER_REVIEW');
  }
  return { hostInputsDir, records, approvalVerifier };
}

interface MaskRecord { manifest: PrivacyMaskManifest; sourceId: string }
async function loadMaskRecords(plan: EditPlanV2, options: VideoQcOptions, inputsDir: string): Promise<MaskRecord[]> {
  const records: MaskRecord[] = [];
  for (const source of plan.sources) {
    if (!source.privacy.requiresMask) continue;
    const evidence = options.maskEvidence?.[source.id];
    const ref = source.privacy.mask;
    if (!evidence || !ref) throw new Error('VIDEO_QC_MASK_EVIDENCE_MISSING');
    await ordinaryFile(evidence.manifestPath);
    await ordinaryFile(evidence.qcPath);
    if (await sha256(evidence.manifestPath) !== ref.manifestSha256 || await sha256(evidence.qcPath) !== ref.qcSha256) {
      throw new Error('VIDEO_QC_MASK_EVIDENCE_SHA');
    }
    const derivativePath = path.join(inputsDir, source.path);
    const actualPath = await realpath(derivativePath);
    if (!actualPath.startsWith(`${inputsDir}${path.sep}`)) throw new Error('VIDEO_QC_MASK_DERIVATIVE_ESCAPE');
    if (await sha256(derivativePath) !== ref.derivativeSha256) throw new Error('VIDEO_QC_MASK_DERIVATIVE_SHA');
    let manifest: PrivacyMaskManifest;
    let qc: Record<string, unknown>;
    try { manifest = JSON.parse(await readFile(evidence.manifestPath, 'utf8')) as PrivacyMaskManifest;
      qc = JSON.parse(await readFile(evidence.qcPath, 'utf8')) as Record<string, unknown>; }
    catch { throw new Error('VIDEO_QC_MASK_EVIDENCE_PARSE'); }
    if (manifest.schemaVersion !== 1 || manifest.mask !== 'opaque-black' || manifest.sourceSha256 !== ref.sourceSha256
      || qc.schemaVersion !== 1 || qc.status !== 'PASS' || qc.derivativeSha256 !== ref.derivativeSha256
      || !Array.isArray(manifest.segments) || !manifest.segments.length) throw new Error('VIDEO_QC_MASK_EVIDENCE_INVALID');
    records.push({ sourceId: source.id, manifest });
  }
  return records;
}
function visibleSegment(plan: EditPlanV2, sec: number): EdlV2VideoSegment | undefined {
  let selected: EdlV2VideoSegment | undefined;
  for (const track of plan.videoTracks) for (const segment of track.segments) {
    if (sec >= segment.outputInSec && sec < segment.outputOutSec) selected = segment;
  }
  return selected;
}
function intersect(rect: SourceRect, crop: EdlV2Rect): SourceRect | undefined {
  const left = Math.max(rect.x, crop.x);
  const top = Math.max(rect.y, crop.y);
  const right = Math.min(rect.x + rect.width, crop.x + crop.w);
  const bottom = Math.min(rect.y + rect.height, crop.y + crop.h);
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : undefined;
}
function mappedMaskRect(sourceRect: SourceRect, segment: EdlV2VideoSegment, sourceWidth: number, sourceHeight: number,
  frameNumber: number): SourceRect | undefined {
  let crop: EdlV2Rect = segment.crop ?? { x: 0, y: 0, w: sourceWidth, h: sourceHeight };
  if (segment.panZoom) {
    const first = Math.round(segment.outputInSec * 30);
    const frames = Math.round(segment.outputOutSec * 30) - first;
    const progress = frames <= 1 ? 0 : Math.max(0, Math.min(1, (frameNumber - first) / (frames - 1)));
    const eased = segment.panZoom.easing === 'ease-in-out' ? progress * progress * (3 - 2 * progress) : progress;
    const start = segment.panZoom.startRect;
    const end = segment.panZoom.endRect;
    crop = { x: start.x + (end.x - start.x) * eased, y: start.y + (end.y - start.y) * eased,
      w: start.w + (end.w - start.w) * eased, h: start.h + (end.h - start.h) * eased };
  }
  const clipped = intersect(sourceRect, crop);
  if (!clipped) return undefined;
  const foreground = segment.fit === 'crop' ? { width: 1080, height: 1920 }
    : segment.panZoom ? edlV2BlurPadForegroundSize(segment.panZoom.startRect)
      : edlV2BlurPadForegroundSize(crop);
  const scaleX = foreground.width / crop.w;
  const scaleY = foreground.height / crop.h;
  const offsetX = (1080 - foreground.width) / 2;
  const offsetY = (1920 - foreground.height) / 2;
  // H.264 chroma subsampling and deblocking can tint pixels immediately beside a hard mask edge.
  // C1 pads sensitive regions; checking the interior avoids treating codec edge ringing as leaked UI.
  const inset = 12;
  const x = Math.ceil(offsetX + (clipped.x - crop.x) * scaleX + inset);
  const y = Math.ceil(offsetY + (clipped.y - crop.y) * scaleY + inset);
  const right = Math.floor(offsetX + (clipped.x + clipped.width - crop.x) * scaleX - inset);
  const bottom = Math.floor(offsetY + (clipped.y + clipped.height - crop.y) * scaleY - inset);
  if (right <= x || bottom <= y) throw new Error('VIDEO_QC_MASK_BOX_TOO_SMALL');
  return { x, y, width: right - x, height: bottom - y };
}
export function inspectOpaqueRgb(frame: Buffer, frameWidth: number, frameHeight: number, rect: SourceRect): { maxChannel: number; pixelsChecked: number } {
  if (frame.length !== frameWidth * frameHeight * 3 || rect.x < 0 || rect.y < 0
    || rect.x + rect.width > frameWidth || rect.y + rect.height > frameHeight) throw new Error('VIDEO_QC_FRAME_INVALID');
  let maxChannel = 0;
  for (let y = rect.y; y < rect.y + rect.height; y += 1) for (let x = rect.x; x < rect.x + rect.width; x += 1) {
    const offset = (y * frameWidth + x) * 3;
    maxChannel = Math.max(maxChannel, frame[offset]!, frame[offset + 1]!, frame[offset + 2]!);
  }
  return { maxChannel, pixelsChecked: rect.width * rect.height };
}

function frameHashes(text: string): string[] {
  const hashes = text.split(/\r?\n/).filter((line) => !line.startsWith('#') && line.trim() !== '').map((line) => {
    const match = /^\s*\d+,\s*-?\d+,\s*-?\d+,\s*\d+,\s*\d+,\s*([a-f0-9]{32})\s*$/i.exec(line);
    if (!match) throw new Error('VIDEO_QC_FRAME_HASH_PARSE');
    return match[1]!.toLowerCase();
  });
  if (!hashes.length) throw new Error('VIDEO_QC_FRAME_HASH_EMPTY');
  return hashes;
}

/** Rebuild the C5 picture from the SHA-bound masked source, then compare every decoded frame. */
async function replayFrameProof(plan: EditPlanV2, options: VideoQcOptions, sandbox: Sandbox,
  inputsDir: string, outputsDir: string, durationSec: number): Promise<{ framesChecked: number; mismatchFrames: number[] }> {
  const stageName = '.qc-replay';
  const stageHostDir = path.join(outputsDir, stageName);
  const replayHostPath = path.join(outputsDir, MEDIA_OUTPUT.video);
  await mkdir(stageHostDir, { mode: 0o777 });
  await chmod(stageHostDir, 0o777);
  try {
    const compiled = compileFfmpegArgs(plan, { inputsDir: '/inputs', outputsDir: '/outputs',
      stageDir: `/outputs/${stageName}`, v2MaskEvidence: checkedMaskEvidence(plan, options, inputsDir) });
    if (!compiled.stageArgs || !compiled.manifestFiles) throw new Error('VIDEO_QC_REPLAY_COMPILE');
    for (const args of compiled.stageArgs) await sandbox.run(['ffmpeg', ...args], false);
    for (const manifest of compiled.manifestFiles) {
      if (path.dirname(manifest.path) !== `/outputs/${stageName}`) throw new Error('VIDEO_QC_REPLAY_MANIFEST');
      await writeFile(path.join(stageHostDir, path.basename(manifest.path)), manifest.contents, { mode: 0o644 });
    }
    await sandbox.run(['ffmpeg', ...compiled.renderArgs], false);
    await ordinaryFile(replayHostPath);
    const digest = async (input: string) => frameHashes(asText((await sandbox.run([
      'ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', input,
      '-map', '0:v:0', '-f', 'framemd5', '-',
    ])).stdout));
    const [actual, expected] = await Promise.all([
      digest(`/inputs/${safeName(options.inputName)}`), digest(`/outputs/${MEDIA_OUTPUT.video}`),
    ]);
    const targetFrames = Math.round(durationSec * 30);
    const mismatchFrames: number[] = [];
    for (let frame = 0; frame < Math.max(targetFrames, actual.length, expected.length); frame += 1) {
      if (actual[frame] === undefined || expected[frame] === undefined || actual[frame] !== expected[frame]) {
        mismatchFrames.push(frame);
      }
    }
    return { framesChecked: Math.min(actual.length, expected.length), mismatchFrames };
  } finally {
    await rm(stageHostDir, { recursive: true, force: true });
    await rm(replayHostPath, { force: true });
  }
}

async function privacyGate(plan: EditPlanV2, options: VideoQcOptions, sandbox: Sandbox,
  inputDir: string, outputDir: string, durationSec: number): Promise<VideoQcGate> {
  const masked = plan.sources.filter((source) => source.privacy.requiresMask);
  if (!masked.length) return gate('privacy', 'PASS', { masksChecked: 0, samples: [] });
  const records = await loadMaskRecords(plan, options, inputDir);
  const proof = await replayFrameProof(plan, options, sandbox, inputDir, outputDir, durationSec);
  const transitionRanges = plan.videoTracks.flatMap((track) => track.segments)
    .filter((segment) => segment.transition && segment.transition.type !== 'cut')
    .map((segment) => {
      const boundary = Math.round(segment.outputInSec * 30);
      return { start: boundary - Math.floor(segment.transition!.durationFrames / 2),
        end: boundary + Math.ceil(segment.transition!.durationFrames / 2) };
    });
  const samples: Array<{ sourceId: string; timeSec: number; box: SourceRect; maxChannel: number; pixelsChecked: number }> = [];
  const violations: VideoQcTimecode[] = proof.mismatchFrames.map((frame) => timecode(frame / 30, (frame + 1) / 30));
  const planned = new Map<number, Array<{ sourceId: string; timeSec: number; box: SourceRect }>>();
  for (const record of records) {
    const source = plan.sources.find((item) => item.id === record.sourceId)!;
    const manifest = record.manifest;
    const sourceFps = manifest.probe.frameRateNum / manifest.probe.frameRateDen;
    if (!Number.isFinite(sourceFps) || sourceFps <= 0 || manifest.probe.width !== source.width || manifest.probe.height !== source.height) {
      throw new Error('VIDEO_QC_MASK_PROBE_MISMATCH');
    }
    const frameNumbers = new Set<number>();
    for (let sec = 0; sec < durationSec; sec += 2) frameNumbers.add(Math.floor(sec * 30));
    for (const track of plan.videoTracks) for (const segment of track.segments) if (segment.sourceId === source.id) {
      frameNumbers.add(Math.ceil(segment.outputInSec * 30));
      frameNumbers.add(Math.floor(segment.outputOutSec * 30) - 1);
      for (const mask of manifest.segments) {
        const start = segment.outputInSec + mask.startSec - segment.sourceInSec;
        const end = segment.outputInSec + mask.endSec - segment.sourceInSec;
        frameNumbers.add(Math.ceil(start * 30));
        frameNumbers.add(Math.floor(end * 30) - 1);
      }
    }
    for (const frameNumber of [...frameNumbers].sort((a, b) => a - b)) {
      if (frameNumber < 0 || frameNumber >= durationSec * 30) continue;
      if (transitionRanges.some((range) => frameNumber >= range.start && frameNumber < range.end)) continue;
      const sec = (frameNumber + 0.5) / 30;
      const visible = visibleSegment(plan, sec);
      if (!visible || visible.sourceId !== source.id) continue;
      const sourceSec = visible.sourceInSec + sec - visible.outputInSec;
      const sourceFrame = Math.floor(sourceSec * sourceFps + 1e-6);
      const active = manifest.segments.filter((segment) => sourceFrame >= segment.startFrame && sourceFrame <= segment.endFrame);
      if (!active.length) continue;
      for (const mask of active) {
        let rect = mask.sourceRect;
        if (manifest.probe.displayRotationDeg === 180) rect = {
          x: manifest.probe.width - rect.x - rect.width, y: manifest.probe.height - rect.y - rect.height,
          width: rect.width, height: rect.height,
        };
        else if (manifest.probe.displayRotationDeg !== 0) throw new Error('VIDEO_QC_MASK_ROTATION');
        const box = mappedMaskRect(rect, visible, source.width!, source.height!, frameNumber);
        if (!box) continue;
        if (box.width * box.height < 16) throw new Error('VIDEO_QC_MASK_BOX_TOO_SMALL');
        const tasks = planned.get(frameNumber) ?? [];
        tasks.push({ sourceId: source.id, timeSec: round(sec), box });
        planned.set(frameNumber, tasks);
      }
    }
  }
  let left = 1080; let top = 1920; let right = 0; let bottom = 0;
  for (const tasks of planned.values()) for (const task of tasks) {
    left = Math.min(left, task.box.x);
    top = Math.min(top, task.box.y);
    right = Math.max(right, task.box.x + task.box.width);
    bottom = Math.max(bottom, task.box.y + task.box.height);
  }
  const crop = planned.size ? { x: left, y: top, width: right - left, height: bottom - top }
    : { x: 0, y: 0, width: 1080, height: 1920 };
  const decodedFrames = planned.size ? await sandbox.inspectVideoFrames(`/outputs/${MASTERED_NAME}`, crop, (frameNumber, frame) => {
    for (const task of planned.get(frameNumber) ?? []) {
      const box = { ...task.box, x: task.box.x - crop.x, y: task.box.y - crop.y };
      const measured = inspectOpaqueRgb(frame, crop.width, crop.height, box);
      samples.push({ ...task, ...measured });
      if (measured.maxChannel > 12) violations.push(timecode(task.timeSec));
    }
  }) : 0;
  if (planned.size && (decodedFrames !== Math.round(durationSec * 30)
    || [...planned.keys()].some((frameNumber) => frameNumber >= decodedFrames))) throw new Error('VIDEO_QC_FRAME_COUNT');
  return gate('privacy', violations.length ? 'FAIL' : 'PASS', {
    masksChecked: records.length, framesChecked: proof.framesChecked, mismatchFrames: proof.mismatchFrames,
    rgbFramesDecoded: decodedFrames, samples, ...(samples.length ? {} : { hiddenOrOutOfRangeSources: records.length }),
  }, violations);
}

function safeReason(error: unknown): string {
  return error instanceof Error && /^VIDEO_QC_[A-Z_]+$/.test(error.message) ? error.message : 'VIDEO_QC_EXECUTION_FAILED';
}
function notRun(id: VideoQcGateId, reason: string): VideoQcGate { return gate(id, 'NOT_RUN', { reason }); }
function firstVersion(text: string): string {
  const first = text.split(/\r?\n/, 1)[0]?.trim() ?? '';
  return first.length <= 160 && /^(ffmpeg|ffprobe) version /.test(first) ? first : 'UNKNOWN';
}
function ffmpegInput(fileName: string): string[] {
  return ['ffmpeg', '-hide_banner', '-nostdin', '-i', `/outputs/${fileName}`];
}

/** Execute all media inspection in the pinned renderer sandbox and write a versioned local report. */
export async function runVideoQc(options: VideoQcOptions): Promise<VideoQcReport> {
  if (options.subtitlePolicy !== 'none' && options.subtitlePolicy !== 'required') throw new Error('VIDEO_QC_SUBTITLE_POLICY');
  const plan = validateEditPlanV2(options.editPlan);
  const targetDurationSec = editPlanV2DurationSec(plan);
  const requiredGates = [...options.requiredGates];
  if (requiredGates.length !== VIDEO_QC_GATE_IDS.length || new Set(requiredGates).size !== requiredGates.length
    || requiredGates.some((id) => !VIDEO_QC_GATE_IDS.includes(id))) throw new Error('VIDEO_QC_REQUIRED_GATES');
  checkedMaskEvidence(plan, options, options.hostInputsDir);
  const inputName = safeName(options.inputName);
  const inputsInfo = await ordinaryDir(options.hostInputsDir);
  const outputsInfo = await ordinaryDir(options.hostOutputsDir);
  if (inputsInfo.path === outputsInfo.path) throw new Error('VIDEO_QC_DIR');
  if ((await readdir(outputsInfo.path)).length !== 0) throw new Error('VIDEO_QC_OUTPUT_NOT_EMPTY');
  const inputPath = path.join(inputsInfo.path, inputName);
  await ordinaryFile(inputPath);
  if (path.dirname(await realpath(inputPath)) !== inputsInfo.path) throw new Error('VIDEO_QC_INPUT_ESCAPE');
  const inputSha256 = await sha256(inputPath);
  const timeout = options.timeoutMs ?? 360_000;
  if (!Number.isSafeInteger(timeout) || timeout < 1_000 || timeout > 30 * 60_000) throw new Error('VIDEO_QC_TIMEOUT');
  const dockerBin = options.dockerBin ?? process.env.CREWOS_DOCKER_BIN ?? 'docker';
  if (!/^[A-Za-z0-9_./-]{1,512}$/.test(dockerBin) || dockerBin.split('/').includes('..')) throw new Error('VIDEO_QC_DOCKER_BIN');
  const sandbox = new Sandbox(options.image, inputsInfo.path, outputsInfo.path, dockerBin,
    options.execFileImpl ?? defaultExec, timeout);
  buildMediaSandboxDockerArgs({ image: options.image, inputsDir: inputsInfo.path,
    outputsDir: outputsInfo.path, commandArgs: ['ffmpeg', '-version'] });
  const artifactNames: string[] = [];
  const gates = new Map<VideoQcGateId, VideoQcGate>();
  const mastering: VideoQcReport['mastering'] = { verdict: 'FAIL' };
  const toolVersions = { ffmpeg: 'UNKNOWN', ffprobe: 'UNKNOWN' };
  let outputSha256: string | undefined;
  let inputDurations: { videoDurationSec: number; audioDurationSec: number } | undefined;
  let reviewArtifacts: VideoQcReport['reviewArtifacts'] = 'FAIL';
  const restored: Array<{ dir: string; mode: number }> = [];
  async function widen(dir: string, mode: number, bits: number): Promise<void> {
    if (process.platform === 'win32' || (mode & bits) === bits) return;
    await chmod(dir, mode | bits);
    restored.push({ dir, mode });
  }
  try {
    await widen(inputsInfo.path, inputsInfo.mode, 0o005);
    await widen(outputsInfo.path, outputsInfo.mode, 0o007);
    try { toolVersions.ffmpeg = firstVersion(asText((await sandbox.run(['ffmpeg', '-version'])).stdout)); }
    catch { /* Report UNKNOWN; media gates still run. */ }
    try { toolVersions.ffprobe = firstVersion(asText((await sandbox.run(['ffprobe', '-version'])).stdout)); }
    catch { /* Report UNKNOWN; media gates still run. */ }
    try { inputDurations = probeDurations(asText((await sandbox.run(['ffprobe', '-v', 'error', '-print_format', 'json',
      '-show_streams', `/inputs/${inputName}`])).stdout)); }
    catch { /* Sync gate becomes NOT_RUN; mastering still attempts the file. */ }

    try {
      const pass1 = await sandbox.run(['ffmpeg', '-hide_banner', '-nostdin', '-i', `/inputs/${inputName}`,
        '-map', '0:a:0', '-vn', '-af', 'loudnorm=I=-14:TP=-2:LRA=11:print_format=json', '-f', 'null', '-']);
      mastering.pass1 = parseLoudnormPass1(pass1.stderr);
      const m = mastering.pass1;
      await sandbox.run(['ffmpeg', '-y', '-hide_banner', '-nostdin', '-i', `/inputs/${inputName}`,
        '-map', '0:v:0', '-map', '0:a:0', '-c:v', 'copy', '-af',
        `loudnorm=I=-14:TP=-2:LRA=11:measured_I=${m.inputI}:measured_LRA=${m.inputLra}:measured_TP=${m.inputTp}:measured_thresh=${m.inputThresh}:offset=${m.targetOffset}:linear=true:print_format=json,aresample=48000:async=1:first_pts=0,apad=whole_dur=${targetDurationSec},atrim=end_sample=${Math.round(targetDurationSec * 48000)},asetpts=N/(48000*TB)`,
        '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-movflags', '+faststart',
        `/outputs/${MASTERED_NAME}`], false);
      await ordinaryFile(path.join(outputsInfo.path, MASTERED_NAME));
      outputSha256 = await sha256(path.join(outputsInfo.path, MASTERED_NAME));
      artifactNames.push(MASTERED_NAME);
      mastering.verdict = 'PASS';
    } catch (error) {
      for (const id of VIDEO_QC_GATE_IDS) gates.set(id, notRun(id, safeReason(error)));
    }

    let durationSec = targetDurationSec;
    if (mastering.verdict === 'PASS') {
      try {
        const probe = await sandbox.run(['ffprobe', '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams',
          `/outputs/${MASTERED_NAME}`]);
        if (!inputDurations) throw new Error('VIDEO_QC_INPUT_PROBE');
        const [spec, sync, actualDuration] = specGates(asText(probe.stdout), targetDurationSec,
          await faststart(path.join(outputsInfo.path, MASTERED_NAME)), inputDurations);
        gates.set('spec', spec); gates.set('av_sync', sync); durationSec = actualDuration;
      } catch (error) { gates.set('spec', notRun('spec', safeReason(error))); gates.set('av_sync', notRun('av_sync', safeReason(error))); }

      try {
        const measure = await sandbox.run([...ffmpegInput(MASTERED_NAME), '-map', '0:a:0', '-vn',
          '-af', 'ebur128=peak=true', '-f', 'null', '-']);
        const raw = parseEbur128(measure.stderr);
        gates.set('loudness', gate('loudness', Math.abs(raw.integratedLufs + 14) <= 0.5 && raw.truePeakDbtp <= -2 ? 'PASS' : 'FAIL',
          { ...raw, pass1: mastering.pass1 },
          Math.abs(raw.integratedLufs + 14) <= 0.5 && raw.truePeakDbtp <= -2 ? [] : [timecode(0, durationSec)]));
      } catch (error) { gates.set('loudness', notRun('loudness', safeReason(error))); }

      const detectors: Array<{ id: 'black' | 'freeze' | 'silence'; args: string[] }> = [
        { id: 'black', args: ['-map', '0:v:0', '-an', '-vf', 'blackdetect=d=0.1:pix_th=0.1'] },
        { id: 'freeze', args: ['-map', '0:v:0', '-an', '-vf', 'freezedetect=n=-50dB:d=0.5'] },
        { id: 'silence', args: ['-map', '0:a:0', '-vn', '-af', 'silencedetect=n=-40dB:d=0.5'] },
      ];
      for (const detector of detectors) {
        try {
          const result = await sandbox.run([...ffmpegInput(MASTERED_NAME), ...detector.args, '-f', 'null', '-']);
          const intervals = parseDetectIntervals(result.stderr, detector.id, durationSec);
          gates.set(detector.id, classifyIntervals(detector.id, intervals, plan));
        } catch (error) { gates.set(detector.id, notRun(detector.id, safeReason(error))); }
      }

      try {
        const measurements = [];
        for (const seam of seamTimes(plan)) {
          const startSec = Math.max(0, seam - 0.05);
          const output = await sandbox.run([...ffmpegInput(MASTERED_NAME), '-ss', startSec.toFixed(6),
            '-t', '0.1', '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'pcm_f32le', '-f', 'f32le', '-']);
          measurements.push(measureSeamPcm(output.stdout, seam, startSec));
        }
        const clicks = measurements.filter((item) => item.click);
        gates.set('seam', gate('seam', clicks.length ? 'FAIL' : 'PASS', { measurements },
          clicks.map((item) => timecode(item.stepTimeSec))));
      } catch (error) { gates.set('seam', notRun('seam', safeReason(error))); }

      try { gates.set('privacy', await privacyGate(plan, options, sandbox, inputsInfo.path, outputsInfo.path, targetDurationSec)); }
      catch (error) { gates.set('privacy', notRun('privacy', safeReason(error))); }
      try { gates.set('overlay', overlayGate(plan, options.subtitleBoxes, options.subtitlePolicy)); }
      catch (error) { gates.set('overlay', notRun('overlay', safeReason(error))); }
      if (!options.transcriber || !options.expectedNarration?.text.trim()) {
        gates.set('transcript', notRun('transcript', !options.transcriber ? 'VIDEO_QC_TRANSCRIBER_MISSING' : 'VIDEO_QC_EXPECTED_TEXT'));
      } else {
        const asrPath = path.join(outputsInfo.path, ASR_NAME);
        try {
          await sandbox.run([...ffmpegInput(MASTERED_NAME), '-map', '0:a:0', '-vn', '-c:a', 'pcm_s16le',
            '-ar', '16000', '-ac', '1', `/outputs/${ASR_NAME}`], false);
          await ordinaryFile(asrPath);
          const transcript = await options.transcriber.transcribe({ filePath: asrPath, mimeType: 'audio/wav' });
          const diff = transcriptDiff(options.expectedNarration, transcript, durationSec);
          gates.set('transcript', gate('transcript', diff.missing.length || diff.extra.length ? 'FAIL' : 'PASS',
            { expectedTokenCount: words(options.expectedNarration.text).length, actualTokenCount: words(transcript.plainText).length,
              missing: diff.missing, extra: diff.extra }, diff.timecodes));
        } catch (error) { gates.set('transcript', notRun('transcript', safeReason(error))); }
        finally {
          try { await unlink(asrPath); }
          catch (error) {
            if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') { /* No WAV was produced. */ }
            else gates.set('transcript', notRun('transcript', 'VIDEO_QC_ASR_CLEANUP'));
          }
        }
      }

      try {
        const count = Math.max(1, Math.ceil(durationSec / 2));
        const rows = Math.ceil(count / 5);
        await sandbox.run([...ffmpegInput(MASTERED_NAME), '-an', '-vf',
          `fps=1/2,scale=180:320,tile=5x${rows}:nb_frames=${count}:padding=4:margin=4:color=black`,
        '-frames:v', '1', '-q:v', '3', `/outputs/${SHEET_NAME}`], false);
        await ordinaryFile(path.join(outputsInfo.path, SHEET_NAME));
        artifactNames.push(SHEET_NAME);
        for (const [index, sec] of allSeamTimes(plan).entries()) {
          const name = `seam-${String(index).padStart(4, '0')}.jpg`;
          await sandbox.run([...ffmpegInput(MASTERED_NAME), '-ss', sec.toFixed(6), '-an',
            '-frames:v', '1', '-q:v', '2', `/outputs/${name}`], false);
          await ordinaryFile(path.join(outputsInfo.path, name));
          artifactNames.push(name);
        }
        reviewArtifacts = 'PASS';
      } catch { reviewArtifacts = 'FAIL'; }
    }
  } finally {
    for (const entry of restored.reverse()) await chmod(entry.dir, entry.mode).catch(() => {});
  }
  const artifacts: VideoQcReport['artifacts'] = [];
  for (const name of artifactNames) artifacts.push({ name, sha256: await sha256(path.join(outputsInfo.path, name)) });
  const report = finalizeVideoQcReport({ schemaVersion: VIDEO_QC_SCHEMA_VERSION, requiredGates,
    gates: VIDEO_QC_GATE_IDS.map((id) => gates.get(id) ?? notRun(id, 'VIDEO_QC_NOT_EXECUTED')),
    mastering, reviewArtifacts, toolVersions, imageDigest: options.image.split('@')[1]!, inputSha256,
    ...(outputSha256 ? { outputSha256 } : {}), artifacts });
  await writeFile(path.join(outputsInfo.path, REPORT_NAME), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o644 });
  return report;
}
