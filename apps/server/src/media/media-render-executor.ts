import { execFile as execFileCallback } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, lstat, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { generateSrt, validateEditPlan, validateEditPlanV2, type AspectRatio, type EditPlan, type EditPlanV2 } from './edl-schema.js';
import { ffprobeArgv, summarizeFfprobe } from './media-preprocessor.js';
import { MEDIA_OUTPUT, buildMediaSandboxDockerArgs, compileFfmpegArgs, validateMediaProbe, type EdlV2MaskEvidence } from './render-edl.js';

export interface RenderExecOptions {
  timeout: number;
  windowsHide: true;
  maxBuffer: number;
}

export type RenderExecFile = (
  file: string,
  args: readonly string[],
  options: RenderExecOptions,
) => Promise<{ stdout: string; stderr: string }>;

export interface ExecuteEditPlanRenderOptions {
  editPlan: unknown;
  hostInputsDir: string;
  hostOutputsDir: string;
  /** Production default is the pinned media-ffmpeg container. */
  mode?: 'docker' | 'local';
  image?: string;
  dockerBin?: string;
  ffmpegBin?: string;
  ffprobeBin?: string;
  execFileImpl?: RenderExecFile;
  timeoutMs?: number;
}

export interface EditPlanRenderResult {
  outputPath: string;
  sizeBytes: number;
  durationSec: number;
  width: number;
  height: number;
  mode: 'docker' | 'local';
  argv: string[];
  elapsedMs: number;
}

const SHELLS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ash', 'ksh',
  'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe',
]);

const CANONICAL_RESOLUTION: Record<AspectRatio, { width: number; height: number }> = {
  '16:9': { width: 1920, height: 1080 },
  '9:16': { width: 1080, height: 1920 },
  '1:1': { width: 1080, height: 1080 },
};

function fail(code: string): never {
  throw new Error(code);
}

function assertBinary(file: string): void {
  if (typeof file !== 'string' || file.length === 0 || file.length > 512) fail('MEDIA_RENDER_BINARY');
  if (/[\0\r\n'"`$;|&<>(){}]/.test(file) || file.split(path.sep).includes('..')) fail('MEDIA_RENDER_BINARY');
  if (SHELLS.has(path.basename(file).toLowerCase())) fail('MEDIA_RENDER_BINARY');
}

async function assertRealDirectory(dir: string, code: string): Promise<{ path: string; mode: number }> {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) fail(code);
  if (/[\0\r\n,]/.test(dir) || dir.split(path.sep).includes('..')) fail('MEDIA_RENDER_PATH_ESCAPE');
  const resolved = path.resolve(dir);
  if (resolved === path.parse(resolved).root) fail(code);
  let info;
  try {
    info = await lstat(resolved);
  } catch {
    fail(code);
  }
  if (info.isSymbolicLink()) fail('MEDIA_RENDER_SYMLINK');
  if (!info.isDirectory()) fail(code);
  return { path: resolved, mode: info.mode & 0o7777 };
}

function containedOutput(outputsDir: string, name: string): string {
  const full = path.resolve(outputsDir, name);
  const relative = path.relative(outputsDir, full);
  if (relative.startsWith('..') || path.isAbsolute(relative)) fail('MEDIA_RENDER_PATH_ESCAPE');
  return full;
}

function defaultExec(
  file: string,
  args: readonly string[],
  options: RenderExecOptions,
): Promise<{ stdout: string; stderr: string }> {
  assertBinary(file);
  if (args.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) fail('MEDIA_RENDER_ARGV');
  return new Promise((resolve, reject) => {
    execFileCallback(file, args, {
      encoding: 'utf8',
      timeout: options.timeout,
      windowsHide: true,
      maxBuffer: options.maxBuffer,
    }, (error, stdout, stderr) => {
      if (error) {
        const capability = /MEDIA_TEXT_CAPABILITY_[A-Za-z_]+/.exec(String(stderr ?? ''))?.[0];
        reject(new Error(capability ?? 'EXEC_FAILED'));
        return;
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

export interface ExecuteEditPlanV2RenderOptions {
  editPlan: unknown;
  hostInputsDir: string;
  hostOutputsDir: string;
  image: string;
  v2MaskEvidence?: EdlV2MaskEvidence;
  dockerBin?: string;
  execFileImpl?: RenderExecFile;
  timeoutMs?: number;
}

export interface EditPlanV2RenderResult {
  videoPath: string;
  videoRelativePath: typeof MEDIA_OUTPUT.video;
  videoSha256: string;
  videoSizeBytes: number;
  coverPath: string;
  coverRelativePath: typeof MEDIA_OUTPUT.cover;
  coverSha256: string;
  coverSizeBytes: number;
  durationSec: number;
  width: 1080;
  height: 1920;
  image: string;
}

/** Execute the v2 library render, capability check, cover, and probes in one pinned sandbox. */
export async function executeEditPlanV2Render(options: ExecuteEditPlanV2RenderOptions): Promise<EditPlanV2RenderResult> {
  const plan: EditPlanV2 = validateEditPlanV2(options.editPlan);
  if (plan.coverFrameSec === undefined) fail('MEDIA_V2_COVER_TIME_REQUIRED');
  const input = await assertRealDirectory(options.hostInputsDir, 'MEDIA_RENDER_INPUT_DIR');
  const output = await assertRealDirectory(options.hostOutputsDir, 'MEDIA_RENDER_OUTPUT_DIR');
  if (input.path === output.path) fail('MEDIA_RENDER_PATH_ESCAPE');
  buildMediaSandboxDockerArgs({ image: options.image, inputsDir: input.path,
    outputsDir: output.path, commandArgs: ['capabilities', '--check'], outputsReadOnly: true });
  const dockerBin = options.dockerBin ?? process.env.CREWOS_DOCKER_BIN ?? 'docker';
  assertBinary(dockerBin);
  const timeout = options.timeoutMs ?? 360_000;
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 30 * 60_000) fail('MEDIA_RENDER_TIMEOUT');
  const exec = options.execFileImpl ?? defaultExec;
  const execOptions: RenderExecOptions = { timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 };
  const videoPath = containedOutput(output.path, MEDIA_OUTPUT.video);
  const coverPath = containedOutput(output.path, MEDIA_OUTPUT.cover);
  const modes: Array<{ dir: string; mode: number }> = [];
  let stageHost: string | undefined;
  let outputTouched = false;
  const grant = async (dir: string, mode: number, bits: number): Promise<void> => {
    if (process.platform === 'win32' || (mode & bits) === bits) return;
    await chmod(dir, mode | bits);
    modes.push({ dir, mode });
  };
  const run = async (commandArgs: string[], outputsReadOnly = false): Promise<{ stdout: string; stderr: string }> => {
    const argv = buildMediaSandboxDockerArgs({
      image: options.image, inputsDir: input.path, outputsDir: output.path,
      outputsReadOnly, commandArgs,
    });
    return exec(dockerBin, argv, execOptions);
  };
  const digest = async (file: string): Promise<{ sha256: string; size: number }> => {
    const stat = await lstat(file).catch(() => fail('MEDIA_RENDER_OUTPUT_MISSING'));
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) fail('MEDIA_RENDER_OUTPUT_MISSING');
    const actual = await realpath(file);
    const root = await realpath(output.path);
    if (path.dirname(actual) !== root) fail('MEDIA_RENDER_PATH_ESCAPE');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return { sha256: hash.digest('hex'), size: stat.size };
  };
  try {
    await grant(input.path, input.mode, 0o005);
    await grant(output.path, output.mode, 0o007);
    try {
      const capability = await run(['capabilities', '--check'], true);
      if (!capability.stdout.includes('MEDIA_TEXT_CAPABILITY_OK')) fail('MEDIA_TEXT_CAPABILITY_MISSING');
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('MEDIA_TEXT_CAPABILITY_')) throw error;
      fail('MEDIA_TEXT_CAPABILITY_MISSING');
    }
    stageHost = await mkdtemp(path.join(output.path, '.edl-v2-'));
    await chmod(stageHost, 0o777);
    const stage = `/outputs/${path.basename(stageHost)}`;
    const compiled = compileFfmpegArgs(plan, {
      inputsDir: '/inputs', outputsDir: '/outputs', stageDir: stage,
      ...(options.v2MaskEvidence ? { v2MaskEvidence: options.v2MaskEvidence } : {}),
    });
    if (!compiled.stageArgs || !compiled.manifestFiles || !compiled.coverArgs) fail('MEDIA_V2_COMPILE');
    await rm(videoPath, { force: true });
    await rm(coverPath, { force: true });
    outputTouched = true;
    for (const manifest of compiled.manifestFiles) {
      if (path.dirname(manifest.path) !== stage) fail('MEDIA_RENDER_PATH_ESCAPE');
      await writeFile(path.join(stageHost, path.basename(manifest.path)), manifest.contents, { mode: 0o644 });
    }
    for (const args of [...compiled.stageArgs, compiled.renderArgs, compiled.coverArgs]) {
      try { await run(['ffmpeg', ...args]); }
      catch { fail('MEDIA_RENDER_FAILED'); }
    }
    const video = await digest(videoPath);
    const cover = await digest(coverPath);
    let videoJson: unknown;
    let coverJson: unknown;
    try {
      videoJson = JSON.parse((await run(['ffprobe', ...ffprobeArgv('/outputs/final-video.mp4')], true)).stdout);
      coverJson = JSON.parse((await run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height', '-of', 'json', '/outputs/cover.jpg'], true)).stdout);
    } catch { fail('MEDIA_RENDER_PROBE'); }
    const videoReport = validateMediaProbe(videoJson);
    if (!videoReport.ok || !videoReport.summary || videoReport.summary.width !== 1080
      || videoReport.summary.height !== 1920 || videoReport.summary.videoCodec !== 'h264'
      || videoReport.summary.audioCodec !== 'aac') fail('MEDIA_RENDER_PROBE');
    const coverStream = (coverJson as { streams?: Array<{ codec_name?: string; width?: number; height?: number }> })?.streams?.[0];
    if (coverStream?.codec_name !== 'mjpeg' || coverStream.width !== 1080 || coverStream.height !== 1920) {
      fail('MEDIA_RENDER_COVER_INVALID');
    }
    return {
      videoPath, videoRelativePath: MEDIA_OUTPUT.video, videoSha256: video.sha256, videoSizeBytes: video.size,
      coverPath, coverRelativePath: MEDIA_OUTPUT.cover, coverSha256: cover.sha256, coverSizeBytes: cover.size,
      durationSec: videoReport.summary.durationSec, width: 1080, height: 1920, image: options.image,
    };
  } catch (error) {
    if (outputTouched) {
      await rm(videoPath, { force: true }).catch(() => {});
      await rm(coverPath, { force: true }).catch(() => {});
    }
    throw error;
  } finally {
    if (stageHost) await rm(stageHost, { recursive: true, force: true }).catch(() => {});
    for (const entry of modes.reverse()) await chmod(entry.dir, entry.mode).catch(() => {});
  }
}

function propagate(error: unknown, fallback: string): never {
  if (error instanceof Error && /^MEDIA_/.test(error.message)) throw error;
  fail(fallback);
}

/**
 * Run a validated edit plan through ffmpeg and accept the file only after ffprobe.
 * `docker` runs both ffmpeg and read-only ffprobe via `execFile(dockerBin, argv)` with
 * the media sandbox flags (no host ffmpeg/ffprobe needed). `local` runs `execFile(ffmpegBin, ...)`
 * and `execFile(ffprobeBin, ...)`. Neither path invokes a shell.
 */
export async function executeEditPlanRender(options: ExecuteEditPlanRenderOptions): Promise<EditPlanRenderResult> {
  const started = Date.now();
  const plan: EditPlan = validateEditPlan(options.editPlan);
  const mode = options.mode ?? 'docker';
  if (mode !== 'docker' && mode !== 'local') fail('MEDIA_RENDER_MODE');
  const inputsInfo = await assertRealDirectory(options.hostInputsDir, 'MEDIA_RENDER_INPUT_DIR');
  const outputsInfo = await assertRealDirectory(options.hostOutputsDir, 'MEDIA_RENDER_OUTPUT_DIR');
  const inputsDir = inputsInfo.path;
  const outputsDir = outputsInfo.path;
  if (inputsDir === outputsDir) fail('MEDIA_RENDER_PATH_ESCAPE');
  const timeout = options.timeoutMs ?? 120_000;
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 30 * 60_000) fail('MEDIA_RENDER_TIMEOUT');
  const ffprobeBin = options.ffprobeBin ?? 'ffprobe';
  assertBinary(ffprobeBin);
  const exec = options.execFileImpl ?? defaultExec;
  const execOptions: RenderExecOptions = { timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 };
  const outputPath = containedOutput(outputsDir, MEDIA_OUTPUT.video);

  let file: string;
  let argv: string[];
  let probeFile: string;
  let probeArgs: string[];
  if (mode === 'docker') {
    if (typeof options.image !== 'string') fail('MEDIA_IMAGE_NOT_PINNED');
    const dockerBin = options.dockerBin ?? process.env.CREWOS_DOCKER_BIN ?? 'docker';
    assertBinary(dockerBin);
    const compiled = compileFfmpegArgs(plan, { inputsDir: '/inputs', outputsDir: '/outputs' });
    argv = buildMediaSandboxDockerArgs({
      image: options.image,
      inputsDir,
      outputsDir,
      commandArgs: ['ffmpeg', ...compiled.renderArgs],
    });
    file = dockerBin;
    probeFile = dockerBin;
    probeArgs = buildMediaSandboxDockerArgs({
      image: options.image,
      inputsDir,
      outputsDir,
      outputsReadOnly: true,
      commandArgs: ['ffprobe', ...ffprobeArgv(path.posix.join('/outputs', MEDIA_OUTPUT.video))],
    });
  } else {
    file = options.ffmpegBin ?? 'ffmpeg';
    assertBinary(file);
    argv = compileFfmpegArgs(plan, { inputsDir, outputsDir }).renderArgs;
    probeFile = ffprobeBin;
    probeArgs = ffprobeArgv(outputPath);
  }
  assertBinary(file);
  assertBinary(probeFile);

  const restoreModes: Array<{ dir: string; mode: number }> = [];
  const grantOtherBits = async (dir: string, currentMode: number, requiredBits: number, bestEffort: boolean): Promise<boolean> => {
    if (process.platform === 'win32') return false;
    if ((currentMode & requiredBits) === requiredBits) return false;
    try {
      await chmod(dir, currentMode | requiredBits);
      restoreModes.push({ dir, mode: currentMode });
      return true;
    } catch {
      if (!bestEffort) fail('MEDIA_RENDER_OUTPUT_DIR');
      return false;
    }
  };

  try {
    let widenedOutputs = false;
    if (mode === 'docker') {
      // Rootless Docker maps container UID 65534 (nobody) to a subordinate host UID that
      // checks "other" permission bits on bind-mounted host directories. Temporarily grant
      // the minimal bits needed and always restore the original mode in finally.
      await grantOtherBits(inputsDir, inputsInfo.mode, 0o005, true);
      widenedOutputs = await grantOtherBits(outputsDir, outputsInfo.mode, 0o007, false);
    }

    if (plan.subtitles && plan.subtitles.length > 0) {
      const captionsPath = containedOutput(outputsDir, MEDIA_OUTPUT.captions);
      await writeFile(captionsPath, generateSrt(plan.subtitles), { encoding: 'utf8', mode: 0o644 });
      if (mode === 'docker' && process.platform !== 'win32') {
        await chmod(captionsPath, 0o644);
      }
    }

    try {
      await exec(file, argv, execOptions);
    } catch (error) {
      propagate(error, 'MEDIA_RENDER_FAILED');
    }

    if (widenedOutputs && process.platform !== 'win32') {
      await chmod(outputsDir, outputsInfo.mode | 0o005).catch(() => {});
    }

    let outputStat;
    try {
      outputStat = await lstat(outputPath);
    } catch {
      fail('MEDIA_RENDER_OUTPUT_MISSING');
    }
    if (outputStat.isSymbolicLink()) fail('MEDIA_RENDER_SYMLINK');
    if (!outputStat.isFile()) fail('MEDIA_RENDER_OUTPUT_MISSING');
    if (outputStat.size <= 0) fail('MEDIA_RENDER_OUTPUT_EMPTY');
    let outputReal: string;
    let outputsReal: string;
    try {
      [outputReal, outputsReal] = await Promise.all([realpath(outputPath), realpath(outputsDir)]);
    } catch {
      fail('MEDIA_RENDER_OUTPUT_MISSING');
    }
    const escaped = path.relative(outputsReal, outputReal);
    if (escaped.startsWith('..') || path.isAbsolute(escaped)) fail('MEDIA_RENDER_PATH_ESCAPE');

    let probed: { stdout: string; stderr: string };
    try {
      probed = await exec(probeFile, probeArgs, execOptions);
    } catch (error) {
      propagate(error, 'MEDIA_RENDER_PROBE');
    }
    let snapshot;
    try {
      snapshot = summarizeFfprobe(probed.stdout);
    } catch {
      fail('MEDIA_RENDER_PROBE');
    }
    if (snapshot.kind !== 'video') fail('MEDIA_RENDER_KIND');
    if (!(snapshot.durationSec !== undefined && snapshot.durationSec > 0)) fail('MEDIA_RENDER_DURATION');
    const report = validateMediaProbe(probed.stdout);
    if (!report.ok || !report.summary) fail('MEDIA_RENDER_PROBE');
    if (!(report.summary.durationSec > 0)) fail('MEDIA_RENDER_DURATION');
    const expected = CANONICAL_RESOLUTION[plan.aspectRatio];
    if (report.summary.width !== expected.width || report.summary.height !== expected.height) fail('MEDIA_RENDER_RESOLUTION');

    return {
      outputPath,
      sizeBytes: outputStat.size,
      durationSec: report.summary.durationSec,
      width: report.summary.width,
      height: report.summary.height,
      mode,
      argv: [...argv],
      elapsedMs: Math.max(0, Date.now() - started),
    };
  } finally {
    for (const entry of restoreModes.reverse()) {
      await chmod(entry.dir, entry.mode).catch(() => {});
    }
  }
}
