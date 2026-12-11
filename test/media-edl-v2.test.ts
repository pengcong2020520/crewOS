import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { validateEditPlanV2, editPlanV2DurationSec, type EditPlanV2 } from '../apps/server/src/media/edl-schema.js';
import { buildMediaSandboxDockerArgs, compileFfmpegArgs } from '../apps/server/src/media/render-edl.js';

const SHA = 'a'.repeat(64);
const PRIVACY = { requiresMask: false };

function sha256(bytes: string | Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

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
  assert.equal(compiled.stageArgs?.length, 3);
  const filters = compiled.stageArgs?.map((args) => args[args.indexOf('-filter_complex') + 1] ?? args[args.indexOf('-af') + 1] ?? '').join(';') ?? '';
  assert.match(filters, /boxblur=12:2/);
  assert.match(filters, /crop=90:160:110:10/);
  assert.doesNotMatch(filters, /asplit=|concat=n=/);
  assert.equal(compiled.stageArgs?.[0]?.[compiled.stageArgs[0].indexOf('-c:v') + 1], 'libx264');
  assert.equal(compiled.renderArgs[compiled.renderArgs.indexOf('-c:v') + 1], 'libx264');
  assert.equal(compiled.stageArgs?.[0]?.[compiled.stageArgs[0].indexOf('-crf') + 1], '10');
  assert.equal(compiled.renderArgs[compiled.renderArgs.indexOf('-crf') + 1], '18');
  assert.equal(compiled.renderArgs[compiled.renderArgs.indexOf('-c:a') + 1], 'aac');
  assert.equal(compiled.stageArgs?.[0]?.[compiled.stageArgs[0].indexOf('-pix_fmt') + 1], 'yuv420p');
  assert.equal(compiled.renderArgs[compiled.renderArgs.indexOf('-movflags') + 1], '+faststart');
  assert.equal(compiled.renderArgs.at(-1), '/outputs/final-video.mp4');
  assert.equal(compiled.manifestFiles?.length, 2);
  assert.deepEqual((raw.sources as Array<{ path: string }>)[0]?.path, './voice.mp3');
});

test('EDL v2 validates and compiles a 60-second edit with 20 narration and 20 B-roll cuts', () => {
  const audioSegments = Array.from({ length: 20 }, (_, index) => ({
    sourceId: 'voice', sourceInSec: 0, sourceOutSec: 3,
    outputInSec: index * 3, outputOutSec: (index + 1) * 3,
  }));
  const videoSegments = Array.from({ length: 20 }, (_, index) => ({
    sourceId: index % 2 ? 'detail' : 'wide', sourceInSec: 0, sourceOutSec: 3,
    outputInSec: index * 3, outputOutSec: (index + 1) * 3,
    ...(index % 2 ? { fit: 'crop', crop: { x: 110, y: 10, w: 90, h: 160 } } : {}),
  }));
  const plan = validateEditPlanV2(v2({
    audioTrack: { segments: audioSegments }, videoTracks: [{ segments: videoSegments }],
  }));
  assert.equal(editPlanV2DurationSec(plan), 60);
  assert.equal(plan.audioTrack.segments.length, 20);
  assert.equal(plan.videoTracks[0]?.segments.length, 20);
  const compiled = compileFfmpegArgs(plan, { inputsDir: '/inputs', outputsDir: '/outputs' });
  assert.equal(compiled.stageArgs?.length, 40);
  assert.equal(compiled.manifestFiles?.[0]?.contents.match(/file '/g)?.length, 20);
  assert.equal(compiled.manifestFiles?.[1]?.contents.match(/file '/g)?.length, 20);
  for (const command of [...compiled.stageArgs!, compiled.renderArgs]) {
    assert.ok(command.length + 1 <= 256);
    assert.ok(command.every((arg) => arg.length <= 16_000));
    buildMediaSandboxDockerArgs({
      image: `crewos/media-ffmpeg@sha256:${SHA}`,
      inputsDir: '/tmp/crewos-edl-v2-inputs', outputsDir: '/tmp/crewos-edl-v2-outputs',
      commandArgs: ['ffmpeg', ...command],
    });
  }
  const sixtyFour = Array.from({ length: 64 }, (_, index) => ({
    sourceId: 'voice', sourceInSec: 0, sourceOutSec: 1,
    outputInSec: index, outputOutSec: index + 1,
  }));
  const atLimit = validateEditPlanV2(v2({
    audioTrack: { segments: sixtyFour },
    videoTracks: [{ segments: sixtyFour.map((segment, index) => ({ ...segment, sourceId: index % 2 ? 'detail' : 'wide' })) }],
  }));
  const atLimitCompiled = compileFfmpegArgs(atLimit, { inputsDir: '/inputs', outputsDir: '/outputs' });
  assert.equal(atLimitCompiled.stageArgs?.length, 128);
  for (const command of [...atLimitCompiled.stageArgs!, atLimitCompiled.renderArgs]) {
    buildMediaSandboxDockerArgs({
      image: `crewos/media-ffmpeg@sha256:${SHA}`,
      inputsDir: '/tmp/crewos-edl-v2-inputs', outputsDir: '/tmp/crewos-edl-v2-outputs',
      commandArgs: ['ffmpeg', ...command],
    });
  }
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
  const subframe = validateEditPlanV2(v2({ videoTracks: [{ segments: [
    { sourceId: 'wide', sourceInSec: 0, sourceOutSec: 0.001, outputInSec: 0, outputOutSec: 0.001 },
    { sourceId: 'detail', sourceInSec: 0, sourceOutSec: 5, outputInSec: 0.001, outputOutSec: 5.001 },
    { sourceId: 'wide', sourceInSec: 0, sourceOutSec: 4.999, outputInSec: 5.001, outputOutSec: 10 },
  ] }] }));
  rejects(() => compileFfmpegArgs(subframe, { inputsDir: '/inputs', outputsDir: '/outputs' }), 'EDL_V2_SEGMENT_TOO_SHORT');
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
  const filter = compiled.stageArgs?.map((args) => args[args.indexOf('-filter_complex') + 1] ?? '').join(';') ?? '';
  assert.match(filter, /trim=start_frame=59:end_frame=60/);
  assert.match(filter, /stop_mode=clone/);
  assert.equal(compiled.stageArgs?.flat().filter((arg) => arg === '/inputs/detail.mp4').length, 1);
  rejects(() => validateEditPlanV2(v2({ videoHolds: [{ outputInSec: 0, outputOutSec: 1 }] })), 'EDL_V2_HOLD_OVERLAP');
});

test('EDL v2 binds a masked source to C1 files, derivative bytes, PASS QC, and trusted owner approval', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'crewos-edl-v2-mask-'));
  const inputs = path.join(root, 'inputs');
  mkdirSync(inputs);
  try {
    const sourceSha256 = sha256('original-screen-recording');
    const derivative = Buffer.from('masked-derivative-fixture');
    const derivativeSha256 = sha256(derivative);
    const maskedPath = path.join(inputs, 'wide.mp4');
    const manifestPath = path.join(root, 'mask-manifest-v1.json');
    const qcPath = path.join(root, 'mask-qc-v1.json');
    const manifest = `${JSON.stringify({ schemaVersion: 1, sourceSha256, mask: 'opaque-black', segments: [{ startFrame: 0 }] })}\n`;
    const qc = `${JSON.stringify({ schemaVersion: 1, status: 'PASS', derivativeSha256, framesChecked: 1 })}\n`;
    writeFileSync(maskedPath, derivative);
    writeFileSync(manifestPath, manifest);
    writeFileSync(qcPath, qc);
    const mask = { sourceSha256, derivativeSha256, manifestSha256: sha256(manifest), qcSha256: sha256(qc) };
    const masked = v2();
    (masked.sources[1] as { privacy: unknown }).privacy = { requiresMask: true };
    rejects(() => compileFfmpegArgs(validateEditPlanV2(masked), { inputsDir: '/inputs', outputsDir: '/outputs' }), 'EDL_V2_MASK_REQUIRED');
    (masked.sources[1] as { privacy: unknown }).privacy = { requiresMask: true, mask };
    const plan = validateEditPlanV2(masked);
    const paths = {
      inputsDir: '/inputs', outputsDir: '/outputs',
      v2MaskEvidence: { hostInputsDir: inputs, records: { wide: { manifestPath, qcPath, ownerReviewStatus: 'APPROVED' as const } } },
    };
    rejects(() => compileFfmpegArgs(plan, { inputsDir: '/inputs', outputsDir: '/outputs' }), 'EDL_V2_MASK_VERIFICATION_REQUIRED');
    compileFfmpegArgs(plan, paths);
    const maskedEffects = validateEditPlanV2({ ...plan, videoTracks: [{ segments: [
      { ...plan.videoTracks[0]!.segments[0], panZoom: {
        startRect: { x: 0, y: 0, w: 320, h: 180 }, endRect: { x: 32, y: 18, w: 256, h: 144 },
      } },
      { ...plan.videoTracks[0]!.segments[1], transition: { type: 'dissolve', durationFrames: 8 } },
    ] }] });
    const staged = compileFfmpegArgs(maskedEffects, paths);
    const transitionStage = staged.stageArgs?.find((args) => args.some((arg) => arg.includes('xfade=transition=')));
    assert.ok(transitionStage);
    assert.ok(transitionStage.every((arg) => !arg.startsWith('/inputs/')));
    assert.ok(staged.stageArgs?.some((args) => args.includes('/inputs/wide.mp4')));
    const pending = { ...paths, v2MaskEvidence: { ...paths.v2MaskEvidence, records: {
      wide: { manifestPath, qcPath, ownerReviewStatus: 'PENDING_OWNER_REVIEW' as const },
    } } };
    rejects(() => compileFfmpegArgs(plan, pending), 'EDL_V2_MASK_NOT_APPROVED');
    (masked.sources[1] as { privacy: unknown }).privacy = { requiresMask: true, mask: { ...mask, sourceSha256: SHA } };
    rejects(() => compileFfmpegArgs(validateEditPlanV2(masked), paths), 'EDL_V2_MASK_MISMATCH');
    (masked.sources[1] as { privacy: unknown }).privacy = { requiresMask: true, mask: { ...mask, derivativeSha256: SHA } };
    rejects(() => compileFfmpegArgs(validateEditPlanV2(masked), paths), 'EDL_V2_MASK_MISMATCH');
    (masked.sources[1] as { privacy: unknown }).privacy = { requiresMask: true, mask: { ...mask, manifestSha256: SHA } };
    rejects(() => compileFfmpegArgs(validateEditPlanV2(masked), paths), 'EDL_V2_MASK_MISMATCH');
    (masked.sources[1] as { privacy: unknown }).privacy = { requiresMask: true, mask };
    writeFileSync(maskedPath, 'unmasked-or-swapped-input');
    rejects(() => compileFfmpegArgs(validateEditPlanV2(masked), paths), 'EDL_V2_MASK_INPUT_MISMATCH');
    writeFileSync(maskedPath, derivative);
    const blockedQc = `${JSON.stringify({ schemaVersion: 1, status: 'BLOCK', derivativeSha256 })}\n`;
    writeFileSync(qcPath, blockedQc);
    (masked.sources[1] as { privacy: unknown }).privacy = { requiresMask: true, mask: { ...mask, qcSha256: sha256(blockedQc) } };
    rejects(() => compileFfmpegArgs(validateEditPlanV2(masked), paths), 'EDL_V2_MASK_MISMATCH');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('EDL v2 rejects reserved overlays and arbitrary LUT files, and compiles a cover', () => {
  const image = { id: 'logo', path: 'logo.png', kind: 'image', width: 100, height: 100, privacy: PRIVACY };
  const base = v2();
  rejects(() => compileFfmpegArgs(validateEditPlanV2(v2({
    sources: [...base.sources, image],
    overlays: [{ sourceId: 'logo', outputInSec: 1, outputOutSec: 2, box: { x: 100, y: 100, w: 100, h: 100 } }],
  })), { inputsDir: '/inputs', outputsDir: '/outputs' }), 'EDL_V2_UNSUPPORTED_OVERLAY');
  assert.equal(compileFfmpegArgs(validateEditPlanV2(v2({ coverFrameSec: 2 })),
    { inputsDir: '/inputs', outputsDir: '/outputs' }).coverArgs?.at(-1), '/outputs/cover.jpg');
  const effect = (key: string, value: unknown) => v2({ videoTracks: [{ segments: [
    { sourceId: 'wide', sourceInSec: 0, sourceOutSec: 5, outputInSec: 0, outputOutSec: 5, [key]: value },
    { sourceId: 'detail', sourceInSec: 0, sourceOutSec: 5, outputInSec: 5, outputOutSec: 10 },
  ] }] });
  rejects(() => validateEditPlanV2(effect('lut', { source: '../evil.cube', sha256: SHA })), 'EDL_INVALID_PATH');
  rejects(() => compileFfmpegArgs(validateEditPlanV2(effect('lut', { source: 'looks/warm.cube', sha256: SHA })), { inputsDir: '/inputs', outputsDir: '/outputs' }), 'EDL_V2_UNSUPPORTED_LUT');
});

test('EDL v2 accepts grid-sampled camera moves, subject protection, grades, transitions, and narration seam fades', () => {
  const raw = v2({
    narrationSeamFadeMs: 7,
    audioTrack: { segments: [
      { sourceId: 'voice', sourceInSec: 0, sourceOutSec: 5, outputInSec: 0, outputOutSec: 5 },
      { sourceId: 'voice', sourceInSec: 5, sourceOutSec: 10, outputInSec: 5, outputOutSec: 10 },
    ] },
    videoTracks: [{ segments: [
      { sourceId: 'wide', sourceInSec: 0, sourceOutSec: 5, outputInSec: 0, outputOutSec: 5,
        panZoom: { startRect: { x: 0, y: 0, w: 320, h: 180 }, endRect: { x: 32, y: 18, w: 256, h: 144 }, easing: 'ease-in-out' },
        subjectBox: { x: 145, y: 50, w: 20, h: 20 }, grade: 'warm' },
      { sourceId: 'detail', sourceInSec: 0, sourceOutSec: 5, outputInSec: 5, outputOutSec: 10,
        fit: 'crop', crop: { x: 110, y: 10, w: 90, h: 160 },
        panZoom: { startRect: { x: 110, y: 10, w: 90, h: 160 }, endRect: { x: 130, y: 20, w: 72, h: 128 } },
        subjectBox: { x: 145, y: 45, w: 12, h: 20 },
        transition: { type: 'dissolve', durationFrames: 9 }, grade: 'crisp' },
    ] }],
  });
  const plan = validateEditPlanV2(raw);
  assert.equal(plan.narrationSeamFadeMs, 7);
  assert.equal(plan.videoTracks[0]?.segments[1]?.panZoom?.easing, 'linear');
  const compiled = compileFfmpegArgs(plan, { inputsDir: '/inputs', outputsDir: '/outputs' });
  assert.equal(compiled.stageArgs?.length, 7);
  const filters = compiled.stageArgs?.flat().join(' ') ?? '';
  assert.match(filters, /perspective=.*eval=frame:interpolation=linear/);
  assert.match(filters, /xfade=transition=fade:duration=0.267:offset=0/);
  assert.match(filters, /eq=contrast=1.04:saturation=1.08/);
  assert.match(filters, /afade=t=out:st=.*:ns=336/);
  assert.match(filters, /afade=t=in:ns=336/);
  assert.equal(compiled.manifestFiles?.[0]?.contents.match(/file '/g)?.length, 3);
  assert.equal(plan.sources[1]?.path, 'wide.mp4');
});

test('EDL v2 rejects unsafe camera geometry, transition parameters, grades, and seam settings', () => {
  const first = (fields: Record<string, unknown>) => v2({ videoTracks: [{ segments: [
    { sourceId: 'wide', sourceInSec: 0, sourceOutSec: 5, outputInSec: 0, outputOutSec: 5, ...fields },
    { sourceId: 'detail', sourceInSec: 0, sourceOutSec: 5, outputInSec: 5, outputOutSec: 10 },
  ] }] });
  const second = (fields: Record<string, unknown>) => v2({ videoTracks: [{ segments: [
    { sourceId: 'wide', sourceInSec: 0, sourceOutSec: 5, outputInSec: 0, outputOutSec: 5 },
    { sourceId: 'detail', sourceInSec: 0, sourceOutSec: 5, outputInSec: 5, outputOutSec: 10, ...fields },
  ] }] });
  const wideStart = { x: 0, y: 0, w: 320, h: 180 };
  rejects(() => validateEditPlanV2(first({ panZoom: { startRect: wideStart, endRect: { x: 200, y: 0, w: 256, h: 144 } } })), 'EDL_V2_INVALID_PAN_ZOOM');
  rejects(() => validateEditPlanV2(first({ panZoom: { startRect: wideStart, endRect: { x: 32, y: 18, w: 240, h: 144 } } })), 'EDL_V2_INVALID_PAN_ZOOM');
  rejects(() => validateEditPlanV2(first({ panZoom: { startRect: wideStart, endRect: wideStart, easing: 'bounce' } })), 'EDL_V2_INVALID_PAN_ZOOM');
  rejects(() => validateEditPlanV2(second({ fit: 'crop', crop: { x: 110, y: 10, w: 90, h: 160 },
    panZoom: { startRect: { x: 111, y: 10, w: 90, h: 160 }, endRect: { x: 130, y: 20, w: 72, h: 128 } } })), 'EDL_V2_INVALID_PAN_ZOOM');
  rejects(() => validateEditPlanV2(second({ fit: 'crop', crop: { x: 110, y: 10, w: 90, h: 160 },
    subjectBox: { x: 0, y: 10, w: 20, h: 20 } })), 'EDL_V2_SUBJECT_UNSAFE');
  rejects(() => validateEditPlanV2(second({ fit: 'crop', crop: { x: 110, y: 10, w: 90, h: 160 },
    subjectBox: { x: 140, y: 130, w: 10, h: 20 } })), 'EDL_V2_SUBJECT_UNSAFE');
  rejects(() => validateEditPlanV2(first({ subjectBox: { x: 310, y: 0, w: 20, h: 20 } })), 'EDL_V2_INVALID_SUBJECT_BOX');
  rejects(() => validateEditPlanV2(second({ transition: 'crossfade' })), 'EDL_V2_INVALID_TRANSITION');
  rejects(() => validateEditPlanV2(second({ transition: { type: 'glitch', durationFrames: 8 } })), 'EDL_V2_INVALID_TRANSITION');
  rejects(() => validateEditPlanV2(second({ transition: { type: 'dissolve', durationFrames: 31 } })), 'EDL_V2_INVALID_TRANSITION');
  rejects(() => validateEditPlanV2(second({ transition: { type: 'cut', durationFrames: 1 } })), 'EDL_V2_INVALID_TRANSITION');
  rejects(() => validateEditPlanV2(first({ grade: 'downloaded-lut' })), 'EDL_V2_INVALID_GRADE');
  rejects(() => validateEditPlanV2(v2({ narrationSeamFadeMs: 11 })), 'EDL_V2_INVALID_SEAM_FADE');
  rejects(() => validateEditPlanV2(v2({ narrationSeamFadeMs: 0.5 })), 'EDL_V2_INVALID_SEAM_FADE');
  rejects(() => compileFfmpegArgs(validateEditPlanV2(first({ transition: { type: 'dissolve', durationFrames: 8 } })),
    { inputsDir: '/inputs', outputsDir: '/outputs' }), 'EDL_V2_TRANSITION_BOUNDARY_INVALID');
  rejects(() => compileFfmpegArgs(validateEditPlanV2(second({ subjectBox: { x: 145, y: 45, w: 12, h: 20 },
    transition: { type: 'slide-left', durationFrames: 8 } })),
  { inputsDir: '/inputs', outputsDir: '/outputs' }), 'EDL_V2_SUBJECT_UNSAFE');
  rejects(() => compileFfmpegArgs(validateEditPlanV2(v2({
    audioTrack: { segments: [{ sourceId: 'voice', sourceInSec: 0, sourceOutSec: 2, outputInSec: 0, outputOutSec: 2 }] },
    videoTracks: [{ segments: [
      { sourceId: 'wide', sourceInSec: 0, sourceOutSec: 0.1, outputInSec: 0, outputOutSec: 0.1 },
      { sourceId: 'detail', sourceInSec: 0, sourceOutSec: 1.9, outputInSec: 0.1, outputOutSec: 2,
        transition: { type: 'dissolve', durationFrames: 10 } },
    ] }],
  })), { inputsDir: '/inputs', outputsDir: '/outputs' }), 'EDL_V2_TRANSITION_TOO_LONG');
  rejects(() => compileFfmpegArgs(validateEditPlanV2(v2({
    videoTracks: [{ segments: [
      { sourceId: 'wide', sourceInSec: 0, sourceOutSec: 4, outputInSec: 0, outputOutSec: 4 },
      { sourceId: 'detail', sourceInSec: 0, sourceOutSec: 5, outputInSec: 5, outputOutSec: 10,
        transition: { type: 'dissolve', durationFrames: 8 } },
    ] }], videoHolds: [{ outputInSec: 4, outputOutSec: 5 }],
  })), { inputsDir: '/inputs', outputsDir: '/outputs' }), 'EDL_V2_TRANSITION_BOUNDARY_INVALID');
  const fadeBlack = compileFfmpegArgs(validateEditPlanV2(second({ transition: { type: 'fade-through-black', durationFrames: 9 } })),
    { inputsDir: '/inputs', outputsDir: '/outputs' });
  assert.match(fadeBlack.stageArgs?.flat().join(' ') ?? '', /xfade=transition=fadeblack/);
  const noFade = compileFfmpegArgs(validateEditPlanV2(v2({ narrationSeamFadeMs: 0 })), { inputsDir: '/inputs', outputsDir: '/outputs' });
  assert.doesNotMatch(noFade.stageArgs?.flat().join(' ') ?? '', /afade=/);
});

const realImage = process.env.CREWOS_EDL_V2_CONTAINER_IMAGE;
type Probe = { format: { duration: string }; streams: Array<{
  codec_type: string; width?: number; height?: number; r_frame_rate?: string;
  codec_name?: string; duration?: string; nb_frames?: string;
}> };

function renderRootless(plan: EditPlanV2, image: string, inputs: string, outputs: string): Probe {
  const stageHost = mkdtempSync(path.join(outputs, '.edl-v2-'));
  chmodSync(stageHost, 0o777);
  try {
    const compiled = compileFfmpegArgs(plan, {
      inputsDir: '/inputs', outputsDir: '/outputs', stageDir: `/outputs/${path.basename(stageHost)}`,
    });
    assert.ok(compiled.stageArgs && compiled.manifestFiles);
    for (const manifest of compiled.manifestFiles) {
      assert.equal(path.dirname(manifest.path), `/outputs/${path.basename(stageHost)}`);
      writeFileSync(path.join(stageHost, path.basename(manifest.path)), manifest.contents, { mode: 0o644 });
    }
    for (const args of [...compiled.stageArgs, compiled.renderArgs]) {
      const sandbox = buildMediaSandboxDockerArgs({
        image, inputsDir: inputs, outputsDir: outputs, commandArgs: ['ffmpeg', ...args],
      });
      assert.ok(sandbox.includes('--memory=2g'));
      assert.ok(sandbox.includes('--cpus=2'));
      assert.ok(sandbox.includes('--network=none'));
      execFileSync('docker', sandbox, { timeout: 360_000, encoding: 'utf8', stdio: 'pipe' });
    }
    return JSON.parse(execFileSync('docker', buildMediaSandboxDockerArgs({
      image, inputsDir: inputs, outputsDir: outputs, outputsReadOnly: true,
      commandArgs: ['ffprobe', '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '/outputs/final-video.mp4'],
    }), { timeout: 30_000, encoding: 'utf8' })) as Probe;
  } finally {
    rmSync(stageHost, { recursive: true, force: true });
  }
}

function videoFrameMd5(image: string, inputs: string, outputs: string): string {
  return execFileSync('docker', buildMediaSandboxDockerArgs({
    image, inputsDir: inputs, outputsDir: outputs, outputsReadOnly: true,
    commandArgs: ['ffmpeg', '-v', 'error', '-i', '/outputs/final-video.mp4', '-map', '0:v:0', '-f', 'framemd5', '-'],
  }), { timeout: 120_000, encoding: 'utf8' });
}

test('rootless C5 renders three native source sizes with camera moves, two transitions and a grade deterministically', { skip: !realImage }, () => {
  const image = realImage!;
  const root = mkdtempSync(path.join(os.tmpdir(), 'crewos-edl-v2-effects-'));
  const inputs = path.join(root, 'inputs');
  const outputs = path.join(root, 'outputs');
  try {
    mkdirSync(inputs);
    mkdirSync(outputs);
    chmodSync(root, 0o755);
    chmodSync(inputs, 0o777);
    chmodSync(outputs, 0o777);
    assert.match(execFileSync('docker', ['info', '--format', '{{json .SecurityOptions}}'], { encoding: 'utf8' }), /rootless/);
    const generate = (args: string[]) => execFileSync('docker', [
      'run', '--rm', '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL',
      '--security-opt=no-new-privileges:true', '--user=65534:65534',
      '--memory=2g', '--cpus=2', '--mount', `type=bind,source=${inputs},target=/inputs`, image, 'ffmpeg',
      '-y', '-hide_banner', '-loglevel', 'error', '-threads', '2', ...args,
    ], { timeout: 240_000, encoding: 'utf8' });
    generate(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3.1', '-c:a', 'libmp3lame', '/inputs/voice.mp3']);
    for (const [name, size, hue] of [
      ['screen', '2940x1672', '0'], ['landscape', '1920x1080', '80'], ['vertical', '1080x1920', '160'],
    ]) {
      generate(['-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=30:duration=1.1`, '-vf', `hue=h=${hue}`,
        '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '/inputs/' + name + '.mp4']);
    }
    const plan = validateEditPlanV2({
      schemaVersion: 2,
      sources: [
        { id: 'voice', path: 'voice.mp3', kind: 'audio', durationSec: 3.1, privacy: PRIVACY },
        { id: 'screen', path: 'screen.mp4', kind: 'video', durationSec: 1.1, width: 2940, height: 1672, privacy: PRIVACY },
        { id: 'landscape', path: 'landscape.mp4', kind: 'video', durationSec: 1.1, width: 1920, height: 1080, privacy: PRIVACY },
        { id: 'vertical', path: 'vertical.mp4', kind: 'video', durationSec: 1.1, width: 1080, height: 1920, privacy: PRIVACY },
      ],
      audioTrack: { segments: [{ sourceId: 'voice', sourceInSec: 0, sourceOutSec: 3, outputInSec: 0, outputOutSec: 3 }] },
      videoTracks: [{ segments: [
        { sourceId: 'screen', sourceInSec: 0, sourceOutSec: 1, outputInSec: 0, outputOutSec: 1,
          panZoom: { startRect: { x: 0, y: 0, w: 2940, h: 1672 }, endRect: { x: 294, y: 167, w: 2352, h: 1338 }, easing: 'ease-in-out' },
          subjectBox: { x: 1200, y: 500, w: 200, h: 200 }, grade: 'warm' },
        { sourceId: 'landscape', sourceInSec: 0, sourceOutSec: 1, outputInSec: 1, outputOutSec: 2,
          fit: 'crop', panZoom: { startRect: { x: 656, y: 0, w: 608, h: 1080 }, endRect: { x: 717, y: 80, w: 486, h: 864 } },
          transition: { type: 'dissolve', durationFrames: 6 }, grade: 'cool' },
        { sourceId: 'vertical', sourceInSec: 0, sourceOutSec: 1, outputInSec: 2, outputOutSec: 3,
          fit: 'crop', panZoom: { startRect: { x: 0, y: 0, w: 1080, h: 1920 }, endRect: { x: 108, y: 192, w: 864, h: 1536 } },
          transition: { type: 'slide-left', durationFrames: 6 }, grade: 'crisp' },
      ] }],
    });
    const probe = renderRootless(plan, image, inputs, outputs);
    const video = probe.streams.find((stream) => stream.codec_type === 'video');
    const sound = probe.streams.find((stream) => stream.codec_type === 'audio');
    assert.equal(video?.nb_frames, '90');
    assert.equal(video?.width, 1080);
    assert.equal(video?.height, 1920);
    assert.equal(video?.r_frame_rate, '30/1');
    assert.ok(Math.abs(Number(video?.duration) - 3) <= 1 / 30 + 0.002);
    assert.ok(Math.abs(Number(sound?.duration) - Number(video?.duration)) <= 1 / 30 + 0.002);
    const black = spawnSync('docker', buildMediaSandboxDockerArgs({
      image, inputsDir: inputs, outputsDir: outputs, outputsReadOnly: true,
      commandArgs: ['ffmpeg', '-hide_banner', '-nostdin', '-i', '/outputs/final-video.mp4', '-vf', 'blackdetect=d=0.067:pix_th=0.1', '-an', '-f', 'null', '-'],
    }), { timeout: 120_000, encoding: 'utf8' });
    assert.equal(black.status, 0, black.stderr);
    assert.doesNotMatch(black.stderr, /black_start:/);
    const first = videoFrameMd5(image, inputs, outputs);
    renderRootless(plan, image, inputs, outputs);
    assert.equal(videoFrameMd5(image, inputs, outputs), first);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rootless narration seam micro-fade removes a synthetic sample step without changing stage sample counts', { skip: !realImage }, () => {
  const image = realImage!;
  const root = mkdtempSync(path.join(os.tmpdir(), 'crewos-edl-v2-seam-'));
  const inputs = path.join(root, 'inputs');
  const outputs = path.join(root, 'outputs');
  try {
    mkdirSync(inputs);
    mkdirSync(outputs);
    chmodSync(root, 0o755);
    chmodSync(inputs, 0o777);
    chmodSync(outputs, 0o777);
    const pcm = Buffer.alloc(96_000 * 2);
    for (let index = 0; index < 96_000; index += 1) pcm.writeInt16LE(index < 48_000 ? 12_000 : -12_000, index * 2);
    const wav = Buffer.alloc(44 + pcm.length);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(48_000, 24);
    wav.writeUInt32LE(96_000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(pcm.length, 40);
    pcm.copy(wav, 44);
    writeFileSync(path.join(inputs, 'step.wav'), wav);
    const base = {
      schemaVersion: 2,
      sources: [
        { id: 'step', path: 'step.wav', kind: 'audio', durationSec: 2, privacy: PRIVACY },
        { id: 'visual', path: 'visual.mp4', kind: 'video', durationSec: 2, width: 320, height: 180, privacy: PRIVACY },
      ],
      audioTrack: { segments: [
        { sourceId: 'step', sourceInSec: 0, sourceOutSec: 1, outputInSec: 0, outputOutSec: 1 },
        { sourceId: 'step', sourceInSec: 1, sourceOutSec: 2, outputInSec: 1, outputOutSec: 2 },
      ] },
      videoTracks: [{ segments: [{ sourceId: 'visual', sourceInSec: 0, sourceOutSec: 2, outputInSec: 0, outputOutSec: 2 }] }],
    };
    const seam = (fadeMs: number): number => {
      const stage = path.join(outputs, `stage-${fadeMs}`);
      mkdirSync(stage);
      chmodSync(stage, 0o777);
      const compiled = compileFfmpegArgs(validateEditPlanV2({ ...base, narrationSeamFadeMs: fadeMs }), {
        inputsDir: '/inputs', outputsDir: '/outputs', stageDir: `/outputs/stage-${fadeMs}`,
      });
      for (const args of compiled.stageArgs ?? []) {
        if (!args.at(-1)?.endsWith('.wav')) continue;
        execFileSync('docker', buildMediaSandboxDockerArgs({ image, inputsDir: inputs, outputsDir: outputs, commandArgs: ['ffmpeg', ...args] }),
          { timeout: 120_000, encoding: 'utf8' });
      }
      const samples = [0, 1].map((index) => {
        const bytes = readFileSync(path.join(stage, `a00${index}.wav`));
        const data = bytes.indexOf(Buffer.from('data'));
        assert.ok(data >= 0);
        const length = bytes.readUInt32LE(data + 4);
        assert.equal(length, 48_000 * 4);
        return { first: bytes.readInt16LE(data + 8), last: bytes.readInt16LE(data + 8 + length - 4) };
      });
      return Math.abs(samples[1]!.first - samples[0]!.last);
    };
    const rawStep = seam(0);
    const fadedStep = seam(5);
    assert.ok(rawStep > 15_000, `raw step ${rawStep}`);
    assert.ok(fadedStep < 500, `faded step ${fadedStep}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rootless container keeps narration, irregular video cuts, and low-fps holds frame-aligned', { skip: !realImage }, () => {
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
    const probe = renderRootless(validateEditPlanV2(v2()), image, inputs, outputs);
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

    const irregularSegments = Array.from({ length: 20 }, (_, index) => {
      const startMs = index * 503;
      const endMs = index === 19 ? 10_000 : (index + 1) * 503;
      return {
        sourceId: index % 2 ? 'detail' : 'wide',
        sourceInSec: 0, sourceOutSec: (endMs - startMs) / 1000,
        outputInSec: startMs / 1000, outputOutSec: endMs / 1000,
        ...(index % 2 ? { fit: 'crop', crop: { x: 110, y: 10, w: 90, h: 160 } } : {}),
      };
    });
    const irregular = renderRootless(validateEditPlanV2(v2({ videoTracks: [{ segments: irregularSegments }] })), image, inputs, outputs);
    const irregularVideo = irregular.streams.find((stream) => stream.codec_type === 'video');
    const irregularAudio = irregular.streams.find((stream) => stream.codec_type === 'audio');
    assert.equal(irregularVideo?.nb_frames, '300');
    assert.ok(Math.abs(Number(irregularVideo?.duration) - 10) <= 1 / 30 + 0.002);
    assert.ok(Math.abs(Number(irregularAudio?.duration) - 10) <= 1 / 30 + 0.002);
    assert.ok(Math.abs(Number(irregularVideo?.duration) - Number(irregularAudio?.duration)) <= 1 / 30 + 0.002);

    generate(['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=6:duration=1', '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '/inputs/low.mp4']);
    const lowBase = v2();
    const low = renderRootless(validateEditPlanV2(v2({
      sources: [...lowBase.sources, { id: 'low', path: 'low.mp4', kind: 'video', durationSec: 1, width: 320, height: 180, privacy: PRIVACY }],
      audioTrack: { segments: [{ sourceId: 'voice', sourceInSec: 0, sourceOutSec: 2, outputInSec: 0, outputOutSec: 2 }] },
      videoTracks: [{ segments: [{ sourceId: 'low', sourceInSec: 0, sourceOutSec: 1, outputInSec: 0, outputOutSec: 1 }] }],
      videoHolds: [{ outputInSec: 1, outputOutSec: 2 }],
    })), image, inputs, outputs);
    const lowVideo = low.streams.find((stream) => stream.codec_type === 'video');
    assert.equal(lowVideo?.nb_frames, '60');
    assert.ok(Math.abs(Number(lowVideo?.duration) - 2) <= 1 / 30 + 0.002);
    const lowBlack = spawnSync('docker', buildMediaSandboxDockerArgs({
      image, inputsDir: inputs, outputsDir: outputs, outputsReadOnly: true,
      commandArgs: ['ffmpeg', '-hide_banner', '-nostdin', '-i', '/outputs/final-video.mp4', '-vf', 'blackdetect=d=0.1:pix_th=0.1', '-an', '-f', 'null', '-'],
    }), { timeout: 120_000, encoding: 'utf8' });
    assert.equal(lowBlack.status, 0, lowBlack.stderr);
    assert.doesNotMatch(lowBlack.stderr, /black_start:/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rootless 2 GiB sandbox renders 60 seconds with 20 narration and 20 full-HD B-roll cuts', { skip: !realImage }, () => {
  const image = realImage!;
  const root = mkdtempSync(path.join(os.tmpdir(), 'crewos-edl-v2-long-'));
  const inputs = path.join(root, 'inputs');
  const outputs = path.join(root, 'outputs');
  try {
    mkdirSync(inputs);
    mkdirSync(outputs);
    chmodSync(root, 0o755);
    chmodSync(inputs, 0o777);
    chmodSync(outputs, 0o777);
    assert.match(execFileSync('docker', ['info', '--format', '{{json .SecurityOptions}}'], { encoding: 'utf8' }), /rootless/);
    const generate = (args: string[]) => execFileSync('docker', [
      'run', '--rm', '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL',
      '--security-opt=no-new-privileges:true', '--user=65534:65534',
      '--mount', `type=bind,source=${inputs},target=/inputs`, image, 'ffmpeg',
      '-y', '-hide_banner', '-loglevel', 'error', '-threads', '2', ...args,
    ], { timeout: 240_000, encoding: 'utf8' });
    generate(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=5.2', '-c:a', 'libmp3lame', '/inputs/voice.mp3']);
    generate(['-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30:duration=5.2', '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-threads', '2', '-pix_fmt', 'yuv420p', '/inputs/wide.mp4']);
    generate(['-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30:duration=5.2', '-vf', 'hue=h=80', '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-threads', '2', '-pix_fmt', 'yuv420p', '/inputs/detail.mp4']);
    const audioSegments = Array.from({ length: 20 }, (_, index) => ({
      sourceId: 'voice', sourceInSec: index / 10, sourceOutSec: 3 + index / 10,
      outputInSec: index * 3, outputOutSec: (index + 1) * 3,
    }));
    const videoSegments = Array.from({ length: 20 }, (_, index) => ({
      sourceId: index % 2 ? 'detail' : 'wide', sourceInSec: 0, sourceOutSec: 3,
      outputInSec: index * 3, outputOutSec: (index + 1) * 3,
      ...(index % 2 ? { fit: 'crop', crop: { x: 656, y: 0, w: 608, h: 1080 } } : {
        panZoom: { startRect: { x: 0, y: 0, w: 1920, h: 1080 }, endRect: { x: 192, y: 108, w: 1536, h: 864 } },
      }),
      ...(index > 0 ? { transition: { type: index % 2 ? 'dissolve' : 'slide-left', durationFrames: 6 } } : {}),
      ...(index % 2 ? { grade: 'warm' } : {}),
    }));
    const plan = validateEditPlanV2(v2({
      sources: [
        { id: 'voice', path: 'voice.mp3', kind: 'audio', durationSec: 5.2, privacy: PRIVACY },
        { id: 'wide', path: 'wide.mp4', kind: 'video', durationSec: 5.2, width: 1920, height: 1080, privacy: PRIVACY },
        { id: 'detail', path: 'detail.mp4', kind: 'video', durationSec: 5.2, width: 1920, height: 1080, privacy: PRIVACY },
      ],
      audioTrack: { segments: audioSegments }, videoTracks: [{ segments: videoSegments }],
      subtitles: Array.from({ length: 20 }, (_, index) => ({
        text: `第${index + 1}段中文画面`, startSec: index * 3, endSec: (index + 1) * 3,
        style: 'subtitle-white', box: { x: 120, y: 1200, w: 840, h: 180 }, fontSize: 56,
      })),
      hooks: [{ text: '一张图变立体', startSec: 0, endSec: 2,
        style: 'hook-yellow', box: { x: 120, y: 300, w: 840, h: 160 }, fontSize: 72 }],
    }));
    const probe = renderRootless(plan, image, inputs, outputs);
    const video = probe.streams.find((stream) => stream.codec_type === 'video');
    const audio = probe.streams.find((stream) => stream.codec_type === 'audio');
    assert.equal(video?.nb_frames, '1800');
    assert.equal(video?.width, 1080);
    assert.equal(video?.height, 1920);
    assert.equal(video?.r_frame_rate, '30/1');
    assert.equal(video?.codec_name, 'h264');
    assert.equal(audio?.codec_name, 'aac');
    assert.ok(Math.abs(Number(video?.duration) - 60) <= 1 / 30 + 0.002);
    assert.ok(Math.abs(Number(audio?.duration) - 60) <= 1 / 30 + 0.002);
    assert.ok(Math.abs(Number(video?.duration) - Number(audio?.duration)) <= 1 / 30 + 0.002);
    const black = spawnSync('docker', buildMediaSandboxDockerArgs({
      image, inputsDir: inputs, outputsDir: outputs, outputsReadOnly: true,
      commandArgs: ['ffmpeg', '-hide_banner', '-nostdin', '-i', '/outputs/final-video.mp4', '-vf', 'blackdetect=d=0.1:pix_th=0.1', '-an', '-f', 'null', '-'],
    }), { timeout: 240_000, encoding: 'utf8' });
    assert.equal(black.status, 0, black.stderr);
    assert.doesNotMatch(black.stderr, /black_start:/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
