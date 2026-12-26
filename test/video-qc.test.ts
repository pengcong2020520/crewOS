import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import type { EdlV2MaskRef } from '../apps/server/src/media/edl-schema.js';
import type { AsrTranscriber } from '../apps/server/src/media/asr-client.js';
import { buildMediaSandboxDockerArgs, compileFfmpegArgs, MEDIA_OUTPUT } from '../apps/server/src/media/render-edl.js';
import {
  fadeBlackIntervals, finalizeVideoQcReport, inspectOpaqueRgb, measureSeamPcm, parseDetectIntervals, parseEbur128,
  parseLoudnormPass1, runVideoQc, VIDEO_QC_GATE_IDS, type VideoQcGate, type VideoQcGateId,
} from '../apps/server/src/media/video-qc.js';

const IMAGE = process.env.CREWOS_VIDEO_QC_CONTAINER_IMAGE;
const SHARED_ROOT = process.env.CREWOS_VIDEO_QC_SHARED_ROOT;
const DOCKER = process.env.CREWOS_VIDEO_QC_DOCKER_BIN ?? 'docker';

function checksum(bytes: Buffer | string): string { return createHash('sha256').update(bytes).digest('hex'); }
function verdict(gates: VideoQcGate[], requiredGates: VideoQcGateId[] = [...VIDEO_QC_GATE_IDS]) {
  return finalizeVideoQcReport({ schemaVersion: 1, requiredGates, gates, mastering: { verdict: 'PASS' },
    reviewArtifacts: 'PASS', toolVersions: { ffmpeg: 'ffmpeg version test', ffprobe: 'ffprobe version test' },
    imageDigest: `sha256:${'a'.repeat(64)}`, inputSha256: 'b'.repeat(64), artifacts: [] });
}
function gates(): VideoQcGate[] {
  return VIDEO_QC_GATE_IDS.map((id) => ({ id, threshold: {}, rawValue: {}, verdict: 'PASS', timecodes: [], exceptions: [] }));
}

test('versioned report requires an explicit set of passing gates', () => {
  assert.equal(verdict(gates()).verdict, 'PASS');
  const missing = gates().filter((item) => item.id !== 'transcript');
  assert.equal(verdict(missing).verdict, 'BLOCK');
  for (const failed of ['FAIL', 'NOT_RUN'] as const) {
    const changed = gates();
    changed.find((item) => item.id === 'privacy')!.verdict = failed;
    assert.equal(verdict(changed).verdict, 'BLOCK');
  }
  assert.throws(() => verdict(gates(), []), /VIDEO_QC_REQUIRED_GATES/);
  assert.throws(() => verdict(gates(), ['spec', 'spec']), /VIDEO_QC_REQUIRED_GATES/);
  const missingTranscript = gates();
  missingTranscript.find((item) => item.id === 'transcript')!.verdict = 'NOT_RUN';
  assert.throws(() => verdict(missingTranscript, ['spec']), /VIDEO_QC_REQUIRED_GATES/);
  assert.throws(() => verdict([...gates(), gates()[0]!]), /VIDEO_QC_DUPLICATE_GATE/);
});

test('delivery API rejects a diagnostic subset before a missing transcriber could pass', async () => {
  await assert.rejects(runVideoQc({ editPlan: plan(3), hostInputsDir: '/unused', hostOutputsDir: '/unused',
    inputName: 'cut.mp4', image: `crewos/media-ffmpeg@sha256:${'a'.repeat(64)}`,
    requiredGates: ['spec'], subtitlePolicy: 'none' }), /VIDEO_QC_REQUIRED_GATES/);
});

function approvedBinding(expected?: EdlV2MaskRef) {
  const copy = expected && { ...expected };
  return { verifyApproved(value: Readonly<EdlV2MaskRef>) {
    return !!copy && copy.sourceSha256 === value.sourceSha256 && copy.derivativeSha256 === value.derivativeSha256
      && copy.manifestSha256 === value.manifestSha256 && copy.qcSha256 === value.qcSha256;
  } };
}

test('masked cut needs a separate owner approval matching all four digests before any I/O', async () => {
  const binding: EdlV2MaskRef = { sourceSha256: 'a'.repeat(64), derivativeSha256: 'b'.repeat(64),
    manifestSha256: 'c'.repeat(64), qcSha256: 'd'.repeat(64) };
  const editPlan = plan(3);
  (editPlan.sources[1] as Record<string, unknown>).privacy = { requiresMask: true, mask: binding };
  const options = { editPlan, hostInputsDir: '/unused', hostOutputsDir: '/unused', inputName: 'cut.mp4',
    image: 'crewos/media-ffmpeg@sha256:' + 'a'.repeat(64), requiredGates: VIDEO_QC_GATE_IDS, subtitlePolicy: 'none' as const,
    maskEvidence: { moving: { manifestPath: '/unused', qcPath: '/unused', ownerReviewStatus: 'APPROVED' as const } } };
  await assert.rejects(runVideoQc(options), /VIDEO_QC_MASK_OWNER_REVIEW/);
  await assert.rejects(runVideoQc({ ...options, approvalVerifier: approvedBinding() }), /VIDEO_QC_MASK_OWNER_REVIEW/);
  for (const key of Object.keys(binding)) {
    const approvalVerifier = approvedBinding({ ...binding, [key]: 'f'.repeat(64) });
    await assert.rejects(runVideoQc({ ...options, approvalVerifier }), /VIDEO_QC_MASK_OWNER_REVIEW/);
  }
  const approved = approvedBinding(binding);
  await assert.rejects(runVideoQc({ ...options, approvalVerifier: approved }), /ENOENT|VIDEO_QC_DIR/);
});

test('fade black exception is bounded to the declared C5 transition frames', () => {
  const edit = plan(3, { videoTracks: [{ segments: [
    { sourceId: 'moving', sourceInSec: 0, sourceOutSec: 1.5, outputInSec: 0, outputOutSec: 1.5 },
    { sourceId: 'moving', sourceInSec: 1.5, sourceOutSec: 3, outputInSec: 1.5, outputOutSec: 3,
      transition: { type: 'fade-through-black', durationFrames: 30 } },
  ] }] });
  assert.deepEqual(fadeBlackIntervals(edit as never), [{ startSec: 1, endSec: 2, reason: 'EDL_FADE_THROUGH_BLACK' }]);
});

test('loudnorm and ebur128 keep the actual first and final measurements', () => {
  const pass1 = parseLoudnormPass1('noise\n{\n "input_i" : "-24.10",\n "input_tp" : "-8.20",\n "input_lra" : "0.00",\n "input_thresh" : "-34.10",\n "output_i" : "-14.00",\n "target_offset" : "0.01"\n}\n');
  assert.deepEqual(pass1, { inputI: -24.1, inputLra: 0, inputTp: -8.2, inputThresh: -34.1, targetOffset: 0.01 });
  assert.deepEqual(parseEbur128('Summary:\n  Integrated loudness:\n    I:         -14.1 LUFS\n  True peak:\n    Peak:       -2.3 dBFS\n'),
    { integratedLufs: -14.1, truePeakDbtp: -2.3 });
  assert.throws(() => parseEbur128('I: -14 LUFS\nPeak: -2 dBFS'), /VIDEO_QC_EBUR128_PARSE/);
});

test('detector intervals preserve source timecodes and open-ended intervals', () => {
  assert.deepEqual(parseDetectIntervals('black_start:1.2 black_end:1.5 black_duration:0.3', 'black', 3),
    [{ startSec: 1.2, endSec: 1.5, durationSec: 0.3 }]);
  assert.deepEqual(parseDetectIntervals('black_start:2.4', 'black', 3),
    [{ startSec: 2.4, endSec: 3, durationSec: 0.6000000000000001 }]);
  assert.deepEqual(parseDetectIntervals('freeze_start: 2.0\n', 'freeze', 3),
    [{ startSec: 2, endSec: 3, durationSec: 1 }]);
  assert.deepEqual(parseDetectIntervals('silence_start: 1.0\nsilence_end: 1.7 | silence_duration: 0.7', 'silence', 3),
    [{ startSec: 1, endSec: 1.7, durationSec: 0.7 }]);
});

test('waveform step and opaque pixel tests detect their local faults', () => {
  const pcm = Buffer.alloc(4800 * 4);
  for (let index = 0; index < 4800; index += 1) pcm.writeFloatLE(0.1 * Math.sin(index / 20), index * 4);
  const clean = measureSeamPcm(pcm, 1, 0.95);
  assert.equal(clean.click, false);
  pcm.writeFloatLE(0.95, 2400 * 4);
  const click = measureSeamPcm(pcm, 1, 0.95);
  assert.equal(click.click, true);
  assert.ok(click.stepTimeSec >= 0.995 && click.stepTimeSec <= 1.005);
  const frame = Buffer.alloc(8 * 8 * 3);
  assert.deepEqual(inspectOpaqueRgb(frame, 8, 8, { x: 2, y: 2, width: 2, height: 2 }),
    { maxChannel: 0, pixelsChecked: 4 });
  frame[(2 * 8 + 2) * 3] = 90;
  assert.equal(inspectOpaqueRgb(frame, 8, 8, { x: 2, y: 2, width: 2, height: 2 }).maxChannel, 90);
});

test('QC keeps source directories private and publishes only the report when mastering fails', async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'crewos-qc-private-')));
  const inputs = path.join(root, 'inputs');
  const outputs = path.join(root, 'outputs');
  try {
    mkdirSync(inputs); mkdirSync(outputs);
    chmodSync(inputs, 0o700); chmodSync(outputs, 0o750);
    writeFileSync(path.join(inputs, 'cut.mp4'), 'synthetic cut');
    writeFileSync(path.join(inputs, 'private-draft.txt'), 'do not mount');
    const seen: Array<{ root: string; files: string[]; modes: number[]; input: string }> = [];
    const report = await runVideoQc({
      editPlan: plan(3), hostInputsDir: inputs, hostOutputsDir: outputs, inputName: 'cut.mp4',
      image: 'crewos/media-ffmpeg@sha256:' + 'a'.repeat(64), requiredGates: VIDEO_QC_GATE_IDS,
      subtitlePolicy: 'none', async execFileImpl(_file, args) {
        const mount = (target: string) => args.find(a => a.includes('target=/' + target))!.split('source=')[1]!.split(',')[0]!;
        const src = mount('inputs'), out = mount('outputs');
        seen.push({ root: path.dirname(out), input: src, files: readdirSync(src),
          modes: [inputs, outputs, path.dirname(out)].map(p => statSync(p).mode & 0o777) });
        throw new Error('QC_FAKE_FFMPEG_FAILED');
      },
    });
    assert.equal(report.verdict, 'BLOCK');
    assert.equal(report.mastering.verdict, 'FAIL');
    assert.ok(seen.length >= 4);
    for (const call of seen) {
      assert.deepEqual(call.files, ['cut.mp4']);
      assert.equal(call.root, path.dirname(call.input));
      assert.equal(existsSync(call.root), false);
      if (process.platform !== 'win32') assert.deepEqual(call.modes, [0o700, 0o750, 0o700]);
    }
    assert.deepEqual(readdirSync(outputs), ['video-qc-v1.json']);
    assert.deepEqual(JSON.parse(readFileSync(path.join(outputs, 'video-qc-v1.json'), 'utf8')), report);
    assert.equal(readFileSync(path.join(inputs, 'private-draft.txt'), 'utf8'), 'do not mount');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function fakeTranscriber(text: string): AsrTranscriber {
  return { async transcribe(input) {
    assert.match(input.filePath, /qc-asr\.wav$/);
    assert.equal(input.mimeType, 'audio/wav');
    assert.ok(readFileSync(input.filePath).length > 44);
    return { plainText: text, segments: [], srt: '' };
  } };
}
function plan(durationSec: number, patch: Record<string, unknown> = {}) {
  return {
    schemaVersion: 2,
    sources: [
      { id: 'voice', path: 'voice.wav', kind: 'audio', durationSec, privacy: { requiresMask: false } },
      { id: 'moving', path: 'moving.mp4', kind: 'video', durationSec, width: 1080, height: 1920, privacy: { requiresMask: false } },
    ],
    audioTrack: { segments: [{ sourceId: 'voice', sourceInSec: 0, sourceOutSec: durationSec, outputInSec: 0, outputOutSec: durationSec }] },
    videoTracks: [{ segments: [{ sourceId: 'moving', sourceInSec: 0, sourceOutSec: durationSec,
      outputInSec: 0, outputOutSec: durationSec }] }],
    ...patch,
  };
}
function generate(image: string, generationDir: string, inputsDir: string, videoFilter: string, audioFilter: string,
  settings: { durationSec?: number; audioDurationSec?: number; width?: number; height?: number; fps?: number; faststart?: boolean } = {}): void {
  const { durationSec = 3, audioDurationSec = durationSec, width = 1080, height = 1920, fps = 30, faststart = true } = settings;
  const args = ['ffmpeg', '-y', '-hide_banner', '-nostdin', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `testsrc2=s=${width}x${height}:r=${fps}:d=${durationSec}`,
    '-f', 'lavfi', '-i', `sine=frequency=330:sample_rate=48000:duration=${audioDurationSec}`,
    '-filter_complex', `[0:v]${videoFilter}[v];[1:a]${audioFilter}[a]`,
    '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '38',
    '-pix_fmt', 'yuv420p', '-r', String(fps), '-c:a', 'aac', '-b:a', '128k', '-ar', '48000',
    ...(faststart ? ['-movflags', '+faststart'] : []), '/outputs/cut.mp4'];
  execFileSync(DOCKER, buildMediaSandboxDockerArgs({ image, inputsDir: generationDir, outputsDir: inputsDir, commandArgs: args }),
    { timeout: 360_000, stdio: 'pipe' });
}

function renderFixture(image: string, fixturePlan: ReturnType<typeof plan>, inputsDir: string, renderDir: string,
  maskEvidence?: Record<string, { manifestPath: string; qcPath: string; ownerReviewStatus: 'APPROVED' }>): void {
  renameSync(path.join(inputsDir, 'cut.mp4'), path.join(inputsDir, 'moving.mp4'));
  (fixturePlan.sources[0] as Record<string, unknown>).path = 'moving.mp4';
  mkdirSync(renderDir, { mode: 0o777 }); chmodSync(renderDir, 0o777);
  const stageDir = path.join(renderDir, '.edl-v2-stage');
  mkdirSync(stageDir, { mode: 0o777 }); chmodSync(stageDir, 0o777);
  const approved = (fixturePlan.sources[1]?.privacy as { mask?: EdlV2MaskRef }).mask;
  const v2MaskEvidence = { hostInputsDir: inputsDir, records: maskEvidence ?? {}, approvalVerifier: approvedBinding(approved) };
  const compiled = compileFfmpegArgs(fixturePlan as never, { inputsDir: '/inputs', outputsDir: '/outputs',
    stageDir: '/outputs/.edl-v2-stage', v2MaskEvidence });
  for (const args of compiled.stageArgs ?? []) execFileSync(DOCKER, buildMediaSandboxDockerArgs({ image,
    inputsDir, outputsDir: renderDir, commandArgs: ['ffmpeg', ...args] }), { timeout: 360_000, stdio: 'pipe' });
  for (const manifest of compiled.manifestFiles ?? []) writeFileSync(path.join(stageDir, path.basename(manifest.path)), manifest.contents);
  execFileSync(DOCKER, buildMediaSandboxDockerArgs({ image, inputsDir, outputsDir: renderDir,
    commandArgs: ['ffmpeg', ...compiled.renderArgs] }), { timeout: 360_000, stdio: 'pipe' });
  copyFileSync(path.join(renderDir, MEDIA_OUTPUT.video), path.join(inputsDir, 'cut.mp4'));
}

test('rootless Lima synthetic cut and fault fixtures exercise every QC gate', { skip: !IMAGE || !SHARED_ROOT }, async () => {
  const root = mkdtempSync(path.join(SHARED_ROOT!, 'video-qc-'));
  chmodSync(root, 0o700);
  const generationDir = path.join(root, 'generation');
  mkdirSync(generationDir, { mode: 0o755 });
  try {
    const splitAudio = { audioTrack: { segments: [
      { sourceId: 'voice', sourceInSec: 0, sourceOutSec: 1.5, outputInSec: 0, outputOutSec: 1.5 },
      { sourceId: 'voice', sourceInSec: 1.5, sourceOutSec: 3, outputInSec: 1.5, outputOutSec: 3 },
    ] } };
    const splitVideo = (type: 'dissolve' | 'fade-through-black' | 'slide-left') => ({ videoTracks: [{ segments: [
      { sourceId: 'moving', sourceInSec: 0, sourceOutSec: 1.5, outputInSec: 0, outputOutSec: 1.5 },
      { sourceId: 'moving', sourceInSec: 1.5, sourceOutSec: 3, outputInSec: 1.5, outputOutSec: 3,
        transition: { type, durationFrames: 30 } },
    ] }] });
    const cases: Array<{ name: string; video: string; audio: string; expected?: VideoQcGateId;
      settings?: { audioDurationSec?: number; width?: number; height?: number; fps?: number; faststart?: boolean };
      patch?: Record<string, unknown>; transcriber?: AsrTranscriber; noTranscriber?: boolean;
      mask?: 'covered' | 'uncovered'; renderPlan?: boolean; leakFrame?: number; postRenderBlackFrames?: [number, number];
      preMaster?: 'loud' | 'quiet'; breakMastering?: boolean; breakFaststart?: boolean;
      subtitlePolicy?: 'none' | 'required'; subtitleBoxes?: Array<{ x: number; y: number; w: number; h: number }> }> = [
      { name: 'clean', video: 'null', audio: 'anull' },
      { name: 'wrong-resolution', video: 'null', audio: 'anull', expected: 'spec', settings: { width: 720, height: 1280 } },
      { name: 'wrong-fps', video: 'null', audio: 'anull', expected: 'spec', settings: { fps: 25 } },
      { name: 'moov-at-end-before-master', video: 'null', audio: 'anull', settings: { faststart: false } },
      { name: 'broken-faststart', video: 'null', audio: 'anull', expected: 'spec', breakFaststart: true },
      { name: 'av-mismatch', video: 'null', audio: 'anull', expected: 'av_sync', settings: { audioDurationSec: 2.9 } },
      { name: 'quiet-before-master', video: 'null', audio: 'volume=0.1', preMaster: 'quiet' },
      { name: 'loud-before-master', video: 'null', audio: 'volume=5', preMaster: 'loud' },
      { name: 'broken-mastering', video: 'null', audio: 'anull', expected: 'loudness', breakMastering: true },
      { name: 'black-gap', video: 'drawbox=x=0:y=0:w=iw:h=ih:c=black:t=fill:enable=between(t\\,1.0\\,1.35)', audio: 'anull', expected: 'black' },
      { name: 'fade-through-black', video: 'null', audio: 'anull', patch: splitVideo('fade-through-black'), renderPlan: true },
      { name: 'fade-black-plus-gap', video: 'drawbox=x=0:y=0:w=iw:h=ih:c=black:t=fill:enable=between(t\\,2.25\\,2.55)',
        audio: 'anull', patch: splitVideo('fade-through-black'), renderPlan: true, expected: 'black' },
      { name: 'fade-black-before-edge', video: 'null', audio: 'anull', patch: splitVideo('fade-through-black'),
        renderPlan: true, postRenderBlackFrames: [29, 33], expected: 'black' },
      { name: 'fade-black-after-edge', video: 'null', audio: 'anull', patch: splitVideo('fade-through-black'),
        renderPlan: true, postRenderBlackFrames: [57, 61], expected: 'black' },
      { name: 'freeze', video: 'trim=duration=2.2,tpad=stop_mode=clone:stop_duration=0.8', audio: 'anull', expected: 'freeze' },
      { name: 'intentional-hold', video: 'trim=duration=2.2,tpad=stop_mode=clone:stop_duration=0.8', audio: 'anull',
        patch: { videoTracks: [{ segments: [{ sourceId: 'moving', sourceInSec: 0, sourceOutSec: 2.2,
          outputInSec: 0, outputOutSec: 2.2 }] }], videoHolds: [{ outputInSec: 2.2, outputOutSec: 3 }] } },
      { name: 'silence', video: 'null', audio: 'volume=0:enable=between(t\\,1.0\\,1.7)', expected: 'silence' },
      { name: 'seam-click', video: 'null', audio: 'aeval=val(0)+0.8*between(t\\,1.5\\,1.503),aformat=channel_layouts=mono',
        patch: splitAudio, expected: 'seam' },
      { name: 'mask-covered', video: 'drawbox=x=88:y=88:w=224:h=224:c=black:t=fill', audio: 'anull', mask: 'covered' },
      { name: 'mask-uncovered', video: 'null', audio: 'anull', mask: 'uncovered', expected: 'privacy' },
      { name: 'mask-frame-40-leak', video: 'drawbox=x=88:y=88:w=224:h=224:c=black:t=fill', audio: 'anull',
        mask: 'covered', leakFrame: 40, expected: 'privacy' },
      { name: 'mask-pan-zoom', video: 'drawbox=x=88:y=88:w=224:h=224:c=black:t=fill', audio: 'anull',
        mask: 'covered', patch: { videoTracks: [{ segments: [{ sourceId: 'moving', sourceInSec: 0, sourceOutSec: 3,
          outputInSec: 0, outputOutSec: 3, fit: 'crop', crop: { x: 0, y: 0, w: 540, h: 960 },
          panZoom: { startRect: { x: 0, y: 0, w: 540, h: 960 }, endRect: { x: 100, y: 100, w: 540, h: 960 }, easing: 'linear' } }] }] } },
      { name: 'mask-blur-pad-pan-zoom', video: 'drawbox=x=88:y=88:w=224:h=224:c=black:t=fill', audio: 'anull',
        mask: 'covered', settings: { width: 1920, height: 1080 }, patch: {
          sources: [{ ...plan(3).sources[0] }, { ...plan(3).sources[1], width: 1920, height: 1080 }],
          videoTracks: [{ segments: [{ sourceId: 'moving', sourceInSec: 0, sourceOutSec: 3,
            outputInSec: 0, outputOutSec: 3, fit: 'blur-pad',
            panZoom: { startRect: { x: 0, y: 0, w: 1600, h: 900 }, endRect: { x: 320, y: 180, w: 1600, h: 900 }, easing: 'ease-in-out' } }] }],
        } },
      { name: 'mask-hold', video: 'drawbox=x=88:y=88:w=224:h=224:c=black:t=fill', audio: 'anull',
        mask: 'covered', patch: { videoTracks: [{ segments: [{ sourceId: 'moving', sourceInSec: 0, sourceOutSec: 2.2,
          outputInSec: 0, outputOutSec: 2.2 }] }], videoHolds: [{ outputInSec: 2.2, outputOutSec: 3 }] } },
      ...(['dissolve', 'fade-through-black', 'slide-left'] as const).map((type) => ({
        name: `mask-${type}`, video: 'drawbox=x=88:y=88:w=224:h=224:c=black:t=fill', audio: 'anull',
        mask: 'covered' as const, patch: splitVideo(type),
      })),
      { name: 'overlay', video: 'null', audio: 'anull', expected: 'overlay', patch: {
        sources: [...plan(3).sources, { id: 'logo', path: 'logo.png', kind: 'image', width: 100, height: 100, privacy: { requiresMask: false } }],
        overlays: [{ sourceId: 'logo', outputInSec: 1, outputOutSec: 2, box: { x: 0, y: 0, w: 100, h: 100 } }],
      } },
      { name: 'safe-subtitle-box', video: 'null', audio: 'anull', subtitlePolicy: 'required',
        subtitleBoxes: [{ x: 100, y: 300, w: 500, h: 100 }] },
      { name: 'unsafe-subtitle-box', video: 'null', audio: 'anull', subtitlePolicy: 'required',
        subtitleBoxes: [{ x: 20, y: 300, w: 500, h: 100 }], expected: 'overlay' },
      { name: 'missing-subtitle-box', video: 'null', audio: 'anull', subtitlePolicy: 'required', expected: 'overlay' },
      { name: 'swallowed-word', video: 'null', audio: 'anull', expected: 'transcript', transcriber: fakeTranscriber('hello') },
      { name: 'missing-transcriber', video: 'null', audio: 'anull', expected: 'transcript', noTranscriber: true },
    ];
    for (const fixture of cases) {
      if (process.env.CREWOS_VIDEO_QC_CASE && fixture.name !== process.env.CREWOS_VIDEO_QC_CASE) continue;
      const fixtureRoot = path.join(root, fixture.name);
      const inputsDir = path.join(fixtureRoot, 'inputs');
      const outputsDir = path.join(fixtureRoot, 'outputs');
      mkdirSync(fixtureRoot, { mode: 0o755 }); mkdirSync(inputsDir, { mode: 0o777 }); mkdirSync(outputsDir, { mode: 0o777 });
      chmodSync(inputsDir, 0o777); chmodSync(outputsDir, 0o777);
      generate(IMAGE!, generationDir, inputsDir, fixture.video, fixture.audio, fixture.settings);
      const fixturePlan = plan(3, fixture.patch);
      let maskEvidence: Record<string, { manifestPath: string; qcPath: string; ownerReviewStatus: 'APPROVED' }> | undefined;
      if (fixture.mask) {
        const derivativeSha256 = checksum(readFileSync(path.join(inputsDir, 'cut.mp4')));
        const sourceSha256 = 'a'.repeat(64);
        const manifest = `${JSON.stringify({ schemaVersion: 1, sourceSha256, mask: 'opaque-black',
          probe: { width: fixture.settings?.width ?? 1080, height: fixture.settings?.height ?? 1920,
            durationSec: 3, frameCount: 90, frameRateNum: 30,
            frameRateDen: 1, constantFrameRate: true, displayRotationDeg: 0 },
          paddingPx: 12, confidenceThreshold: 1, segments: [{ startFrame: 0, endFrame: 89,
            startSec: 0, endSec: 3, sourceRect: { x: 100, y: 100, width: 200, height: 200 },
            confidence: 1, reason: 'browser-avatar', source: 'fixed-geometry' }] })}\n`;
        const qc = `${JSON.stringify({ schemaVersion: 1, status: 'PASS', derivativeSha256, framesChecked: 90, ocrRegionsChecked: 1, ocrProviderId: 'fixture' })}\n`;
        const manifestPath = path.join(fixtureRoot, 'mask-manifest-v1.json');
        const qcPath = path.join(fixtureRoot, 'mask-qc-v1.json');
        writeFileSync(manifestPath, manifest); writeFileSync(qcPath, qc);
        (fixturePlan.sources[1] as Record<string, unknown>).privacy = { requiresMask: true, mask: {
          sourceSha256, derivativeSha256, manifestSha256: checksum(manifest), qcSha256: checksum(qc),
        } };
        maskEvidence = { moving: { manifestPath, qcPath, ownerReviewStatus: 'APPROVED' } };
      }
      if (fixture.mask || fixture.renderPlan) {
        const renderDir = path.join(fixtureRoot, 'rendered');
        renderFixture(IMAGE!, fixturePlan, inputsDir, renderDir, maskEvidence);
        if (fixture.leakFrame !== undefined || fixture.postRenderBlackFrames) {
          const videoFilter = fixture.leakFrame !== undefined
            ? `drawbox=x=100:y=100:w=200:h=200:c=white:t=fill:enable=eq(n\\,${fixture.leakFrame})`
            : `drawbox=x=0:y=0:w=iw:h=ih:c=black:t=fill:enable=between(n\\,${fixture.postRenderBlackFrames![0]}\\,${fixture.postRenderBlackFrames![1]})`;
          execFileSync(DOCKER, buildMediaSandboxDockerArgs({ image: IMAGE!, inputsDir, outputsDir: renderDir,
            commandArgs: ['ffmpeg', '-y', '-hide_banner', '-nostdin', '-loglevel', 'error', '-i', '/inputs/cut.mp4',
              '-vf', videoFilter,
              '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p',
              '-c:a', 'copy', '-movflags', '+faststart', '/outputs/tampered.mp4'] }),
          { timeout: 360_000, stdio: 'pipe' });
          copyFileSync(path.join(renderDir, 'tampered.mp4'), path.join(inputsDir, 'cut.mp4'));
          if (fixture.name === 'mask-frame-40-leak') {
            const measured = [39, 40, 41].map((frame) => {
              const pixels = execFileSync(DOCKER, buildMediaSandboxDockerArgs({ image: IMAGE!, inputsDir,
                outputsDir: renderDir, outputsReadOnly: true, commandArgs: ['ffmpeg', '-hide_banner', '-loglevel', 'error',
                  '-nostdin', '-i', '/inputs/cut.mp4', '-vf', `select=eq(n\\,${frame})`, '-frames:v', '1',
                  '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'] }), { timeout: 360_000, maxBuffer: 8 * 1024 * 1024 });
              return inspectOpaqueRgb(pixels, 1080, 1920, { x: 150, y: 150, width: 20, height: 20 }).maxChannel;
            });
            assert.ok(measured[0]! <= 12 && measured[1]! >= 200 && measured[2]! <= 12,
              `frame-40 fixture pixels: ${measured.join(',')}`);
          }
        }
      }
      const report = await runVideoQc({ editPlan: fixturePlan, hostInputsDir: inputsDir, hostOutputsDir: outputsDir,
        inputName: 'cut.mp4', image: IMAGE!, requiredGates: VIDEO_QC_GATE_IDS,
        subtitlePolicy: fixture.subtitlePolicy ?? 'none', ...(fixture.subtitleBoxes ? { subtitleBoxes: fixture.subtitleBoxes } : {}),
        dockerBin: DOCKER, expectedNarration: { text: 'hello world', segments: [{ startSec: 0, endSec: 3, text: 'hello world' }] },
        ...(!fixture.noTranscriber ? { transcriber: fixture.transcriber ?? fakeTranscriber('hello world') } : {}),
        ...(maskEvidence ? { maskEvidence, approvalVerifier: approvedBinding(
          (fixturePlan.sources[1]?.privacy as { mask?: EdlV2MaskRef }).mask) } : {}),
        ...(fixture.breakMastering || fixture.breakFaststart ? { execFileImpl: async (file: string, args: readonly string[], execOptions: { timeout: number; maxBuffer: number }) => {
          const altered = [...args];
          const filterIndex = altered.findIndex((arg) => arg.startsWith('loudnorm=') && arg.includes('measured_I='));
          if (filterIndex >= 0 && fixture.breakMastering) altered[filterIndex] = 'anull,aresample=48000,apad=whole_dur=3,atrim=end_sample=144000,asetpts=N/(48000*TB)';
          if (filterIndex >= 0 && fixture.breakFaststart) {
            const flagIndex = altered.indexOf('-movflags');
            if (flagIndex >= 0) altered.splice(flagIndex, 2);
          }
          const result = spawnSync(file, altered, { encoding: 'buffer', timeout: execOptions.timeout, maxBuffer: execOptions.maxBuffer });
          if (result.error || result.status !== 0) throw new Error('VIDEO_QC_TEST_EXEC');
          return { stdout: result.stdout ?? Buffer.alloc(0), stderr: result.stderr ?? Buffer.alloc(0) };
        } } : {}) });
      const faults = report.gates.filter((item) => item.verdict !== 'PASS').map((item) => item.id);
      assert.deepEqual(faults, fixture.expected ? [fixture.expected] : [], `${fixture.name}: ${JSON.stringify(report.gates)}`);
      assert.equal(report.verdict, fixture.expected ? 'BLOCK' : 'PASS');
      assert.equal(report.mastering.verdict, 'PASS');
      assert.ok(report.mastering.pass1);
      if (fixture.preMaster === 'quiet') assert.ok(report.mastering.pass1.inputI < -25);
      if (fixture.preMaster === 'loud') assert.ok(report.mastering.pass1.inputI > -15);
      if (fixture.mask === 'covered' && fixture.leakFrame === undefined) {
        const privacy = report.gates.find((item) => item.id === 'privacy');
        assert.equal(privacy?.rawValue.framesChecked, 90);
        assert.ok((privacy?.rawValue.samples as unknown[]).length > 0);
      }
      if (fixture.leakFrame !== undefined) assert.ok((report.gates.find((item) => item.id === 'privacy')?.rawValue.mismatchFrames as number[]).includes(fixture.leakFrame));
      if (fixture.name === 'fade-through-black') assert.ok((report.gates.find((item) => item.id === 'black')?.exceptions.length ?? 0) > 0);
      if (fixture.name === 'fade-black-plus-gap') assert.ok(report.gates.find((item) => item.id === 'black')?.timecodes.some((time) => time.startSec > 2));
      if (fixture.name === 'fade-black-before-edge') assert.ok(report.gates.find((item) => item.id === 'black')?.timecodes.some((time) => time.startSec < 1));
      if (fixture.name === 'fade-black-after-edge') assert.ok(report.gates.find((item) => item.id === 'black')?.timecodes.some((time) => time.endSec > 2));
      if (fixture.name === 'intentional-hold') assert.ok((report.gates.find((item) => item.id === 'freeze')?.exceptions.length ?? 0) > 0);
      if (fixture.noTranscriber) assert.equal(report.gates.find((item) => item.id === 'transcript')?.verdict, 'NOT_RUN');
      if (fixture.name === 'missing-subtitle-box') assert.equal(report.gates.find((item) => item.id === 'overlay')?.verdict, 'NOT_RUN');
      assert.equal(report.inputSha256, checksum(readFileSync(path.join(inputsDir, 'cut.mp4'))));
      assert.equal(report.outputSha256, checksum(readFileSync(path.join(outputsDir, 'final-mastered.mp4'))));
      for (const artifact of report.artifacts) assert.equal(artifact.sha256, checksum(readFileSync(path.join(outputsDir, artifact.name))));
      assert.equal(report.artifacts.some((item) => item.name === 'qc-asr.wav'), false);
      assert.equal(existsSync(path.join(outputsDir, 'qc-asr.wav')), false);
      assert.ok(report.artifacts.some((item) => item.name === 'contact-sheet.jpg'));
      assert.doesNotMatch(readFileSync(path.join(outputsDir, 'video-qc-v1.json'), 'utf8'), /"\/(?:Users|home|tmp)\//);
      assert.equal(statSync(path.join(outputsDir, 'final-mastered.mp4')).mode & 0o777, 0o600);
      const check = path.join(fixtureRoot, 'independent-probe');
      if (fixture.name === 'clean' || fixture.name === 'seam-click') {
        mkdirSync(check); chmodSync(check, 0o755);
        const name = fixture.name === 'clean' ? 'final-mastered.mp4' : 'seam-0000.jpg';
        const copy = path.join(check, name);
        copyFileSync(path.join(outputsDir, name), copy);
        chmodSync(copy, 0o644);
      }
      if (fixture.name === 'clean') {
        const hashStream = (file: string) => execFileSync(DOCKER, buildMediaSandboxDockerArgs({ image: IMAGE!, inputsDir,
          outputsDir: check, outputsReadOnly: true, commandArgs: ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-i', file,
            '-map', '0:v:0', '-c', 'copy', '-f', 'hash', '-'] }), { encoding: 'utf8', timeout: 30_000 });
        assert.equal(hashStream('/inputs/cut.mp4'), hashStream('/outputs/final-mastered.mp4'));
      }
      if (fixture.name === 'seam-click') {
        const probe = JSON.parse(execFileSync(DOCKER, buildMediaSandboxDockerArgs({ image: IMAGE!, inputsDir,
          outputsDir: check, outputsReadOnly: true, commandArgs: ['ffprobe', '-v', 'error', '-print_format', 'json',
            '-show_streams', '/outputs/seam-0000.jpg'] }), { encoding: 'utf8', timeout: 30_000 })) as { streams: Array<{ width: number; height: number }> };
        assert.deepEqual([probe.streams[0]?.width, probe.streams[0]?.height], [1080, 1920]);
      }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('rootless Lima 60-second moving-mask cut inspects 1800 frames with bounded host RSS',
  { skip: !IMAGE || !SHARED_ROOT || process.env.CREWOS_VIDEO_QC_LONG !== '1' }, async () => {
    const root = mkdtempSync(path.join(SHARED_ROOT!, 'video-qc-long-'));
    chmodSync(root, 0o700);
    const generationDir = path.join(root, 'generation');
    const inputsDir = path.join(root, 'inputs');
    const outputsDir = path.join(root, 'outputs');
    mkdirSync(generationDir, { mode: 0o755 });
    mkdirSync(inputsDir, { mode: 0o777 }); chmodSync(inputsDir, 0o777);
    mkdirSync(outputsDir, { mode: 0o777 }); chmodSync(outputsDir, 0o777);
    try {
      generate(IMAGE!, generationDir, inputsDir, 'drawbox=x=88:y=88:w=224:h=224:c=black:t=fill', 'anull',
        { durationSec: 60 });
      const derivativeSha256 = checksum(readFileSync(path.join(inputsDir, 'cut.mp4')));
      const sourceSha256 = 'a'.repeat(64);
      const maskSegments = Array.from({ length: 30 }, (_, frame) => ({
        startFrame: frame, endFrame: frame, startSec: frame / 30, endSec: (frame + 1) / 30,
        sourceRect: { x: 100 + frame * 3, y: 100, width: 100, height: 100 },
        confidence: 1, reason: 'browser-avatar', source: 'fixed-geometry',
      }));
      const manifest = `${JSON.stringify({ schemaVersion: 1, sourceSha256, mask: 'opaque-black',
        probe: { width: 1080, height: 1920, durationSec: 60, frameCount: 1800, frameRateNum: 30,
          frameRateDen: 1, constantFrameRate: true, displayRotationDeg: 0 },
        paddingPx: 12, confidenceThreshold: 1, segments: maskSegments })}\n`;
      const qc = `${JSON.stringify({ schemaVersion: 1, status: 'PASS', derivativeSha256, framesChecked: 1800, ocrRegionsChecked: 1, ocrProviderId: 'fixture' })}\n`;
      const manifestPath = path.join(root, 'mask-manifest-v1.json');
      const qcPath = path.join(root, 'mask-qc-v1.json');
      writeFileSync(manifestPath, manifest); writeFileSync(qcPath, qc);
      const edit = plan(60, { videoTracks: [{ segments: Array.from({ length: 60 }, (_, second) => ({
        sourceId: 'moving', sourceInSec: 0, sourceOutSec: 1, outputInSec: second, outputOutSec: second + 1,
      })) }] });
      (edit.sources[1] as Record<string, unknown>).privacy = { requiresMask: true, mask: {
        sourceSha256, derivativeSha256, manifestSha256: checksum(manifest), qcSha256: checksum(qc),
      } };
      const maskEvidence = { moving: { manifestPath, qcPath, ownerReviewStatus: 'APPROVED' as const } };
      renderFixture(IMAGE!, edit, inputsDir, path.join(root, 'rendered'), maskEvidence);
      let peakRss = process.memoryUsage().rss;
      const sampleRss = () => { peakRss = Math.max(peakRss, process.memoryUsage().rss); };
      const sampler = setInterval(sampleRss, 20);
      let report: Awaited<ReturnType<typeof runVideoQc>>;
      try {
        report = await runVideoQc({ editPlan: edit, hostInputsDir: inputsDir, hostOutputsDir: outputsDir,
          inputName: 'cut.mp4', image: IMAGE!, requiredGates: VIDEO_QC_GATE_IDS, subtitlePolicy: 'none',
          dockerBin: DOCKER, expectedNarration: { text: 'hello world' }, transcriber: fakeTranscriber('hello world'),
          maskEvidence, approvalVerifier: approvedBinding((edit.sources[1]?.privacy as { mask?: EdlV2MaskRef }).mask) });
      } finally { clearInterval(sampler); sampleRss(); }
      const peakRssMiB = Math.ceil(peakRss / (1024 * 1024));
      console.log(`VIDEO_QC_60S_PEAK_RSS_MIB=${peakRssMiB}`);
      assert.ok(peakRssMiB <= 512, `host process peak RSS ${peakRssMiB} MiB exceeds 512 MiB`);
      const privacy = report.gates.find((item) => item.id === 'privacy')!;
      assert.equal(report.verdict, 'PASS', JSON.stringify(report.gates));
      assert.equal(privacy.rawValue.framesChecked, 1800);
      assert.equal(privacy.rawValue.rgbFramesDecoded, 1800);
      assert.equal((privacy.rawValue.samples as unknown[]).length, 1800);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
