import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SandboxedKeyframeAnalyzer } from '../apps/server/src/media/local-keyframes.js';
import { buildMediaSandboxDockerArgs } from '../apps/server/src/media/render-edl.js';

const image = process.env.CREWOS_MEDIA_FFMPEG_IMAGE;
const dockerBin = process.env.CREWOS_DOCKER_BIN ?? 'docker';

function run(file: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFileCallback(file, args, { timeout: 120_000, maxBuffer: 2 * 1024 * 1024 },
      (error) => error ? reject(new Error('SYNTHETIC_MEDIA_FAILED')) : resolve());
  });
}

test('pinned rootless network-none FFmpeg finds synthetic cuts and measures frames', { skip: !image }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-c2-scene-'));
  try {
    await chmod(root, 0o755);
    const inputsDir = path.join(root, 'inputs');
    const outputsDir = path.join(root, 'outputs');
    await mkdir(inputsDir, { mode: 0o755 });
    await mkdir(outputsDir, { mode: 0o777 });
    await chmod(outputsDir, 0o777);
    const source = path.join(outputsDir, 'synthetic.mp4');
    const generate = buildMediaSandboxDockerArgs({
      image: image!, inputsDir, outputsDir,
      commandArgs: [
        'ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
        '-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=10:d=1',
        '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=10:d=1',
        '-f', 'lavfi', '-i', 'color=c=green:s=320x180:r=10:d=1',
        '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]', '-map', '[v]',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '10', '-sc_threshold', '0', '/outputs/synthetic.mp4',
      ],
    });
    assert.ok(generate.includes('--network=none'));
    assert.ok(generate.includes('--user=65534:65534'));
    await run(dockerBin, generate);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(source)) hash.update(chunk);
    const sha256 = hash.digest('hex');
    const analyzer = new SandboxedKeyframeAnalyzer({ image: image!, dockerBin, intervalSec: 0.75, sceneThreshold: 10 });
    const result = await analyzer.analyze({ filePath: source, sourceSha256: sha256, durationSec: 3 });
    const starts = result.shots.map((shot) => shot.startSec);
    assert.equal(starts.length, 3);
    assert.ok(Math.abs(starts[1]! - 1) <= 0.11, `first cut ${starts[1]}`);
    assert.ok(Math.abs(starts[2]! - 2) <= 0.11, `second cut ${starts[2]}`);
    assert.ok(result.frames.length >= 6);
    assert.ok(result.frames.every((frame) => frame.sourceSha256 === sha256 && frame.frameSourceSha256 === sha256 && frame.bytes.length > 8
      && frame.quality.exposureYAvg >= 0 && frame.quality.exposureYAvg <= 255));

    const maskedSource = path.join(outputsDir, 'opaque-synthetic.mkv');
    await run(dockerBin, buildMediaSandboxDockerArgs({ image: image!, inputsDir, outputsDir,
      commandArgs: [
        'ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
        '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=10:d=2',
        '-c:v', 'ffv1', '-pix_fmt', 'yuv420p', '/outputs/opaque-synthetic.mkv',
      ],
    }));
    const maskedHash = createHash('sha256');
    for await (const chunk of createReadStream(maskedSource)) maskedHash.update(chunk);
    const maskedSha256 = maskedHash.digest('hex');
    const maskManifest = { schemaVersion: 1 as const, sourceSha256: sha256, mask: 'opaque-black' as const,
      probe: { width: 64, height: 64, durationSec: 2, frameCount: 20, frameRateNum: 10, frameRateDen: 1,
        constantFrameRate: true as const, displayRotationDeg: 0 as const }, paddingPx: 0, confidenceThreshold: 0.9,
      segments: [{ startFrame: 0, endFrame: 19, startSec: 0, endSec: 2,
        sourceRect: { x: 0, y: 0, width: 64, height: 64 }, confidence: 1,
        reason: 'account-name' as const, source: 'fixed-geometry' as const }] };
    const maskedAnalyzer = new SandboxedKeyframeAnalyzer({ image: image!, dockerBin, intervalSec: 1 });
    const masked = await maskedAnalyzer.analyze({ filePath: maskedSource, sourceSha256: maskedSha256,
      durationSec: 2, maskManifest });
    assert.ok(masked.frames.length >= 2);
    await assert.rejects(() => maskedAnalyzer.analyze({ filePath: source, sourceSha256: sha256,
      durationSec: 3, maskManifest: { ...maskManifest, probe: { ...maskManifest.probe, width: 320, height: 180,
        frameCount: 30, durationSec: 3 }, segments: [{ ...maskManifest.segments[0]!, endFrame: 29, endSec: 3,
        sourceRect: { x: 0, y: 0, width: 320, height: 180 } }] } }), /KEYFRAME_MASK_NOT_OPAQUE/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
