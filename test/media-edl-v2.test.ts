import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { validateEditPlanV2, editPlanV2DurationSec } from '../apps/server/src/media/edl-schema.js';
import { buildMediaSandboxDockerArgs, compileFfmpegArgs } from '../apps/server/src/media/render-edl.js';

const SHA = 'a'.repeat(64);
const PRIVACY = { requiresMask: false };

function rejects(run: () => unknown, code: string): void {
  assert.throws(run, (error: unknown) => error instanceof Error && error.message === code);
}

function v2(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 2,
    sources: [
      { id: 'voice', path: './voice.mp3', kind: 'audio', durationSec: 11, privacy: PRIVACY },
      { id: 'wide', path: 'wide.mp4', kind: 'video', durationSec: 6, width: 320, height: 180, privacy: PRIVACY },
      { id: 'detail', path: 'detail.mp4', kind: 'video', durationSec: 6, width: 320, height: 180, privacy: PRIVACY },
    ],
    audioTrack: { segments: [{ sourceId: 'voice', sourceInSec: 0, sourceOutSec: 10, outputInSec: 0, outputOutSec: 10 }] },
    videoTracks: [{ segments: [
      { sourceId: 'wide', sourceInSec: 0, sourceOutSec: 5, outputInSec: 0, outputOutSec: 5 },
      { sourceId: 'detail', sourceInSec: 0, sourceOutSec: 5, outputInSec: 5, outputOutSec: 10,
        fit: 'crop', crop: { x: 110, y: 10, w: 90, h: 160 } },
    ] }],
    ...overrides,
  };
}

test('EDL v2 accepts separate narration and silent video with fixed output defaults', () => {
  const raw = v2();
  const plan = validateEditPlanV2(raw);
  assert.deepEqual(plan.resolution, { width: 1080, height: 1920 });
  assert.equal(plan.fps, 30);
  assert.equal(plan.sources[0]?.path, 'voice.mp3');
  assert.equal(plan.videoTracks[0]?.segments[0]?.fit, 'blur-pad');
  assert.equal(editPlanV2DurationSec(plan), 10);
  const compiled = compileFfmpegArgs(plan, { inputsDir: '/inputs', outputsDir: '/outputs' });
  const filter = compiled.renderArgs[compiled.renderArgs.indexOf('-filter_complex') + 1] ?? '';
  assert.match(filter, /boxblur=12:2/);
  assert.match(filter, /crop=90:160:110:10/);
  assert.match(filter, /concat=n=2:v=1:a=0/);
  assert.match(filter, /concat=n=1:v=0:a=1/);
  assert.doesNotMatch(filter, /\[0:a\]|\[1:a\]/);
  assert.equal(compiled.renderArgs[compiled.renderArgs.indexOf('-c:v') + 1], 'libx264');
  assert.equal(compiled.renderArgs[compiled.renderArgs.indexOf('-c:a') + 1], 'aac');
  assert.equal(compiled.renderArgs[compiled.renderArgs.indexOf('-pix_fmt') + 1], 'yuv420p');
  assert.equal(compiled.renderArgs[compiled.renderArgs.indexOf('-movflags') + 1], '+faststart');
  assert.equal(compiled.renderArgs.at(-1), '/outputs/final-video.mp4');
  assert.deepEqual((raw.sources as Array<{ path: string }>)[0]?.path, './voice.mp3');
});

test('EDL v2 rejects source and output bounds, missing coverage, and unsafe aliases', () => {
  rejects(() => validateEditPlanV2(v2({ sources: [] })), 'EDL_V2_INVALID_SOURCES');
  rejects(() => validateEditPlanV2(v2({ fps: 60 })), 'EDL_INVALID_FPS');
  rejects(() => validateEditPlanV2(v2({ extra: true })), 'EDL_INVALID_FIELD');
  rejects(() => validateEditPlanV2(v2({ sources: [
    { id: 'voice', path: '../voice.mp3', kind: 'audio', durationSec: 11, privacy: PRIVACY },
  ] })), 'EDL_INVALID_PATH');
  for (const unsafe of ['/tmp/voice.mp3', 'voice.mp3;id', '音声.mp3', 'voice/../../secret']) {
    rejects(() => validateEditPlanV2(v2({ sources: [
      { id: 'voice', path: unsafe, kind: 'audio', durationSec: 11, privacy: PRIVACY },
    ] })), 'EDL_INVALID_PATH');
  }
  rejects(() => validateEditPlanV2(v2({ audioTrack: { segments: [
    { sourceId: 'voice', sourceInSec: 2, sourceOutSec: 12, outputInSec: 0, outputOutSec: 10 },
  ] } })), 'EDL_V2_INVALID_AUDIO');
  rejects(() => validateEditPlanV2(v2({ audioTrack: { segments: [
    { sourceId: 'voice', sourceInSec: 0, sourceOutSec: 5, outputInSec: 0, outputOutSec: 5 },
    { sourceId: 'voice', sourceInSec: 5, sourceOutSec: 10, outputInSec: 6, outputOutSec: 11 },
  ] } })), 'EDL_V2_AUDIO_GAP_OR_OVERLAP');
  rejects(() => validateEditPlanV2(v2({ videoTracks: [{ segments: [
    { sourceId: 'wide', sourceInSec: 0, sourceOutSec: 4, outputInSec: 0, outputOutSec: 4 },
    { sourceId: 'detail', sourceInSec: 0, sourceOutSec: 5, outputInSec: 5, outputOutSec: 10 },
  ] }] })), 'EDL_V2_VIDEO_GAP');
  rejects(() => validateEditPlanV2(v2({ videoTracks: [{ segments: [
    { sourceId: 'wide', sourceInSec: 0, sourceOutSec: 6, outputInSec: 0, outputOutSec: 6 },
    { sourceId: 'detail', sourceInSec: 0, sourceOutSec: 5, outputInSec: 5, outputOutSec: 10 },
  ] }] })), 'EDL_V2_VIDEO_TRACK_OVERLAP');
  rejects(() => validateEditPlanV2(v2({ videoTracks: [{ segments: [
    { sourceId: 'wide', sourceInSec: 0, sourceOutSec: 5, outputInSec: 0, outputOutSec: 5 },
    { sourceId: 'detail', sourceInSec: 0, sourceOutSec: 5, outputInSec: 5, outputOutSec: 10,
      fit: 'crop', crop: { x: 250, y: 0, w: 90, h: 160 } },
  ] }] })), 'EDL_V2_INVALID_CROP');
});

test('EDL v2 hold and track priority are explicit', () => {
  const plan = validateEditPlanV2(v2({
    videoTracks: [
      { segments: [{ sourceId: 'wide', sourceInSec: 0, sourceOutSec: 4, outputInSec: 0, outputOutSec: 4 }] },
      { segments: [{ sourceId: 'detail', sourceInSec: 0, sourceOutSec: 2, outputInSec: 2, outputOutSec: 4 }] },
    ],
    videoHolds: [{ outputInSec: 4, outputOutSec: 10 }],
  }));
  const compiled = compileFfmpegArgs(plan, { inputsDir: '/inputs', outputsDir: '/outputs' });
  assert.match(compiled.renderArgs.join(' '), /stop_mode=clone/);
  assert.ok(compiled.renderArgs.filter((arg) => arg === '/inputs/detail.mp4').length >= 2);
  rejects(() => validateEditPlanV2(v2({ videoHolds: [{ outputInSec: 0, outputOutSec: 1 }] })), 'EDL_V2_HOLD_OVERLAP');
});

test('EDL v2 validates mask references and rejects reserved effects at compile time', () => {
  const masked = v2();
  (masked.sources[1] as { privacy: unknown }).privacy = { requiresMask: true };
  const noMask = validateEditPlanV2(masked);
  rejects(() => compileFfmpegArgs(noMask, { inputsDir: '/inputs', outputsDir: '/outputs' }), 'EDL_V2_MASK_REQUIRED');
  (masked.sources[1] as { privacy: unknown }).privacy = { requiresMask: true, mask: { manifestId: 'mask-1', sha256: SHA } };
  compileFfmpegArgs(validateEditPlanV2(masked), { inputsDir: '/inputs', outputsDir: '/outputs' });
  (masked.sources[1] as { privacy: unknown }).privacy = { requiresMask: true, mask: { manifestId: 'mask-1', sha256: 'bad' } };
  rejects(() => validateEditPlanV2(masked), 'EDL_V2_INVALID_SHA');

  const image = { id: 'logo', path: 'logo.png', kind: 'image', width: 100, height: 100, privacy: PRIVACY };
  const base = v2();
  rejects(() => compileFfmpegArgs(validateEditPlanV2(v2({
    sources: [...base.sources, image],
    overlays: [{ sourceId: 'logo', outputInSec: 1, outputOutSec: 2, box: { x: 100, y: 100, w: 100, h: 100 } }],
  })), { inputsDir: '/inputs', outputsDir: '/outputs' }), 'EDL_V2_UNSUPPORTED_OVERLAY');
  rejects(() => compileFfmpegArgs(validateEditPlanV2(v2({ coverFrameSec: 2 })), { inputsDir: '/inputs', outputsDir: '/outputs' }), 'EDL_V2_UNSUPPORTED_COVER');
  const effect = (key: string, value: unknown) => v2({ videoTracks: [{ segments: [
    { sourceId: 'wide', sourceInSec: 0, sourceOutSec: 5, outputInSec: 0, outputOutSec: 5, [key]: value },
    { sourceId: 'detail', sourceInSec: 0, sourceOutSec: 5, outputInSec: 5, outputOutSec: 10 },
  ] }] });
  rejects(() => compileFfmpegArgs(validateEditPlanV2(effect('transition', 'crossfade')), { inputsDir: '/inputs', outputsDir: '/outputs' }), 'EDL_V2_UNSUPPORTED_TRANSITION');
  rejects(() => compileFfmpegArgs(validateEditPlanV2(effect('panZoom', {
    startRect: { x: 0, y: 0, w: 320, h: 180 }, endRect: { x: 0, y: 0, w: 320, h: 180 },
  })), { inputsDir: '/inputs', outputsDir: '/outputs' }), 'EDL_V2_UNSUPPORTED_PAN_ZOOM');
  rejects(() => validateEditPlanV2(effect('lut', { source: '../evil.cube', sha256: SHA })), 'EDL_INVALID_PATH');
  rejects(() => compileFfmpegArgs(validateEditPlanV2(effect('lut', { source: 'looks/warm.cube', sha256: SHA })), { inputsDir: '/inputs', outputsDir: '/outputs' }), 'EDL_V2_UNSUPPORTED_LUT');
});

const realImage = process.env.CREWOS_EDL_V2_CONTAINER_IMAGE;
test('rootless container renders synthetic MP3 narration with two silent B-roll sources', { skip: !realImage }, () => {
  const image = realImage!;
  const root = mkdtempSync(path.join(os.tmpdir(), 'crewos-edl-v2-'));
  const inputs = path.join(root, 'inputs');
  const outputs = path.join(root, 'outputs');
  try {
    mkdirSync(inputs);
    mkdirSync(outputs);
    chmodSync(root, 0o755);
    chmodSync(inputs, 0o777);
    chmodSync(outputs, 0o777);
    const rootless = execFileSync('docker', ['info', '--format', '{{json .SecurityOptions}}'], { encoding: 'utf8' });
    assert.match(rootless, /rootless/);
    const generate = (args: string[]) => execFileSync('docker', [
      'run', '--rm', '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL',
      '--security-opt=no-new-privileges:true', '--user=65534:65534',
      '--mount', `type=bind,source=${inputs},target=/inputs`, image, 'ffmpeg',
      '-y', '-hide_banner', '-loglevel', 'error', ...args,
    ], { timeout: 120_000, encoding: 'utf8' });
    generate(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=10.2', '-c:a', 'libmp3lame', '/inputs/voice.mp3']);
    generate(['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=5.2', '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '/inputs/wide.mp4']);
    generate(['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=5.2', '-vf', 'hue=h=80', '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '/inputs/detail.mp4']);
    const plan = validateEditPlanV2(v2());
    const compiled = compileFfmpegArgs(plan, { inputsDir: '/inputs', outputsDir: '/outputs' });
    execFileSync('docker', buildMediaSandboxDockerArgs({
      image, inputsDir: inputs, outputsDir: outputs, commandArgs: ['ffmpeg', ...compiled.renderArgs],
    }), { timeout: 360_000, encoding: 'utf8', stdio: 'pipe' });
    const probe = JSON.parse(execFileSync('docker', buildMediaSandboxDockerArgs({
      image, inputsDir: inputs, outputsDir: outputs, outputsReadOnly: true,
      commandArgs: ['ffprobe', '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '/outputs/final-video.mp4'],
    }), { timeout: 30_000, encoding: 'utf8' })) as { format: { duration: string }; streams: Array<{ codec_type: string; width?: number; height?: number; r_frame_rate?: string; codec_name?: string }> };
    const video = probe.streams.find((stream) => stream.codec_type === 'video');
    const audio = probe.streams.find((stream) => stream.codec_type === 'audio');
    assert.equal(video?.width, 1080);
    assert.equal(video?.height, 1920);
    assert.equal(video?.r_frame_rate, '30/1');
    assert.equal(video?.codec_name, 'h264');
    assert.equal(audio?.codec_name, 'aac');
    assert.ok(Math.abs(Number(probe.format.duration) - 10) < 0.15);
    const sound = spawnSync('docker', buildMediaSandboxDockerArgs({
      image, inputsDir: inputs, outputsDir: outputs, outputsReadOnly: true,
      commandArgs: ['ffmpeg', '-hide_banner', '-nostdin', '-i', '/outputs/final-video.mp4', '-af', 'volumedetect', '-vn', '-f', 'null', '-'],
    }), { timeout: 120_000, encoding: 'utf8' });
    assert.equal(sound.status, 0, sound.stderr);
    assert.match(sound.stderr, /max_volume: -?[0-9.]+ dB/);
    const black = spawnSync('docker', buildMediaSandboxDockerArgs({
      image, inputsDir: inputs, outputsDir: outputs, outputsReadOnly: true,
      commandArgs: ['ffmpeg', '-hide_banner', '-nostdin', '-i', '/outputs/final-video.mp4', '-vf', 'blackdetect=d=0.1:pix_th=0.1', '-an', '-f', 'null', '-'],
    }), { timeout: 120_000, encoding: 'utf8' });
    assert.equal(black.status, 0, black.stderr);
    assert.doesNotMatch(black.stderr, /black_start:/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
