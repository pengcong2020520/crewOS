import { createHash } from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { chmod, copyFile, lstat, mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildMediaSandboxDockerArgs } from './render-edl.js';

export interface SourceShot {
  sourceSha256: string;
  startSec: number;
  endSec: number;
}

export interface FrameQuality {
  /** FFmpeg blurdetect edge-width score; larger values indicate more blur. Null means no measurable edges. */
  blurScore: number | null;
  /** FFmpeg signalstats YAVG on 8-bit luma, measured before preview downscaling. */
  exposureYAvg: number;
  exposure: 'dark' | 'balanced' | 'bright';
}

export interface LocalAnalyzedFrame {
  sourceSha256: string;
  /** SHA of the actual file decoded for this frame (the C1 derivative when masking is required). */
  frameSourceSha256: string;
  timeSec: number;
  bytes: Buffer;
  mimeType: 'image/png';
  quality: FrameQuality;
}

export interface LocalKeyframeResult {
  shots: SourceShot[];
  frames: LocalAnalyzedFrame[];
}

export interface KeyframeAnalyzer {
  readonly version: string;
  analyze(input: { filePath: string; sourceSha256: string; durationSec: number; signal?: AbortSignal }): Promise<LocalKeyframeResult>;
}

export type KeyframeExecFile = (file: string, args: readonly string[], options: { timeout: number; signal?: AbortSignal }) => Promise<{ stdout: string; stderr: string }>;

export interface SandboxedKeyframeOptions {
  image: string;
  dockerBin?: string;
  sceneThreshold?: number;
  intervalSec?: number;
  maxFrames?: number;
  timeoutMs?: number;
  tempRoot?: string;
  execFileImpl?: KeyframeExecFile;
}

const SHA = /^[a-f0-9]{64}$/;
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function fail(code: string): never { throw new Error(code); }
function round3(value: number): number { return Math.round(value * 1000) / 1000; }

function safeBinary(value: string): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 512
    && !/[\0\r\n'"`$;|&<>(){}]/.test(value)
    && !['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'cmd', 'cmd.exe', 'powershell', 'pwsh'].includes(path.basename(value).toLowerCase());
}

async function defaultExec(file: string, args: readonly string[], options: { timeout: number; signal?: AbortSignal }): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFileCallback(file, args, {
      encoding: 'utf8', windowsHide: true, timeout: options.timeout, signal: options.signal,
      maxBuffer: 16 * 1024 * 1024,
    }, (error, stdout, stderr) => error
      ? reject(new Error('KEYFRAME_SANDBOX_FAILED'))
      : resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }));
  });
}

async function hashFile(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** Parse only scdet's cut-time metadata; the initial shot starts at source 0. */
export function parseSceneTimes(stderr: string, durationSec: number): number[] {
  if (!Number.isFinite(durationSec) || durationSec <= 0) fail('KEYFRAME_DURATION_INVALID');
  const cuts: number[] = [];
  for (const match of stderr.matchAll(/lavfi\.scd\.time=([0-9]+(?:\.[0-9]+)?)/g)) {
    const time = round3(Number(match[1]));
    if (!Number.isFinite(time) || time <= 0 || time >= durationSec) continue;
    if (cuts.length > 0 && time <= cuts[cuts.length - 1]!) fail('KEYFRAME_SCENE_ORDER');
    cuts.push(time);
  }
  return cuts;
}

export function sourceShots(sourceSha256: string, cuts: readonly number[], durationSec: number): SourceShot[] {
  if (!SHA.test(sourceSha256)) fail('KEYFRAME_SHA_INVALID');
  if (!Number.isFinite(durationSec) || durationSec <= 0) fail('KEYFRAME_DURATION_INVALID');
  const bounds = [0, ...cuts, round3(durationSec)];
  return bounds.slice(0, -1).map((startSec, index) => {
    const endSec = bounds[index + 1]!;
    if (!Number.isFinite(startSec) || endSec <= startSec || endSec > durationSec + 0.001) fail('KEYFRAME_SCENE_ORDER');
    return { sourceSha256, startSec, endSec };
  });
}

export function selectKeyframeTimes(shots: readonly SourceShot[], durationSec: number, intervalSec: number, maxFrames: number): number[] {
  if (!Number.isFinite(intervalSec) || intervalSec <= 0 || intervalSec > 60 || !Number.isSafeInteger(maxFrames) || maxFrames < 1 || maxFrames > 256) {
    fail('KEYFRAME_POLICY_INVALID');
  }
  const times = new Set<number>(shots.map((shot) => round3(shot.startSec)));
  for (let time = intervalSec; time < durationSec; time += intervalSec) times.add(round3(time));
  const selected = [...times].sort((a, b) => a - b);
  if (selected.length > maxFrames) fail('KEYFRAME_LIMIT');
  return selected;
}

export function parseFrameQuality(stderr: string): FrameQuality {
  const luma = Number(/lavfi\.signalstats\.YAVG=([^\s]+)/.exec(stderr)?.[1]);
  if (!Number.isFinite(luma) || luma < 0 || luma > 255) fail('KEYFRAME_QUALITY_INVALID');
  const rawBlur = /lavfi\.blur=([^\s]+)/.exec(stderr)?.[1];
  if (rawBlur === undefined) fail('KEYFRAME_QUALITY_INVALID');
  const blur = Number(rawBlur);
  const blurScore = Number.isFinite(blur) && blur >= 0 ? round3(blur) : null;
  return {
    blurScore,
    exposureYAvg: round3(luma),
    exposure: luma < 48 ? 'dark' : luma > 208 ? 'bright' : 'balanced',
  };
}

/** Scene detection and frame extraction in the same pinned, rootless, network-none image as C1. */
export class SandboxedKeyframeAnalyzer implements KeyframeAnalyzer {
  readonly version: string;
  private readonly options: Required<Pick<SandboxedKeyframeOptions, 'image' | 'dockerBin' | 'sceneThreshold' | 'intervalSec' | 'maxFrames' | 'timeoutMs' | 'tempRoot'>>;
  private readonly execFileImpl: KeyframeExecFile;

  constructor(options: SandboxedKeyframeOptions) {
    const resolved = {
      image: options.image, dockerBin: options.dockerBin ?? 'docker', sceneThreshold: options.sceneThreshold ?? 10,
      intervalSec: options.intervalSec ?? 5, maxFrames: options.maxFrames ?? 256,
      timeoutMs: options.timeoutMs ?? 600_000, tempRoot: options.tempRoot ?? tmpdir(),
    };
    if (!safeBinary(resolved.dockerBin) || !Number.isFinite(resolved.sceneThreshold)
      || resolved.sceneThreshold <= 0 || resolved.sceneThreshold > 100
      || !Number.isFinite(resolved.intervalSec) || resolved.intervalSec <= 0 || resolved.intervalSec > 60
      || !Number.isSafeInteger(resolved.maxFrames) || resolved.maxFrames < 1 || resolved.maxFrames > 256
      || !Number.isSafeInteger(resolved.timeoutMs) || resolved.timeoutMs <= 0 || resolved.timeoutMs > 1_800_000
      || !path.isAbsolute(resolved.tempRoot)) fail('KEYFRAME_CONFIG_INVALID');
    // The shared builder also verifies the pinned image reference.
    buildMediaSandboxDockerArgs({ image: resolved.image, inputsDir: resolved.tempRoot,
      outputsDir: path.join(resolved.tempRoot, 'keyframes-output-validation'), commandArgs: ['ffmpeg', '-version'] });
    this.options = resolved;
    this.execFileImpl = options.execFileImpl ?? defaultExec;
    this.version = `scdet-blurdetect-signalstats/v1:${resolved.image}:${resolved.sceneThreshold}:${resolved.intervalSec}:${resolved.maxFrames}`;
  }

  async analyze(input: { filePath: string; sourceSha256: string; durationSec: number; signal?: AbortSignal }): Promise<LocalKeyframeResult> {
    if (!SHA.test(input.sourceSha256) || !Number.isFinite(input.durationSec) || input.durationSec <= 0) fail('KEYFRAME_INPUT_INVALID');
    const stat = await lstat(input.filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) fail('KEYFRAME_INPUT_INVALID');
    const sourceHash = await hashFile(input.filePath);
    const runDir = await mkdtemp(path.join(this.options.tempRoot, 'crewos-keyframes-'));
    try {
      await chmod(runDir, 0o755);
      const inputsDir = path.join(runDir, 'inputs');
      const outputsDir = path.join(runDir, 'outputs');
      await mkdir(inputsDir, { mode: 0o755 });
      await mkdir(outputsDir, { mode: 0o777 });
      await chmod(outputsDir, 0o777);
      const staged = path.join(inputsDir, 'source.media');
      await copyFile(input.filePath, staged);
      await chmod(staged, 0o644);
      if (await hashFile(staged) !== sourceHash) fail('KEYFRAME_STAGE_MISMATCH');
      const execute = async (commandArgs: string[]): Promise<{ stdout: string; stderr: string }> => {
        const argv = buildMediaSandboxDockerArgs({ image: this.options.image, inputsDir, outputsDir, commandArgs });
        try {
          return await this.execFileImpl(this.options.dockerBin, argv, {
            timeout: this.options.timeoutMs, ...(input.signal ? { signal: input.signal } : {}),
          });
        } catch { fail('KEYFRAME_SANDBOX_FAILED'); }
      };
      const scene = await execute([
        'ffmpeg', '-hide_banner', '-loglevel', 'info', '-nostdin', '-noautorotate', '-i', '/inputs/source.media',
        '-an', '-sn', '-dn', '-vf', `scale=320:-2,scdet=threshold=${this.options.sceneThreshold},metadata=mode=print:key=lavfi.scd.time`,
        '-f', 'null', '-',
      ]);
      const cuts = parseSceneTimes(scene.stderr, input.durationSec);
      const shots = sourceShots(input.sourceSha256, cuts, input.durationSec);
      const times = selectKeyframeTimes(shots, input.durationSec, this.options.intervalSec, this.options.maxFrames);
      const frames: LocalAnalyzedFrame[] = [];
      for (const [index, timeSec] of times.entries()) {
        const name = `frame-${String(index).padStart(3, '0')}.png`;
        const result = await execute([
          'ffmpeg', '-hide_banner', '-loglevel', 'info', '-nostdin', '-y', '-noautorotate', '-i', '/inputs/source.media',
          '-ss', String(timeSec), '-an', '-sn', '-dn', '-frames:v', '1',
          '-vf', 'blurdetect,signalstats,metadata=mode=print,scale=960:-2', `/outputs/${name}`,
        ]);
        const bytes = await readFile(path.join(outputsDir, name));
        if (bytes.length === 0 || bytes.length > 10 * 1024 * 1024 || !bytes.subarray(0, 8).equals(PNG)) fail('KEYFRAME_IMAGE_INVALID');
        frames.push({ sourceSha256: input.sourceSha256, frameSourceSha256: sourceHash,
          timeSec, bytes, mimeType: 'image/png', quality: parseFrameQuality(result.stderr) });
      }
      return { shots, frames };
    } finally {
      await rm(runDir, { recursive: true, force: true });
    }
  }
}
