import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import {
  compilePrivacyMaskFilter, executePrivacyMask, inspectPrivacyFrameWithLocalVision, planPrivacyMask,
  type PrivacyFrameObservation, type PrivacySourceProbe,
} from '../apps/server/src/media/privacy-mask.js';
import { buildMediaSandboxDockerArgs } from '../apps/server/src/media/render-edl.js';

const probe: PrivacySourceProbe = {
  width: 160, height: 96, durationSec: 2, frameCount: 12,
  frameRateNum: 6, frameRateDen: 1, constantFrameRate: true, displayRotationDeg: 0,
};
const sourceSha256 = 'a'.repeat(64);
const fixedRegions = [{ reason: 'browser-chrome' as const, rect: { x: 0, y: 0, width: 160, height: 20 } }];

function observations(): PrivacyFrameObservation[] {
  return Array.from({ length: 12 }, (_, frameIndex) => ({
    frameIndex, coverage: 'complete' as const,
    tracking: frameIndex >= 4 && frameIndex <= 8 ? 'tracked' as const : 'none' as const,
    candidates: frameIndex >= 4 && frameIndex <= 8 ? [{
      source: 'local-ocr' as const, reason: 'popup' as const,
      rect: { x: 45 + (frameIndex - 4) * 7, y: 40, width: 40, height: 20 },
      confidence: 0.97, trackId: 'popup-1',
    }] : [],
  }));
}

test('fixed browser chrome and moving pop-up produce source-coordinate ranges and conservative union', () => {
  const result = planPrivacyMask({ sourceSha256, probe, observations: observations(), fixedRegions, paddingPx: 4 });
  assert.equal(result.status, 'PASS');
  if (result.status !== 'PASS') return;
  assert.equal(result.manifest.schemaVersion, 1);
  assert.equal(result.manifest.segments.length, 2);
  const fixed = result.manifest.segments.find((segment) => segment.source === 'fixed-geometry');
  const popup = result.manifest.segments.find((segment) => segment.trackId === 'popup-1');
  assert.deepEqual([fixed?.startFrame, fixed?.endFrame], [0, 11]);
  assert.deepEqual([popup?.startFrame, popup?.endFrame], [4, 8]);
  assert.ok((popup?.sourceRect.width ?? 0) > 40);
  assert.equal(popup?.startSec, 0.666667);
  assert.equal(popup?.endSec, 1.5);
  const filter = compilePrivacyMaskFilter(result.manifest);
  assert.match(filter, /drawbox=/);
  assert.match(filter, /between\(n\\,4\\,8\)/);
  assert.doesNotMatch(filter, /crop|scale|blur/);
  const rotated = planPrivacyMask({
    sourceSha256, probe: { ...probe, displayRotationDeg: 180 }, observations: observations(), fixedRegions, paddingPx: 4,
  });
  assert.equal(rotated.status, 'PASS');
  if (rotated.status === 'PASS') assert.match(compilePrivacyMaskFilter(rotated.manifest), /,hflip,vflip$/);
});

test('low confidence, missing frame, uncertain scan, and broken dynamic track block', () => {
  const low = observations();
  low[4]!.candidates[0]!.confidence = 0.4;
  assert.deepEqual(planPrivacyMask({ sourceSha256, probe, observations: low, fixedRegions }), {
    status: 'BLOCK', reasons: ['PRIVACY_LOW_CONFIDENCE'],
  });
  assert.deepEqual(planPrivacyMask({ sourceSha256, probe, observations: observations().slice(1), fixedRegions }), {
    status: 'BLOCK', reasons: ['PRIVACY_FRAME_UNLABELLED'],
  });
  const uncertain = observations();
  uncertain[3]!.coverage = 'uncertain';
  assert.deepEqual(planPrivacyMask({ sourceSha256, probe, observations: uncertain, fixedRegions }), {
    status: 'BLOCK', reasons: ['PRIVACY_FRAME_UNLABELLED'],
  });
  const lost = observations();
  lost[6]!.tracking = 'untracked';
  assert.deepEqual(planPrivacyMask({ sourceSha256, probe, observations: lost, fixedRegions }), {
    status: 'BLOCK', reasons: ['PRIVACY_FRAME_UNLABELLED'],
  });
  const gap = observations();
  gap[6]!.candidates = [];
  assert.deepEqual(planPrivacyMask({ sourceSha256, probe, observations: gap, fixedRegions }), {
    status: 'BLOCK', reasons: ['PRIVACY_TRACK_GAP'],
  });
  assert.deepEqual(planPrivacyMask({ sourceSha256, probe: { ...probe, displayRotationDeg: 90 as 0 }, observations: observations(), fixedRegions }), {
    status: 'BLOCK', reasons: ['PRIVACY_ROTATION_UNSUPPORTED'],
  });
});

test('raw frames never use a remote VisionClient endpoint', async () => {
  let outbound = 0;
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  await assert.rejects(inspectPrivacyFrameWithLocalVision({
    frameIndex: 0, pngBytes: png,
    config: {
      baseUrl: 'https://remote.example/v1', apiKey: 'test', model: 'local-model',
      fetchImpl: (async () => { outbound += 1; throw new Error('outbound'); }) as typeof fetch,
    },
  }), /PRIVACY_VISION_REMOTE/);
  assert.equal(outbound, 0);
  const local = await inspectPrivacyFrameWithLocalVision({
    frameIndex: 2, pngBytes: png,
    config: {
      baseUrl: 'http://127.0.0.1:1234/v1', apiKey: 'local', model: 'local-model',
      fetchImpl: (async (url, init) => {
        assert.match(String(url), /^http:\/\/127\.0\.0\.1:1234\//);
        assert.equal(init?.redirect, 'error');
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
          coverage: 'complete', tracking: 'none', candidates: [{
            reason: 'browser-avatar', rect: { x: 8, y: 4, width: 12, height: 12 }, confidence: 0.99,
          }],
        }) } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch,
    },
  });
  assert.equal(local.candidates[0]?.source, 'local-vision');
  const vision = observations();
  vision[0]!.candidates = [{
    source: 'local-vision', reason: 'browser-avatar', rect: { x: 5, y: 4, width: 10, height: 10 }, confidence: 0.99,
  }];
  assert.equal(planPrivacyMask({ sourceSha256, probe, observations: vision, visionBaseUrl: 'https://remote.example' }).status, 'BLOCK');
  assert.equal(planPrivacyMask({ sourceSha256, probe, observations: vision }).status, 'BLOCK');
  assert.equal(planPrivacyMask({ sourceSha256, probe, observations: vision, visionBaseUrl: 'http://host.lima.internal:1234' }).status, 'BLOCK');
});

test('a loopback 307 cannot forward raw frame bytes to another host', async () => {
  let firstBytes = 0;
  let forwardedBytes = 0;
  const forwarded = createServer((request, response) => {
    request.on('data', (chunk: Buffer) => { forwardedBytes += chunk.length; });
    request.on('end', () => response.end('unexpected'));
  });
  forwarded.listen(0, '::1');
  await once(forwarded, 'listening');
  const forwardedPort = (forwarded.address() as { port: number }).port;
  const local = createServer((request, response) => {
    request.on('data', (chunk: Buffer) => { firstBytes += chunk.length; });
    request.on('end', () => {
      response.writeHead(307, { location: `http://[::1]:${forwardedPort}/capture` });
      response.end();
    });
  });
  local.listen(0, '127.0.0.1');
  await once(local, 'listening');
  const localPort = (local.address() as { port: number }).port;
  try {
    await assert.rejects(inspectPrivacyFrameWithLocalVision({
      frameIndex: 0, pngBytes: Buffer.from('89504e470d0a1a0a', 'hex'),
      config: { baseUrl: `http://127.0.0.1:${localPort}/v1`, model: 'local-model', apiKey: 'local' },
    }), /VISION_UNREACHABLE|PRIVACY_VISION_REDIRECT/);
    assert.ok(firstBytes > 0);
    assert.equal(forwardedBytes, 0);
  } finally {
    await Promise.all([
      new Promise<void>((resolve) => local.close(() => resolve())),
      new Promise<void>((resolve) => forwarded.close(() => resolve())),
    ]);
  }
});

test('a blocked plan creates no derivative and makes no OCR or container call', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crewos-privacy-block-'));
  try {
    const low = observations();
    low[4]!.candidates[0]!.confidence = 0.1;
    const result = await executePrivacyMask({
      sourceFile: '/missing/source.mp4', sourceSha256, probe, observations: low, fixedRegions,
      privateOutputRoot: root, image: 'invalid-image', dockerBin: '/bin/sh',
      localOcr: { id: 'local-ocr', async rescan() { throw new Error('must not run'); } },
    });
    assert.deepEqual(result, { status: 'BLOCK', reasons: ['PRIVACY_LOW_CONFIDENCE'] });
    assert.deepEqual(await readdir(root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a private umask still lets the non-root probe traverse only the staged mask input', {
  skip: process.platform === 'win32',
}, async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'crewos-mask-mode-')));
  const previous = process.umask(0o077);
  try {
    const sourceFile = path.join(root, 'clip.mp4');
    const privateOutputRoot = path.join(root, 'results');
    const inspectMount = path.join(root, 'inspect.cjs');
    await mkdir(privateOutputRoot);
    const source = Buffer.from('synthetic clip');
    await writeFile(sourceFile, source);
    // Observe the real staging boundary, then return an invalid probe to exercise cleanup.
    await writeFile(inspectMount, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const mount = args.find(a => a.endsWith(',target=/inputs,readonly'));
const dir = mount.split(',')[1].slice('source='.length);
const mode = file => fs.statSync(file).mode & 0o777;
fs.writeFileSync(path.join(__dirname, 'seen.json'), JSON.stringify({
  user: args.includes('--user=65534:65534'), parent: mode(path.dirname(dir)),
  input: mode(dir), copy: mode(path.join(dir, 'clip.mp4')), files: fs.readdirSync(dir),
}));
console.log('{}');
`, { mode: 0o700 });
    const result = await executePrivacyMask({
      sourceFile, sourceSha256: createHash('sha256').update(source).digest('hex'), probe,
      observations: observations(), fixedRegions, privateOutputRoot, dockerBin: inspectMount,
      image: 'crewos/media-ffmpeg@sha256:' + 'a'.repeat(64),
      localOcr: { id: 'local-ocr', async rescan() { throw new Error('must not run'); } },
    });
    assert.deepEqual(result, { status: 'BLOCK', reasons: ['PRIVACY_PROBE_MISMATCH'] });
    assert.deepEqual(JSON.parse(await readFile(path.join(root, 'seen.json'), 'utf8')), {
      user: true, parent: 0o700, input: 0o711, copy: 0o644, files: ['clip.mp4'],
    });
    assert.equal((await stat(sourceFile)).mode & 0o777, 0o600);
    assert.equal((await stat(privateOutputRoot)).mode & 0o777, 0o700);
    assert.deepEqual(await readdir(privateOutputRoot), []);
  } finally {
    process.umask(previous);
    await rm(root, { recursive: true, force: true });
  }
});

const image = process.env.CREWOS_PRIVACY_CONTAINER_IMAGE;
const dockerBin = process.env.CREWOS_DOCKER_BIN ?? 'docker';

function paintRect(frame: Buffer, x: number, y: number, width: number, height: number, color: [number, number, number]): void {
  for (let row = y; row < y + height; row += 1) {
    for (let column = x; column < x + width; column += 1) {
      const offset = (row * probe.width + column) * 3;
      frame[offset] = color[0]; frame[offset + 1] = color[1]; frame[offset + 2] = color[2];
    }
  }
}

/** Fake UI fixture: blue browser bar, orange avatar, bitmap account name, moving white pop-up. */
function syntheticFrames(): Buffer {
  const all = Buffer.alloc(probe.width * probe.height * 3 * probe.frameCount);
  const letters: Record<string, string[]> = {
    F: ['111', '100', '110', '100', '100'], A: ['010', '101', '111', '101', '101'],
    K: ['101', '110', '100', '110', '101'], E: ['111', '100', '110', '100', '111'],
    N: ['101', '111', '111', '111', '101'], M: ['101', '111', '111', '101', '101'],
  };
  for (let index = 0; index < probe.frameCount; index += 1) {
    const frame = all.subarray(index * probe.width * probe.height * 3, (index + 1) * probe.width * probe.height * 3);
    paintRect(frame, 0, 0, probe.width, probe.height, [75, 85, 95]);
    paintRect(frame, 0, 0, probe.width, 20, [20, 45, 80]);
    paintRect(frame, 8, 4, 12, 12, [240, 150, 40]);
    let cursor = 29;
    for (const letter of 'FAKE NAME'.replace(' ', '')) {
      for (let row = 0; row < 5; row += 1) {
        for (let col = 0; col < 3; col += 1) {
          if (letters[letter]?.[row]?.[col] === '1') paintRect(frame, cursor + col * 2, 5 + row * 2, 2, 2, [255, 255, 255]);
        }
      }
      cursor += 8;
    }
    if (index >= 4 && index <= 8) {
      const x = 45 + (index - 4) * 7;
      paintRect(frame, x, 40, 40, 20, [245, 245, 245]);
      paintRect(frame, x + 5, 45, 30, 2, [25, 25, 25]);
      paintRect(frame, x + 5, 51, 22, 2, [25, 25, 25]);
    }
  }
  return all;
}

test('real rootless, network-off container masks a synthetic browser clip and QC checks every frame', { skip: !image }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crewos-privacy-'));
  try {
    const inputs = path.join(root, 'fixture-inputs');
    const outputs = path.join(root, 'fixture-outputs');
    const privateOutputRoot = path.join(root, 'private-results');
    await Promise.all([mkdir(inputs), mkdir(outputs), mkdir(privateOutputRoot)]);
    await chmod(outputs, 0o777);
    await chmod(inputs, 0o711);
    const rawFixture = path.join(inputs, 'synthetic.rgb');
    await writeFile(rawFixture, syntheticFrames());
    await chmod(rawFixture, 0o644);
    execFileSync(dockerBin, buildMediaSandboxDockerArgs({
      image: image!, inputsDir: inputs, outputsDir: outputs,
      commandArgs: ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
        '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '160x96', '-r', '6',
        '-i', '/inputs/synthetic.rgb', '-frames:v', '12', '-c:v', 'mpeg4',
        '-q:v', '2', '/outputs/synthetic.mp4'],
    }), { timeout: 60_000, stdio: 'pipe' });
    const sourceFile = path.join(outputs, 'synthetic.mp4');
    const actualSha = createHash('sha256').update(await readFile(sourceFile)).digest('hex');
    let rescans = 0;
    const result = await executePrivacyMask({
      sourceFile, sourceSha256: actualSha, probe, observations: observations(), fixedRegions,
      privateOutputRoot, image: image!, dockerBin, paddingPx: 4,
      localOcr: { id: 'synthetic-local-ocr', async rescan(sample) {
        rescans += 1;
        return { readableText: sample.rgb24.some((byte) => byte > 2) };
      } },
    });
    assert.equal(result.status, 'PENDING_OWNER_REVIEW', JSON.stringify(result));
    if (result.status !== 'PENDING_OWNER_REVIEW') return;
    assert.ok(rescans > 0);
    const qc = JSON.parse(await readFile(result.qcPath, 'utf8')) as Record<string, unknown>;
    assert.equal(qc.framesChecked, 12);
    assert.ok(Number(qc.ocrRegionsChecked) > 0);
    assert.ok((await readFile(result.derivativePath)).length > 0);
    assert.ok((await readFile(result.contactSheetPath)).length > 0);
    assert.ok(result.previewPaths.length >= 3);
    assert.equal((await readdir(result.runDir)).includes('inputs'), false);

    const rejected = await executePrivacyMask({
      sourceFile, sourceSha256: actualSha, probe, observations: observations(), fixedRegions,
      privateOutputRoot, image: image!, dockerBin, paddingPx: 4,
      localOcr: { id: 'synthetic-reject-ocr', async rescan() { return { readableText: true }; } },
    });
    assert.deepEqual(rejected, { status: 'BLOCK', reasons: ['PRIVACY_QC_OCR'] });
    assert.deepEqual(await readdir(privateOutputRoot), [path.basename(result.runDir)]);

    const taggedOutputs = path.join(root, 'fixture-rotated');
    await mkdir(taggedOutputs);
    await chmod(taggedOutputs, 0o777);
    execFileSync(dockerBin, buildMediaSandboxDockerArgs({
      image: image!, inputsDir: outputs, outputsDir: taggedOutputs,
      commandArgs: ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
        '-display_rotation', '180', '-i', '/inputs/synthetic.mp4', '-c', 'copy', '/outputs/rotated.mp4'],
    }), { timeout: 60_000, stdio: 'pipe' });
    const rotatedSource = path.join(taggedOutputs, 'rotated.mp4');
    const rotatedSha = createHash('sha256').update(await readFile(rotatedSource)).digest('hex');
    const wrongProbe = await executePrivacyMask({
      sourceFile: rotatedSource, sourceSha256: rotatedSha, probe, observations: observations(), fixedRegions,
      privateOutputRoot, image: image!, dockerBin, paddingPx: 4,
      localOcr: { id: 'synthetic-local-ocr', async rescan() { return { readableText: false }; } },
    });
    assert.deepEqual(wrongProbe, { status: 'BLOCK', reasons: ['PRIVACY_PROBE_MISMATCH'] });
    const outputRects: Array<{ x: number; y: number; width: number; height: number }> = [];
    const rotated = await executePrivacyMask({
      sourceFile: rotatedSource, sourceSha256: rotatedSha,
      probe: { ...probe, displayRotationDeg: 180 }, observations: observations(), fixedRegions,
      privateOutputRoot, image: image!, dockerBin, paddingPx: 4,
      localOcr: { id: 'synthetic-local-ocr', async rescan(sample) {
        outputRects.push(sample.outputRect);
        return { readableText: sample.rgb24.some((byte) => byte > 2) };
      } },
    });
    assert.equal(rotated.status, 'PENDING_OWNER_REVIEW', JSON.stringify(rotated));
    assert.ok(outputRects.some((rect) => rect.y === 72 && rect.width === 160));
    if (rotated.status === 'PENDING_OWNER_REVIEW') {
      const rotatedQc = JSON.parse(await readFile(rotated.qcPath, 'utf8')) as Record<string, unknown>;
      assert.equal(rotatedQc.framesChecked, 12);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
