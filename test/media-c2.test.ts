import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { LocalWordCliAsrClient, parseAsrOutput, type AsrEngineIdentity } from '../apps/server/src/media/asr-client.js';
import { assertOpaqueMaskRegions, parseFrameQuality, parseSceneTimes, selectKeyframeTimes, sourceShots } from '../apps/server/src/media/local-keyframes.js';
import { preprocessMediaAssetForEditing, type EditingMediaInput } from '../apps/server/src/media/media-preprocessor.js';
import type { MaskBinding } from '../apps/server/src/media/mask-evidence.js';
import type { PrivacyMaskManifest } from '../apps/server/src/media/privacy-mask.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const IMAGE = `crewos/media-ffmpeg@sha256:${'a'.repeat(64)}`;
const sha = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
const identity: AsrEngineIdentity = {
  engineId: 'local-engine', engineVersion: '1.0', modelId: 'local-model', modelVersion: 'weights-sha', execution: 'local',
};

test('word JSON preserves source timings, confidence and original segment text', async () => {
  const parsed = parseAsrOutput(JSON.stringify({
    segments: [{ start: 0.1, end: 1.4, text: ' Hello, world.' }],
    words: [{ start: 0.1, end: 0.5, text: 'Hello', confidence: 0.91 },
      { start: 0.6, end: 1.4, text: 'world.', confidence: 0.85 }],
  }));
  assert.equal(parsed.segments[0]?.text, ' Hello, world.');
  assert.deepEqual(parsed.words?.map((word) => [word.startSec, word.endSec, word.confidence]),
    [[0.1, 0.5, 0.91], [0.6, 1.4, 0.85]]);
  assert.throws(() => parseAsrOutput('{"segments":[],"words":[{"start":2,"end":1,"text":"bad"}]}'), /ASR_INVALID_SEGMENT/);
  const calls: string[][] = [];
  const client = new LocalWordCliAsrClient({
    binary: '/usr/bin/python3', args: ['bridge.py', '--input', '{input}', '--model', 'configured'], identity,
    execFileImpl: async (file, args) => {
      calls.push([file, ...args]);
      return { stdout: JSON.stringify({ segments: [{ start: 0, end: 0.7, text: ' word' }],
        words: [{ start: 0, end: 0.7, text: 'word' }] }), stderr: '' };
    },
  });
  const transcript = await client.transcribe({ filePath: '/tmp/synthetic.wav' });
  assert.equal(calls[0]?.join(' ').includes('/tmp/synthetic.wav'), true);
  assert.deepEqual(transcript.engine, identity);
  assert.deepEqual(transcript.timingCaution, { wordEndMayLeadSec: 0.2, fillerMayExtendSec: 0.5 });
  assert.equal(transcript.words?.[0]?.endSec, 0.7);
  assert.throws(() => new LocalWordCliAsrClient({ binary: '/bin/sh', args: ['{input}'], identity }), /ASR_SHELL_FORBIDDEN/);
});

test('scene and filter parsers keep source timecodes and unmeasurable blur explicit', () => {
  const sha = 'a'.repeat(64);
  const cuts = parseSceneTimes('lavfi.scd.time=1.000\nlavfi.scd.time=2.000\n', 3);
  const shots = sourceShots(sha, cuts, 3);
  assert.deepEqual(shots.map((shot) => [shot.startSec, shot.endSec]), [[0, 1], [1, 2], [2, 3]]);
  assert.deepEqual(selectKeyframeTimes(shots, 3, 0.75, 12), [0, 0.75, 1, 1.5, 2, 2.25]);
  assert.throws(() => selectKeyframeTimes(shots, 3, 0.5, 2), /KEYFRAME_LIMIT/);
  assert.deepEqual(parseFrameQuality('lavfi.blur=nan\nlavfi.signalstats.YAVG=30\n'),
    { blurScore: null, exposureYAvg: 30, exposure: 'dark' });
  assert.deepEqual(parseFrameQuality('lavfi.blur=2.235\nlavfi.signalstats.YAVG=220\n'),
    { blurScore: 2.235, exposureYAvg: 220, exposure: 'bright' });
  assert.throws(() => parseFrameQuality('lavfi.blur=1.2'), /KEYFRAME_QUALITY_INVALID/);
});

function manifest(sourceSha256: string): PrivacyMaskManifest {
  return { schemaVersion: 1, sourceSha256, mask: 'opaque-black',
    probe: { width: 2, height: 2, durationSec: 2, frameCount: 2, frameRateNum: 1, frameRateDen: 1,
      constantFrameRate: true, displayRotationDeg: 0 as const }, paddingPx: 0, confidenceThreshold: 0.9,
    segments: [{ startFrame: 0, endFrame: 1, startSec: 0, endSec: 2,
      sourceRect: { x: 0, y: 0, width: 2, height: 2 }, confidence: 1,
      reason: 'account-name' as const, source: 'fixed-geometry' as const }] };
}

function qc(derivativeSha256: string) {
  return { schemaVersion: 1, status: 'PASS', derivativeSha256,
    framesChecked: 2, ocrRegionsChecked: 2, ocrProviderId: 'local-ocr-fixture' };
}

/** A deterministic Docker command simulator for unit-level routing tests. The real image runs in the sandbox test. */
async function fakeSandbox(root: string): Promise<{ dockerBin: string; modePath: string }> {
  const dockerBin = path.join(root, 'fake-docker.cjs');
  const modePath = path.join(root, 'mode');
  await writeFile(modePath, 'opaque');
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const argv = process.argv.slice(2);
if (!argv.includes('--network=none') || !argv.includes('--user=65534:65534') || !argv.includes('--pull=never')) process.exit(17);
const mounted = argv.find((arg) => arg.includes('target=/outputs'));
const outputDir = /source=([^,]+)/.exec(mounted || '')?.[1];
const start = argv.findIndex((arg) => arg === 'ffmpeg' || arg === 'ffprobe');
const command = argv.slice(start);
if (!outputDir || start < 0) process.exit(18);
if (command[0] === 'ffprobe') process.stdout.write(JSON.stringify({ streams: [{ width: 2, height: 2 }] }));
else if (command.some((arg) => arg.includes('scdet='))) process.stderr.write('');
else if (command.at(-1)?.endsWith('.rgb')) {
  const rgb = Buffer.alloc(12);
  if (fs.readFileSync(path.join(__dirname, 'mode'), 'utf8') === 'nonopaque') rgb[0] = 255;
  fs.writeFileSync(path.join(outputDir, path.basename(command.at(-1))), rgb);
  process.stderr.write('showinfo n:0 pts_time:0\\nlavfi.blur=nan\\nlavfi.signalstats.YAVG=0\\n');
} else if (command.at(-1)?.endsWith('.png')) {
  fs.writeFileSync(path.join(outputDir, path.basename(command.at(-1))),
    Buffer.concat([Buffer.from('${PNG.toString('base64')}', 'base64'), Buffer.from('MASKED_ONLY')]));
} else process.exit(19);
`;
  await writeFile(dockerBin, script, { mode: 0o700 });
  await chmod(dockerBin, 0o700);
  return { dockerBin, modePath };
}

async function videoFixture(root: string) {
  const rawPath = path.join(root, 'raw.mp4');
  const derivativePath = path.join(root, 'masked.mkv');
  const manifestPath = path.join(root, 'mask-manifest-v1.json');
  const qcPath = path.join(root, 'mask-qc-v1.json');
  await writeFile(rawPath, 'RAW_ACCOUNT_FRAME');
  await writeFile(derivativePath, 'MASKED_DERIVATIVE_BYTES');
  const sourceSha256 = sha('RAW_ACCOUNT_FRAME');
  const derivativeSha256 = sha('MASKED_DERIVATIVE_BYTES');
  const manifestBytes = JSON.stringify(manifest(sourceSha256));
  const qcBytes = JSON.stringify(qc(derivativeSha256));
  await writeFile(manifestPath, manifestBytes);
  await writeFile(qcPath, qcBytes);
  const approved: MaskBinding = { sourceSha256, derivativeSha256, manifestSha256: sha(manifestBytes), qcSha256: sha(qcBytes) };
  const { dockerBin, modePath } = await fakeSandbox(root);
  const input: EditingMediaInput = {
    filePath: rawPath, sha256: sourceSha256, cacheDir: path.join(root, 'cache'),
    probeFn: async () => ({ kind: 'video', hasAudio: false, durationSec: 2, width: 2, height: 2 }),
    keyframes: { image: IMAGE, dockerBin },
    privacy: { status: 'masked', derivativePath, manifestPath, qcPath },
    approvalVerifier: { verifyApproved: (binding) => Object.keys(approved).every((key) =>
      binding[key as keyof MaskBinding] === approved[key as keyof MaskBinding]) },
    vision: { baseUrl: 'http://127.0.0.1:7777/v1', model: 'configured-vision', modelVersion: 'weights-1', env: {} },
  };
  return { input, rawPath, derivativePath, manifestPath, modePath };
}

function visionResponse(summary: string): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
    summary, subject: 'desk', facesPresent: false, onScreenTextSummary: '',
  }) } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
}

function assertMaskedVisionRequest(init: RequestInit | undefined): void {
  assert.equal(init?.redirect, 'error');
  const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: Array<{ image_url?: { url: string } }> }> };
  const dataUrl = body.messages[0]?.content.find((part) => part.image_url)?.image_url?.url ?? '';
  const sent = Buffer.from(dataUrl.split(',')[1] ?? '', 'base64');
  assert.equal(sent.includes(Buffer.from('RAW_ACCOUNT_FRAME')), false);
  assert.equal(sent.includes(Buffer.from('MASKED_ONLY')), true);
}

test('editing brief verifies C1 bytes and approval, owns extraction, and blocks nonopaque frames before Vision', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-c2-test-'));
  try {
    const { input, rawPath, manifestPath, modePath } = await videoFixture(root);
    let requests = 0;
    const fetchImpl: typeof fetch = async (url, init) => {
      requests += 1;
      assert.equal(String(url).startsWith('http://127.0.0.1:7777/'), true);
      assertMaskedVisionRequest(init);
      return visionResponse('masked scene');
    };
    const base = { ...input, vision: { ...input.vision!, fetchImpl } };
    const brief = await preprocessMediaAssetForEditing(base);
    assert.equal(brief.shots?.[0]?.sourceSha256, input.sha256);
    assert.equal(brief.keyframes[0]?.facesPresent, false);
    assert.equal(brief.keyframes[0]?.sourceSha256, input.sha256);
    assert.match(brief.markdownSummary, /## Shots/);
    assert.equal(brief.markdownSummary.includes(rawPath), false);
    const cacheFile = path.join(base.cacheDir, `${input.sha256}-${brief.analysis?.cacheKey}.json`);
    assert.equal((await stat(cacheFile)).mode & 0o777, 0o600);
    assert.equal((await readFile(cacheFile, 'utf8')).includes(rawPath), false);
    assert.deepEqual(await preprocessMediaAssetForEditing(base), brief);
    assert.equal(requests, 1);
    const revised = await preprocessMediaAssetForEditing({ ...base, vision: { ...base.vision, modelVersion: 'weights-2' } });
    assert.notEqual(revised.analysis?.cacheKey, brief.analysis?.cacheKey);
    assert.equal(requests, 2);

    // The old frame adapter and its claimed derivative SHA are ignored.
    let lyingExtractorCalled = false;
    const lyingOptions = { ...base.keyframes!, analyze: async () => {
      lyingExtractorCalled = true;
      return { frames: [{ bytes: Buffer.from('RAW_ACCOUNT_FRAME'), frameSourceSha256: sha('MASKED_DERIVATIVE_BYTES') }] };
    } };
    await preprocessMediaAssetForEditing({ ...base, keyframes: lyingOptions,
      vision: { ...base.vision, modelVersion: 'weights-3' } });
    assert.equal(lyingExtractorCalled, false);
    assert.equal(requests, 3);

    await assert.rejects(() => preprocessMediaAssetForEditing({ ...base,
      vision: { ...base.vision, baseUrl: 'https://remote.example/v1', apiKey: 'test', modelVersion: 'remote-denied' },
    }), /MEDIA_VISION_REMOTE/);
    assert.equal(requests, 3);
    await assert.rejects(() => preprocessMediaAssetForEditing({ ...base,
      privacy: { status: 'reviewed-safe', verifiedNoMaskRequired: true },
      vision: { ...base.vision, baseUrl: 'https://remote.example/v1', apiKey: 'test', allowRemote: true,
        modelVersion: 'remote-safe-denied' },
    }), /MEDIA_VISION_REMOTE/);
    assert.equal(requests, 3);
    const remoteFetch: typeof fetch = async (url, init) => {
      requests += 1;
      assert.equal(String(url).startsWith('https://remote.example/v1/'), true);
      assertMaskedVisionRequest(init);
      return visionResponse('masked remote scene');
    };
    await preprocessMediaAssetForEditing({ ...base,
      vision: { ...base.vision, baseUrl: 'https://remote.example/v1', apiKey: 'test', allowRemote: true,
        modelVersion: 'remote-weights', fetchImpl: remoteFetch },
    });
    assert.equal(requests, 4);

    const selfDeclaredApproval = { ...base.privacy, ownerReviewStatus: 'APPROVED' };
    await assert.rejects(() => preprocessMediaAssetForEditing({ ...base,
      privacy: selfDeclaredApproval, approvalVerifier: undefined,
      vision: { ...base.vision, modelVersion: 'unapproved' },
    }), /MEDIA_MASK_REQUIRED/);
    assert.equal(requests, 4);

    if (base.privacy.status !== 'masked') throw new Error('test fixture must be masked');
    const maskedPrivacy = base.privacy;
    const alteredManifestPath = path.join(root, 'unapproved-manifest.json');
    await writeFile(alteredManifestPath, JSON.stringify({ ...manifest(input.sha256), paddingPx: 1 }));
    await assert.rejects(() => preprocessMediaAssetForEditing({ ...base,
      privacy: { ...maskedPrivacy, manifestPath: alteredManifestPath },
      vision: { ...base.vision, modelVersion: 'unapproved-evidence' },
    }), /MEDIA_MASK_REQUIRED/);
    assert.equal(requests, 4);

    // Raw-copy bytes and fabricated PASS QC fail even with a permissive verifier.
    const rawCopy = path.join(root, 'raw-copy.mkv');
    const forgedQc = path.join(root, 'forged-qc.json');
    await copyFile(rawPath, rawCopy);
    await writeFile(forgedQc, JSON.stringify(qc(input.sha256)));
    await assert.rejects(() => preprocessMediaAssetForEditing({ ...base,
      privacy: { status: 'masked', derivativePath: rawCopy, manifestPath, qcPath: forgedQc },
      approvalVerifier: { verifyApproved: () => true },
      vision: { ...base.vision, modelVersion: 'raw-copy' },
    }), /MEDIA_MASK_REQUIRED/);
    assert.equal(requests, 4);

    // The pixel gate runs before Vision even when evidence hashes still match.
    await writeFile(modePath, 'nonopaque');
    await assert.rejects(() => preprocessMediaAssetForEditing({ ...base,
      vision: { ...base.vision, modelVersion: 'nonopaque-frame' },
    }), /KEYFRAME_MASK_NOT_OPAQUE/);
    assert.equal(requests, 4);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('unversioned Vision results are recomputed and never persisted under a mutable model name', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-c2-unversioned-'));
  try {
    const { input } = await videoFixture(root);
    let requests = 0;
    const vision = { ...input.vision!, model: 'vision:latest', modelVersion: undefined,
      fetchImpl: (async (_url, init) => {
        requests += 1;
        assertMaskedVisionRequest(init);
        return visionResponse(`weights-v${requests}`);
      }) as typeof fetch };
    const first = await preprocessMediaAssetForEditing({ ...input, vision });
    const second = await preprocessMediaAssetForEditing({ ...input, vision });
    assert.equal(first.keyframes[0]?.summary, 'weights-v1');
    assert.equal(second.keyframes[0]?.summary, 'weights-v2');
    assert.equal(requests, 2);
    assert.equal(first.analysis?.visionModel?.version, undefined);
    assert.deepEqual(await readdir(input.cacheDir), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('absolute paths after Chinese prose and arbitrary mounts are redacted in returned brief and cache', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-c2-paths-'));
  try {
    const filePath = path.join(root, 'tone.wav');
    await writeFile(filePath, 'synthetic-tone');
    const transcript = { ...parseAsrOutput(JSON.stringify({
      segments: [{ start: 0, end: 0.5, text: '原片/mnt/private/account.mp4' }],
      words: [{ start: 0, end: 0.5, text: '素材/home/owner/account.mp4' }], // privacy-check: allow home-path synthetic ASR redaction fixture
    })), engine: identity };
    const brief = await preprocessMediaAssetForEditing({ filePath, sha256: sha('synthetic-tone'),
      cacheDir: path.join(root, 'cache'), probeFn: async () => ({ kind: 'audio', durationSec: 1 }),
      asr: { identity, transcribe: async () => transcript },
      privacy: { status: 'reviewed-safe', verifiedNoMaskRequired: true } });
    assert.equal(JSON.stringify(brief).includes('/mnt/private'), false);
    assert.equal(JSON.stringify(brief).includes('/home/owner'), false);
    const cacheFile = path.join(root, 'cache', `${brief.sha256}-${brief.analysis?.cacheKey}.json`);
    const persisted = await readFile(cacheFile, 'utf8');
    assert.equal(persisted.includes('/mnt/private'), false);
    assert.equal(persisted.includes('/home/owner'), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('active C1 rectangles must be opaque in the exact decoded frame, including 180-degree display rotation', () => {
  const plan = manifest('a'.repeat(64));
  const rgb = Buffer.alloc(12);
  assert.doesNotThrow(() => assertOpaqueMaskRegions(rgb, 2, 2, 0, plan));
  rgb[3] = 255;
  assert.throws(() => assertOpaqueMaskRegions(rgb, 2, 2, 0, plan), /KEYFRAME_MASK_NOT_OPAQUE/);
  const rotated = { ...plan, probe: { ...plan.probe, displayRotationDeg: 180 as const },
    segments: [{ ...plan.segments[0]!, sourceRect: { x: 0, y: 0, width: 1, height: 1 } }] };
  rgb.fill(0);
  rgb[9] = 255;
  assert.throws(() => assertOpaqueMaskRegions(rgb, 2, 2, 0, rotated), /KEYFRAME_MASK_NOT_OPAQUE/);
});
