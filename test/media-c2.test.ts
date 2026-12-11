import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { LocalWordCliAsrClient, parseAsrOutput, type AsrEngineIdentity } from '../apps/server/src/media/asr-client.js';
import { parseFrameQuality, parseSceneTimes, selectKeyframeTimes, sourceShots } from '../apps/server/src/media/local-keyframes.js';
import { preprocessMediaAssetForEditing } from '../apps/server/src/media/media-preprocessor.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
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

test('editing brief caches versions and sends only the C1 derivative to vision', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-c2-test-'));
  try {
    const rawPath = path.join(root, 'raw.mp4');
    const derivativePath = path.join(root, 'masked.mkv');
    await writeFile(rawPath, 'RAW_ACCOUNT_FRAME');
    await writeFile(derivativePath, 'OPAQUE_MASKED_DERIVATIVE');
    const sha256 = createHash('sha256').update('RAW_ACCOUNT_FRAME').digest('hex');
    const maskedSha256 = createHash('sha256').update('OPAQUE_MASKED_DERIVATIVE').digest('hex');
    const manifestPath = path.join(root, 'mask-manifest-v1.json');
    const qcPath = path.join(root, 'mask-qc-v1.json');
    await writeFile(manifestPath, JSON.stringify({ schemaVersion: 1, sourceSha256: sha256, mask: 'opaque-black',
      segments: [{ startFrame: 0, endFrame: 1 }],
    }));
    await writeFile(qcPath, JSON.stringify({ schemaVersion: 1, status: 'PASS', derivativeSha256: maskedSha256 }));
    let asrs = 0;
    let scans = 0;
    let requests = 0;
    let badFrame = false;
    const transcriber = {
      identity,
      transcribe: async () => {
        asrs += 1;
        return { ...parseAsrOutput(JSON.stringify({
          segments: [{ start: 0.2, end: 1.2, text: 'synthetic words' }],
          words: [{ start: 0.2, end: 0.7, text: 'synthetic', confidence: 0.8 },
            { start: 0.75, end: 1.2, text: 'words' }],
        })), engine: identity, timingCaution: { wordEndMayLeadSec: 0.2, fillerMayExtendSec: 0.5 } };
      },
    };
    const keyframes = {
      version: 'pinned-image@sha256:abc:filters-v1',
      analyze: async ({ filePath }: { filePath: string }) => {
        scans += 1;
        assert.equal(filePath, derivativePath);
        return { shots: [{ sourceSha256: sha256, startSec: 0, endSec: 2 }],
          frames: [{ sourceSha256: sha256, frameSourceSha256: badFrame ? sha256 : maskedSha256, timeSec: 0, mimeType: 'image/png' as const,
            bytes: Buffer.concat([PNG, Buffer.from(badFrame ? 'RAW_ACCOUNT_FRAME' : 'MASKED_ONLY')]),
            quality: { blurScore: null, exposureYAvg: 95, exposure: 'balanced' as const } }] };
      },
    };
    const fetchImpl: typeof fetch = async (url, init) => {
      requests += 1;
      assert.equal(String(url).startsWith('http://127.0.0.1:7777/'), true);
      assert.equal(init?.redirect, 'error');
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: Array<{ image_url?: { url: string } }> }> };
      const dataUrl = body.messages[0]?.content.find((part) => part.image_url)?.image_url?.url ?? '';
      const sent = Buffer.from(dataUrl.split(',')[1] ?? '', 'base64');
      assert.equal(sent.includes(Buffer.from('RAW_ACCOUNT_FRAME')), false);
      assert.equal(sent.includes(Buffer.from('MASKED_ONLY')), true);
      return new Response(JSON.stringify({ choices: [{ message: { content: `\`\`\`json\n${JSON.stringify({
        summary: 'masked scene', subject: 'desk', facesPresent: false, onScreenTextSummary: 'no readable text',
      })}\n\`\`\`` } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const base = {
      filePath: rawPath, sha256, cacheDir: path.join(root, 'cache'),
      probeFn: async () => ({ kind: 'video' as const, durationSec: 2, width: 320, height: 180 }),
      asr: transcriber, keyframes,
      privacy: { status: 'masked' as const, derivativePath, manifestPath, qcPath, ownerReviewStatus: 'APPROVED' as const },
      vision: { baseUrl: 'http://127.0.0.1:7777/v1', model: 'configured-vision', modelVersion: 'weights-1', env: {}, fetchImpl },
    };
    const brief = await preprocessMediaAssetForEditing(base);
    assert.equal(brief.shots?.[0]?.sourceSha256, sha256);
    assert.equal(brief.keyframes[0]?.facesPresent, false);
    assert.equal(brief.keyframes[0]?.quality?.exposureYAvg, 95);
    assert.equal(brief.transcript?.words?.[1]?.startSec, 0.75);
    assert.equal(brief.transcript?.words?.[1]?.sourceSha256, sha256);
    assert.equal(brief.transcript?.segments[0]?.sourceSha256, sha256);
    assert.match(brief.markdownSummary, /### Source words/);
    assert.match(brief.markdownSummary, /## Shots/);
    assert.equal(brief.markdownSummary.includes(rawPath), false);
    const cacheFile = path.join(base.cacheDir, `${sha256}-${brief.analysis?.cacheKey}.json`);
    assert.equal((await stat(cacheFile)).mode & 0o777, 0o600);
    assert.equal((await readFile(cacheFile, 'utf8')).includes(rawPath), false);
    assert.deepEqual(await preprocessMediaAssetForEditing(base), brief);
    assert.deepEqual([asrs, scans, requests], [1, 1, 1]);
    const changed = await preprocessMediaAssetForEditing({ ...base, vision: { ...base.vision, modelVersion: 'weights-2' } });
    assert.notEqual(changed.analysis?.cacheKey, brief.analysis?.cacheKey);
    assert.deepEqual([asrs, scans, requests], [2, 2, 2]);
    badFrame = true;
    await assert.rejects(() => preprocessMediaAssetForEditing({ ...base,
      vision: { ...base.vision, modelVersion: 'weights-3' },
    }), /MEDIA_KEYFRAME_INVALID/);
    badFrame = false;
    assert.equal(requests, 2);
    await assert.rejects(() => preprocessMediaAssetForEditing({ ...base,
      vision: { ...base.vision, baseUrl: 'https://remote.example/v1', apiKey: 'test' },
    }), /MEDIA_VISION_REMOTE/);
    assert.deepEqual([asrs, scans, requests], [3, 3, 2]);
    await assert.rejects(() => preprocessMediaAssetForEditing({ ...base,
      privacy: { status: 'reviewed-safe', verifiedNoMaskRequired: true },
      vision: { ...base.vision, baseUrl: 'https://remote.example/v1', apiKey: 'test', allowRemote: true },
    }), /MEDIA_VISION_REMOTE/);
    const badManifestPath = path.join(root, 'bad-mask-manifest.json');
    await writeFile(badManifestPath, JSON.stringify({ schemaVersion: 1, sourceSha256: 'b'.repeat(64),
      mask: 'opaque-black', segments: [{}] }));
    await assert.rejects(() => preprocessMediaAssetForEditing({ ...base,
      privacy: { ...base.privacy, manifestPath: badManifestPath },
    }), /MEDIA_MASK_REQUIRED/);
    assert.deepEqual([asrs, scans, requests], [3, 3, 2]);
    const remoteFetch: typeof fetch = async (url, init) => {
      requests += 1;
      assert.equal(String(url).startsWith('https://remote.example/v1/'), true);
      assert.equal(init?.redirect, 'error');
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: Array<{ image_url?: { url: string } }> }> };
      const dataUrl = body.messages[0]?.content.find((part) => part.image_url)?.image_url?.url ?? '';
      const sent = Buffer.from(dataUrl.split(',')[1] ?? '', 'base64');
      assert.equal(sent.includes(Buffer.from('RAW_ACCOUNT_FRAME')), false);
      assert.equal(sent.includes(Buffer.from('MASKED_ONLY')), true);
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
        summary: 'masked scene', subject: 'desk', facesPresent: false, onScreenTextSummary: '',
      }) } }] }), { status: 200 });
    };
    const remote = await preprocessMediaAssetForEditing({ ...base,
      vision: { ...base.vision, baseUrl: 'https://remote.example/v1', apiKey: 'test',
        modelVersion: 'remote-weights-1', allowRemote: true, fetchImpl: remoteFetch },
    });
    assert.equal(remote.keyframes[0]?.subject, 'desk');
    assert.deepEqual([asrs, scans, requests], [4, 4, 3]);
    await assert.rejects(() => preprocessMediaAssetForEditing({ ...base,
      vision: { ...base.vision, baseUrl: 'https://remote.example/v1', apiKey: 'test',
        modelVersion: 'remote-weights-redirect', allowRemote: true,
        fetchImpl: async () => new Response('', { status: 302, headers: { location: 'https://elsewhere.example/' } }) },
    }), /MEDIA_VISION_REDIRECT/);
    const asrsBeforeSilentVideo = asrs;
    const { asr: _notNeeded, ...withoutAsr } = base;
    const silentVideo = await preprocessMediaAssetForEditing({ ...withoutAsr,
      cacheDir: path.join(root, 'silent-cache'),
      probeFn: async () => ({ kind: 'video', hasAudio: false, durationSec: 2, width: 320, height: 180 }),
      vision: { ...base.vision, modelVersion: 'silent-video-1' },
    });
    assert.equal(silentVideo.transcript, undefined);
    assert.equal(silentVideo.keyframes.length, 1);
    assert.equal(asrs, asrsBeforeSilentVideo);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
