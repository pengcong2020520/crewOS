import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { validateEditPlanV2 } from '../apps/server/src/media/edl-schema.js';
import { executeEditPlanV2Render } from '../apps/server/src/media/media-render-executor.js';
import { buildMediaSandboxDockerArgs, compileFfmpegArgs } from '../apps/server/src/media/render-edl.js';

const PRIVACY = { requiresMask: false };
const subtitle = {
  text: "中文：A,B'100%", startSec: 0.2, endSec: 1.4, style: 'subtitle-white',
  box: { x: 120, y: 1200, w: 840, h: 180 }, fontSize: 58,
};
const hook = {
  text: '一张图变立体', startSec: 0, endSec: 0.8, style: 'hook-yellow',
  box: { x: 120, y: 300, w: 840, h: 160 }, fontSize: 72,
};
const base = () => ({
  schemaVersion: 2,
  sources: [
    { id: 'voice', path: 'voice.mp3', kind: 'audio', durationSec: 3.1, privacy: PRIVACY },
    { id: 'wide', path: 'wide.mp4', kind: 'video', durationSec: 3.1, width: 320, height: 180, privacy: PRIVACY },
    { id: 'motion', path: 'motion.mp4', kind: 'video', durationSec: 3.1, width: 320, height: 180, privacy: PRIVACY },
  ],
  audioTrack: { segments: [{ sourceId: 'voice', sourceInSec: 0, sourceOutSec: 3, outputInSec: 0, outputOutSec: 3 }] },
  videoTracks: [{ segments: [
    { sourceId: 'wide', sourceInSec: 0, sourceOutSec: 1.5, outputInSec: 0, outputOutSec: 1.5 },
    { sourceId: 'motion', sourceInSec: 0, sourceOutSec: 1.5, outputInSec: 1.5, outputOutSec: 3,
      panZoom: { startRect: { x: 0, y: 0, w: 320, h: 180 }, endRect: { x: 16, y: 9, w: 288, h: 162 } },
      transition: { type: 'dissolve', durationFrames: 6 } },
  ] }],
  subtitles: [subtitle, { ...subtitle, text: '推近后仍可读'.repeat(3), startSec: 1.4, endSec: 2.8 }],
  hooks: [hook],
  coverFrameSec: 2.2,
  coverHook: { text: '封面标题', style: 'hook-white', box: { x: 120, y: 300, w: 840, h: 160 }, fontSize: 72 },
});

function rejects(value: unknown, code: string): void {
  assert.throws(() => validateEditPlanV2(value), (error: unknown) => error instanceof Error && error.message === code);
}

test('EDL v2 text validates safe boxes, line limits, font coverage, and overlapping cues', () => {
  const plan = validateEditPlanV2(base());
  assert.equal(plan.subtitles?.length, 2);
  assert.equal(validateEditPlanV2({ ...base(), subtitles: [{ ...subtitle, text: '中文'.repeat(12) }] })
    .subtitles?.[0]?.text.split('\n').length, 2);
  const compiled = compileFfmpegArgs(plan, { inputsDir: '/inputs', outputsDir: '/outputs' });
  assert.ok(compiled.stageArgs?.some((args) => args.some((arg) => arg.includes('drawtext='))));
  assert.ok(compiled.stageArgs?.some((args) => args.at(-1)?.endsWith('t001.mp4')
    && args.some((arg) => arg.includes('drawtext='))));
  assert.ok(compiled.manifestFiles?.some((file) => file.contents === subtitle.text));
  assert.ok(compiled.stageArgs?.every((args) => !args.join(' ').includes(subtitle.text)));
  assert.match(compiled.coverArgs?.join(' ') ?? '', /cover\.jpg/);
  rejects({ ...base(), subtitles: [{ ...subtitle, box: { ...subtitle.box, x: 80 } }] }, 'EDL_V2_TEXT_BOX_UNSAFE');
  rejects({ ...base(), coverHook: { ...base().coverHook, box: { x: 20, y: 300, w: 840, h: 160 } } }, 'EDL_V2_TEXT_BOX_UNSAFE');
  rejects({ ...base(), subtitles: [{ ...subtitle, text: '一\n二\n三' }] }, 'EDL_V2_TEXT_LINES_INVALID');
  rejects({ ...base(), subtitles: [{ ...subtitle, text: '中文🧪' }] }, 'EDL_V2_TEXT_MISSING_GLYPH');
  rejects({ ...base(), subtitles: [{ ...subtitle, text: '中文'.repeat(30) }] }, 'EDL_V2_TEXT_LINES_INVALID');
  rejects({ ...base(), subtitles: [subtitle, { ...subtitle, startSec: 1.3, endSec: 2.2 }] }, 'EDL_V2_TEXT_TIMING_INVALID');
  rejects({ ...base(), hooks: [{ ...hook, box: { ...subtitle.box }, startSec: 0.5 }] }, 'EDL_V2_TEXT_OVERLAP');
});

test('v2 executor fails closed when the pinned image capability receipt is absent', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'crewos-text-gate-'));
  const inputs = path.join(root, 'inputs');
  const outputs = path.join(root, 'outputs');
  try {
    mkdirSync(inputs); mkdirSync(outputs);
    for (const source of base().sources) writeFileSync(path.join(inputs, source.path), source.id);
    await assert.rejects(executeEditPlanV2Render({ editPlan: base(), hostInputsDir: inputs,
      hostOutputsDir: outputs, image: `crewos/media-ffmpeg@sha256:${'a'.repeat(64)}`,
      execFileImpl: async () => ({ stdout: '', stderr: '' }),
    }), /MEDIA_TEXT_CAPABILITY_MISSING/);
    assert.equal(existsSync(path.join(outputs, 'cover.jpg')), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('v2 isolates declared sources and publishes only after both probes pass', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'crewos-c6-private-'));
  const inputs = path.join(root, 'inputs');
  const outputs = path.join(root, 'outputs');
  const video = path.join(outputs, 'final-video.mp4');
  const cover = path.join(outputs, 'cover.jpg');
  try {
    mkdirSync(inputs); mkdirSync(outputs);
    chmodSync(inputs, 0o700); chmodSync(outputs, 0o750);
    const plan = base();
    for (const source of plan.sources) writeFileSync(path.join(inputs, source.path), source.id);
    writeFileSync(path.join(inputs, 'not-declared.txt'), 'private');
    writeFileSync(video, 'original video'); writeFileSync(cover, 'original cover');
    let valid = false;
    const mounts = new Set<string>();
    const options = { editPlan: plan, hostInputsDir: inputs, hostOutputsDir: outputs,
      image: 'crewos/media-ffmpeg@sha256:' + 'a'.repeat(64),
      async execFileImpl(_file: string, args: readonly string[]) {
        const mount = (target: string) => args.find(a => a.includes('target=/' + target))!.split('source=')[1]!.split(',')[0]!;
        const src = mount('inputs'), out = mount('outputs');
        mounts.add(path.dirname(src));
        assert.equal(path.dirname(src), path.dirname(out));
        assert.deepEqual(readdirSync(src).sort(), plan.sources.map(s => s.path).sort());
        assert.equal(readFileSync(video, 'utf8'), 'original video');
        assert.equal(readFileSync(cover, 'utf8'), 'original cover');
        if (process.platform !== 'win32') {
          assert.equal(statSync(inputs).mode & 0o777, 0o700);
          assert.equal(statSync(outputs).mode & 0o777, 0o750);
          assert.equal(statSync(path.dirname(out)).mode & 0o777, 0o700);
        }
        if (args.includes('capabilities')) return { stdout: 'MEDIA_TEXT_CAPABILITY_OK', stderr: '' };
        if (args.includes('ffmpeg')) {
          writeFileSync(path.join(out, 'final-video.mp4'), 'checked video');
          writeFileSync(path.join(out, 'cover.jpg'), 'checked cover');
          writeFileSync(path.join(out, 'not-exported'), 'intermediate');
          return { stdout: '', stderr: '' };
        }
        assert.ok(args.includes('ffprobe'));
        return { stdout: JSON.stringify(args.includes('/outputs/cover.jpg')
          ? { streams: [{ codec_name: valid ? 'mjpeg' : 'invalid', width: 1080, height: 1920 }] }
          : { format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '3', size: '204800' },
            streams: [{ codec_type: 'video', codec_name: 'h264', width: 1080, height: 1920 },
              { codec_type: 'audio', codec_name: 'aac' }] }), stderr: '' };
      },
    };
    await assert.rejects(executeEditPlanV2Render(options), /MEDIA_RENDER_COVER_INVALID/);
    assert.equal(readFileSync(video, 'utf8'), 'original video');
    assert.equal(readFileSync(cover, 'utf8'), 'original cover');
    valid = true;
    const result = await executeEditPlanV2Render(options);
    assert.equal(result.videoPath, video); assert.equal(result.coverPath, cover);
    assert.equal(readFileSync(video, 'utf8'), 'checked video');
    assert.equal(readFileSync(cover, 'utf8'), 'checked cover');
    assert.deepEqual(readdirSync(outputs).sort(), ['cover.jpg', 'final-video.mp4']);
    assert.equal(mounts.size, 2);
    for (const stage of mounts) assert.equal(existsSync(stage), false);
    const wrongRoot = { hostInputsDir: outputs, records: {}, approvalVerifier: { verifyApproved: () => true } };
    await assert.rejects(executeEditPlanV2Render({ ...options, v2MaskEvidence: wrongRoot }), /EDL_V2_MASK_INPUT_MISMATCH/);
    assert.equal(mounts.size, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const PINNED_C6_IMAGE = 'crewos/media-ffmpeg@sha256:03e131706b9db54983486e8e75ad2da408649127bcbd60d30e2b98db5eb9ac64';
const image = process.env.CREWOS_EDL_V2_CONTAINER_IMAGE;
if (image) assert.equal(image, PINNED_C6_IMAGE);
test('pinned rootless image exposes Chinese text filters and CJK font', { skip: !image }, () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'crewos-text-capability-'));
  try {
    const src = path.join(root, 'inputs'), dst = path.join(root, 'outputs');
    mkdirSync(src); mkdirSync(dst);
    chmodSync(src, 0o755); chmodSync(dst, 0o755);
    assert.match(execFileSync('docker', ['info', '--format', '{{json .SecurityOptions}}'], { encoding: 'utf8' }), /rootless/);
    const argv = buildMediaSandboxDockerArgs({ image: image!, inputsDir: src, outputsDir: dst,
      commandArgs: ['capabilities', '--check'], outputsReadOnly: true });
    assert.ok(argv.includes('--network=none') && argv.includes('--read-only') && argv.includes('--user=65534:65534'));
    assert.match(execFileSync('docker', argv, { encoding: 'utf8' }), /MEDIA_TEXT_CAPABILITY_OK/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rootless Chinese subtitles and hook render through blur-pad and pan/zoom with a hashed cover', { skip: !image }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'crewos-text-render-'));
  const inputs = path.join(root, 'inputs');
  const outputs = path.join(root, 'outputs');
  try {
    mkdirSync(inputs); mkdirSync(outputs);
    chmodSync(root, 0o700); chmodSync(inputs, 0o777); chmodSync(outputs, 0o777);
    const generate = (args: string[]) => execFileSync('docker', [
      'run', '--rm', '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL',
      '--security-opt=no-new-privileges:true', '--user=65534:65534', '--memory=2g', '--cpus=2',
      '--mount', `type=bind,source=${inputs},target=/inputs`, image!, 'ffmpeg',
      '-y', '-hide_banner', '-loglevel', 'error', ...args,
    ], { timeout: 120_000 });
    generate(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=3.1', '-c:a', 'libmp3lame', '/inputs/voice.mp3']);
    generate(['-f', 'lavfi', '-i', 'color=c=0x234567:s=320x180:r=30:d=3.1', '-an', '-c:v', 'libx264', '/inputs/wide.mp4']);
    generate(['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=3.1', '-an', '-c:v', 'libx264', '/inputs/motion.mp4']);
    chmodSync(inputs, 0o700);
    chmodSync(outputs, 0o750);
    const result = await executeEditPlanV2Render({ editPlan: base(), hostInputsDir: inputs,
      hostOutputsDir: outputs, image: image!, timeoutMs: 360_000 });
    assert.equal(result.coverPath, path.join(outputs, 'cover.jpg'));
    assert.equal(result.coverRelativePath, 'cover.jpg');
    assert.equal(result.videoSha256, createHash('sha256').update(readFileSync(result.videoPath)).digest('hex'));
    assert.equal(result.coverSha256, createHash('sha256').update(readFileSync(result.coverPath)).digest('hex'));
    assert.equal(result.coverSizeBytes, statSync(result.coverPath).size);
    assert.equal(statSync(result.videoPath).mode & 0o777, 0o600);
    assert.equal(statSync(result.coverPath).mode & 0o777, 0o600);
    assert.equal(statSync(inputs).mode & 0o777, 0o700);
    assert.equal(statSync(outputs).mode & 0o777, 0o750);
    // Independent probes use a disposable read-only copy, never the private export itself.
    const check = path.join(root, 'check');
    const empty = path.join(root, 'empty');
    mkdirSync(check); mkdirSync(empty);
    chmodSync(check, 0o755); chmodSync(empty, 0o755);
    copyFileSync(result.videoPath, path.join(check, 'final-video.mp4'));
    chmodSync(path.join(check, 'final-video.mp4'), 0o644);
    const probe = JSON.parse(execFileSync('docker', buildMediaSandboxDockerArgs({ image: image!, inputsDir: empty,
      outputsDir: check, outputsReadOnly: true,
      commandArgs: ['ffprobe', '-v', 'error', '-show_streams', '-of', 'json', '/outputs/final-video.mp4'],
    }), { encoding: 'utf8' })) as { streams: Array<{ codec_type: string; nb_frames?: string; duration?: string }> };
    const video = probe.streams.find((stream) => stream.codec_type === 'video');
    const audio = probe.streams.find((stream) => stream.codec_type === 'audio');
    assert.equal(video?.nb_frames, '90');
    assert.ok(Math.abs(Number(video?.duration) - Number(audio?.duration)) <= 1 / 30 + 0.002);
    const rgb = execFileSync('docker', buildMediaSandboxDockerArgs({ image: image!, inputsDir: empty,
      outputsDir: check, outputsReadOnly: true,
      commandArgs: ['ffmpeg', '-v', 'error', '-ss', '1', '-i', '/outputs/final-video.mp4', '-frames:v', '1',
        '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
    }), { maxBuffer: 8 * 1024 * 1024 });
    assert.equal(rgb.length, 1080 * 1920 * 3);
    const background = [...rgb.subarray(0, 3)];
    let inside = 0;
    let outside = 0;
    for (let y = 0; y < 1920; y++) for (let x = 0; x < 1080; x++) {
      const offset = (y * 1080 + x) * 3;
      const changed = Math.max(...[0, 1, 2].map((channel) => Math.abs(rgb[offset + channel]! - background[channel]!))) > 25;
      if (!changed) continue;
      if (x >= subtitle.box.x && x < subtitle.box.x + subtitle.box.w
        && y >= subtitle.box.y && y < subtitle.box.y + subtitle.box.h) inside++;
      else outside++;
    }
    assert.ok(inside > 500, `subtitle pixels: ${inside}`);
    assert.equal(outside, 0, `pixels outside subtitle box: ${outside}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rootless small Chinese screen text retains more PSNR with near-lossless intermediates', { skip: !image }, () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'crewos-text-quality-'));
  const inputs = path.join(root, 'inputs');
  const outputs = path.join(root, 'outputs');
  try {
    mkdirSync(inputs); mkdirSync(outputs);
    chmodSync(root, 0o700); chmodSync(inputs, 0o777); chmodSync(outputs, 0o777);
    const argv = (args: string[]) => buildMediaSandboxDockerArgs({
      image: image!, inputsDir: inputs, outputsDir: outputs, commandArgs: ['ffmpeg', ...args],
    });
    const encode = (args: string[]) => execFileSync('docker', argv(['-y', '-hide_banner', '-loglevel', 'error', ...args]),
      { timeout: 180_000 });
    encode(['-f', 'lavfi', '-i', 'testsrc2=size=1080x1920:rate=30:duration=1',
      '-vf', "drawbox=x=100:y=580:w=650:h=55:color=black:t=fill,drawtext=font='Noto Sans CJK SC':text='微小屏幕字与清晰笔画 ABC 123':fontsize=18:fontcolor=white:x=120:y=600",
      '-frames:v', '30', '-c:v', 'ffv1', '/outputs/reference.mkv']);
    for (const [prefix, intermediateCrf] of [['old', '20'], ['new', '10']] as const) {
      encode(['-i', '/outputs/reference.mkv', '-an', '-c:v', 'libx264', '-preset', 'veryfast',
        '-crf', intermediateCrf, '/outputs/' + prefix + '-stage.mp4']);
      encode(['-i', '/outputs/' + prefix + '-stage.mp4', '-an', '-c:v', 'libx264', '-preset', 'veryfast',
        '-crf', intermediateCrf, '/outputs/' + prefix + '-final.mp4']);
    }
    // The old final concat copied old-final.mp4. The C6 final delivery pass
    // applies CRF 18 once after two CRF 10 intermediate encodes.
    encode(['-i', '/outputs/old-final.mp4', '-an', '-c:v', 'libx264', '-preset', 'veryfast',
      '-crf', '18', '/outputs/old-delivery.mp4']);
    encode(['-i', '/outputs/new-final.mp4', '-an', '-c:v', 'libx264', '-preset', 'veryfast',
      '-crf', '18', '/outputs/new-delivery.mp4']);
    const psnr = (name: string): number => {
      const result = spawnSync('docker', argv(['-hide_banner', '-i', '/outputs/' + name,
        '-i', '/outputs/reference.mkv', '-filter_complex',
        '[0:v]crop=650:55:100:580[a];[1:v]crop=650:55:100:580[b];[a][b]psnr',
        '-an', '-f', 'null', '-']), { encoding: 'utf8', timeout: 180_000 });
      assert.equal(result.status, 0, result.stderr);
      const match = /average:([0-9.]+)/.exec(result.stderr);
      assert.ok(match, result.stderr);
      return Number(match[1]);
    };
    const oldPsnr = psnr('old-final.mp4');
    const oldIntermediatePsnr = psnr('old-delivery.mp4');
    const newPsnr = psnr('new-delivery.mp4');
    console.log(`small-text crop PSNR: C5 ${oldPsnr.toFixed(2)} dB; C5 stages + CRF18 ${oldIntermediatePsnr.toFixed(2)} dB; C6 ${newPsnr.toFixed(2)} dB`);
    assert.ok(newPsnr > oldPsnr + 0.1, `${newPsnr} <= ${oldPsnr}`);
    assert.ok(newPsnr > oldIntermediatePsnr + 0.1, `${newPsnr} <= ${oldIntermediatePsnr}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
