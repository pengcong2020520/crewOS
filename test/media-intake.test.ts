import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { OpenAiCompatibleAsrClient, WhisperCliAsrClient, parseAsrOutput, parseSrt, resolveAsrTuple, segmentsToSrt,
} from '../apps/server/src/media/asr-client.js';
import { MEDIA_INBOX_EXTENSIONS, MEDIA_INBOX_MAX_BYTES, mimeTypeForInboxExtension, resolveInboxMediaFile,
} from '../apps/server/src/media/media-inbox.js';
import { createLocalProbeRunner, parseSilenceDetectStderr, preprocessMediaAsset, renderMediaMarkdown, summarizeFfprobe,
} from '../apps/server/src/media/media-preprocessor.js';
import { VisionClient, resolveVisionTuple } from '../apps/server/src/media/vision-client.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'crewos-media-'));
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function listen(handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(() => {
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    });
  });
  const sockets = new Set<import('node:net').Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('no port'));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${address.port}/v1`,
        close: () => new Promise((done, fail) => {
          for (const socket of sockets) socket.destroy();
          server.close((error) => error ? fail(error) : done());
        }),
      });
    });
  });
}

test('resolveInboxMediaFile hashes a contained file and rejects escape, type, and size', async () => {
  const root = await tempDir();
  const outside = await tempDir();
  try {
    const inbox = path.join(root, 'inbox');
    await mkdir(path.join(inbox, 'clips'), { recursive: true });
    const body = Buffer.alloc(64 * 1024, 7);
    body.write('crewos-media-inbox');
    await writeFile(path.join(inbox, 'clips', 'Take.MP4'), body);
    const resolved = await resolveInboxMediaFile(inbox, './clips/Take.MP4');
    const inboxReal = await realpath(inbox);
    assert.equal(resolved.sha256, createHash('sha256').update(body).digest('hex'));
    assert.equal(resolved.sizeBytes, body.length);
    assert.equal(resolved.extension, '.mp4');
    assert.equal(resolved.mimeType, 'video/mp4');
    assert.equal(resolved.relativePath, 'clips/Take.MP4');
    assert.equal(path.relative(inboxReal, resolved.absolutePath).startsWith('..'), false);
    assert.equal(MEDIA_INBOX_MAX_BYTES, 2 * 1024 * 1024 * 1024);
    assert.equal(mimeTypeForInboxExtension('.srt'), 'application/x-subrip');
    assert.ok(MEDIA_INBOX_EXTENSIONS.has('.webp'));

    await assert.rejects(() => resolveInboxMediaFile(inbox, 'clips/Take.MP4\0.jpg'), /MEDIA_INBOX_NUL/);
    await assert.rejects(() => resolveInboxMediaFile(inbox, '/etc/passwd.mp4'), /MEDIA_INBOX_ABSOLUTE/);
    await assert.rejects(() => resolveInboxMediaFile(inbox, 'C:/windows/a.mp4'), /MEDIA_INBOX_ABSOLUTE/);
    await assert.rejects(() => resolveInboxMediaFile(inbox, '../secret.mp4'), /MEDIA_INBOX_TRAVERSAL/);
    await assert.rejects(() => resolveInboxMediaFile(inbox, 'clips/../../secret.mp4'), /MEDIA_INBOX_TRAVERSAL/);
    await assert.rejects(() => resolveInboxMediaFile(inbox, 'notes.txt'), /MEDIA_INBOX_EXTENSION/);
    await assert.rejects(() => resolveInboxMediaFile(inbox, 'clips/missing.mp4'), /MEDIA_INBOX_NOT_FOUND/);
    await mkdir(path.join(inbox, 'dir.mp4'));
    await assert.rejects(() => resolveInboxMediaFile(inbox, 'dir.mp4'), /MEDIA_INBOX_NOT_FILE/);
    await writeFile(path.join(inbox, 'big.wav'), Buffer.alloc(32, 1));
    await assert.rejects(() => resolveInboxMediaFile(inbox, 'big.wav', { maxBytes: 16 }), /MEDIA_INBOX_SIZE/);
    await assert.rejects(() => resolveInboxMediaFile(inbox, 'clips/Take.MP4', { allowedExts: new Set(['.wav']) }), /MEDIA_INBOX_EXTENSION/);

    await writeFile(path.join(outside, 'secret.mp4'), 'secret');
    await symlink(path.join(outside, 'secret.mp4'), path.join(inbox, 'linked.mp4'));
    await symlink(outside, path.join(inbox, 'linked-dir'));
    await assert.rejects(() => resolveInboxMediaFile(inbox, 'linked.mp4'), /MEDIA_INBOX_SYMLINK/);
    await assert.rejects(() => resolveInboxMediaFile(inbox, 'linked-dir/secret.mp4'), /MEDIA_INBOX_SYMLINK/);
    const linkRoot = path.join(root, 'inbox-link');
    await symlink(inbox, linkRoot);
    await assert.rejects(() => resolveInboxMediaFile(linkRoot, 'clips/Take.MP4'), /MEDIA_INBOX_ROOT/);
    await assert.rejects(() => resolveInboxMediaFile(path.join(root, 'missing-root'), 'a.mp4'), /MEDIA_INBOX_ROOT/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('resolveVisionTuple prefers VISION_* and defaults loopback keys to local', () => {
  const preferred = resolveVisionTuple({
    VISION_BASE_URL: 'http://127.0.0.1:11434/v1',
    MODEL_BASE_URL: 'https://example.invalid/v1',
    VISION_API_KEY: 'vision-key',
    MODEL_API_KEY: 'model-key',
    MODEL_VISION_NAME: 'qwen3-vl:2b-instruct',
    MODEL_NAME: 'qwen3:8b',
  });
  assert.deepEqual(preferred, {
    baseUrl: 'http://127.0.0.1:11434/v1',
    apiKey: 'vision-key',
    model: 'qwen3-vl:2b-instruct',
  });
  const local = resolveVisionTuple({
    MODEL_BASE_URL: 'http://host.lima.internal:11434/v1',
    MODEL_NAME: 'qwen3-vl:2b-instruct',
  });
  assert.equal(local.apiKey, 'local');
  const lan = resolveVisionTuple({
    VISION_BASE_URL: 'http://192.168.1.9:11434/v1',
    VISION_API_KEY: 'lan-key',
    MODEL_VISION_NAME: 'qwen3-vl:2b-instruct',
  });
  assert.equal(lan.apiKey, 'lan-key');
  assert.throws(() => resolveVisionTuple({ VISION_BASE_URL: 'https://example.invalid/v1', MODEL_VISION_NAME: 'qwen3-vl:2b-instruct' }), /VISION_CONFIG_MISSING/);
  assert.throws(() => resolveVisionTuple({ VISION_BASE_URL: 'http://example.com/v1', VISION_API_KEY: 'k', MODEL_VISION_NAME: 'qwen3-vl:2b-instruct' }), /VISION_URL_INVALID/);
  assert.throws(() => resolveVisionTuple({ VISION_BASE_URL: 'http://127.0.0.1:11434/v1', MODEL_VISION_NAME: 'bad model' }), /VISION_MODEL_INVALID/);
});

test('VisionClient posts a data URL and redacts the API key from HTTP errors', async () => {
  const seen: { authorization?: string; url?: string; image?: string } = {};
  const server = await listen(async (req, res) => {
    const body = JSON.parse((await readBody(req)).toString('utf8')) as {
      model?: string;
      messages?: Array<{ content?: Array<{ type?: string; image_url?: { url?: string } }> }>;
    };
    seen.authorization = req.headers.authorization;
    seen.url = req.url;
    seen.image = body.messages?.[0]?.content?.find((part) => part.type === 'image_url')?.image_url?.url;
    assert.equal(body.model, 'qwen3-vl:2b-instruct');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      model: 'qwen3-vl:2b-instruct',
      choices: [{ message: { content: 'a red square' } }],
      usage: { prompt_tokens: 11, completion_tokens: 3 },
    }));
  });
  try {
    const client = new VisionClient({
      baseUrl: server.url,
      apiKey: 'vision-test-key',
      model: 'qwen3-vl:2b-instruct',
      env: {},
    });
    const summary = await client.summarizeImage({ bytes: PNG, mimeType: 'image/png' });
    assert.equal(summary.summary, 'a red square');
    assert.equal(summary.model, 'qwen3-vl:2b-instruct');
    assert.deepEqual(summary.usage, { inputTokens: 11, outputTokens: 3 });
    assert.equal(typeof summary.elapsedMs, 'number');
    assert.equal(seen.authorization, 'Bearer vision-test-key');
    assert.equal(seen.url, '/v1/chat/completions');
    assert.equal(seen.image?.startsWith('data:image/png;base64,'), true);
    assert.deepEqual(Buffer.from(seen.image!.slice('data:image/png;base64,'.length), 'base64'), PNG);
  } finally {
    await server.close();
  }

  const failing = await listen((_req, res) => {
    res.statusCode = 500;
    res.end('rejected key vision-test-key');
  });
  try {
    const client = new VisionClient({ baseUrl: failing.url, apiKey: 'vision-test-key', model: 'qwen3-vl:2b-instruct', env: {} });
    await assert.rejects(() => client.summarizeImage({ bytes: PNG }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /VISION_HTTP_500/);
      assert.match(error.message, /\[redacted\]/);
      assert.equal(error.message.includes('vision-test-key'), false);
      return true;
    });
  } finally {
    await failing.close();
  }

  const hung = await listen(() => undefined);
  try {
    const client = new VisionClient({
      baseUrl: hung.url, apiKey: 'vision-test-key', model: 'qwen3-vl:2b-instruct', env: {}, timeoutMs: 50,
    });
    await assert.rejects(() => client.summarizeImage({ bytes: PNG }), /VISION_TIMEOUT/);
  } finally {
    await hung.close();
  }

  const client = new VisionClient({ baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'local', model: 'qwen3-vl:2b-instruct', env: {} });
  await assert.rejects(() => client.summarizeImage({ bytes: Buffer.from('not an image') }), /VISION_IMAGE_TYPE/);
  await assert.rejects(() => client.summarizeImage({ bytes: PNG, mimeType: 'image/jpeg' }), /VISION_IMAGE_TYPE/);
  await assert.rejects(() => client.summarizeImage({ bytes: Buffer.alloc(10 * 1024 * 1024 + 1, 1) }), /VISION_IMAGE_SIZE/);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  await assert.rejects(() => client.summarizeImage({ bytes: jpeg, mimeType: 'image/jpeg' }), /VISION_UNREACHABLE|VISION_HTTP_/);
});

test('segmentsToSrt formats cues and both ASR adapters share that transcript', async () => {
  const srt = segmentsToSrt([
    { startSec: 0, endSec: 1.25, text: 'hello' },
    { startSec: 3661.5, endSec: 3662, text: 'world' },
  ]);
  assert.equal(srt, [
    '1',
    '00:00:00,000 --> 00:00:01,250',
    'hello',
    '',
    '2',
    '01:01:01,500 --> 01:01:02,000',
    'world',
    '',
  ].join('\n'));
  const parsed = parseSrt(srt);
  assert.equal(parsed[0]?.text, 'hello');
  assert.equal(parsed[1]?.startSec, 3661.5);
  assert.equal(parsed[1]?.endSec, 3662);
  assert.throws(() => segmentsToSrt([{ startSec: 2, endSec: 1, text: 'backwards' }]), /ASR_INVALID_SEGMENT/);

  const tuple = resolveAsrTuple({ ASR_BASE_URL: 'http://127.0.0.1:8080/v1', ASR_MODEL: 'whisper-1' });
  assert.equal(tuple.apiKey, 'local');
  assert.equal(tuple.model, 'whisper-1');
  assert.throws(() => resolveAsrTuple({ ASR_BASE_URL: 'https://example.invalid/v1', ASR_MODEL: 'whisper-1' }), /ASR_CONFIG_MISSING/);
  assert.throws(() => resolveAsrTuple({ ASR_BASE_URL: 'http://example.com/v1', ASR_API_KEY: 'k', ASR_MODEL: 'whisper-1' }), /ASR_URL_INVALID/);

  const root = await tempDir();
  const audioPath = path.join(root, 'clip.wav');
  await writeFile(audioPath, 'crewos-audio');
  const server = await listen(async (req, res) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/audio/transcriptions');
    assert.match(String(req.headers['content-type']), /multipart\/form-data/);
    assert.equal(req.headers.authorization, 'Bearer asr-test-key');
    const raw = await readBody(req);
    assert.equal(raw.includes('name="model"'), true);
    assert.equal(raw.includes('whisper-1'), true);
    assert.equal(raw.includes('verbose_json'), true);
    assert.equal(raw.includes('crewos-audio'), true);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      text: 'hello there',
      segments: [{ id: 0, start: 0, end: 1.25, text: ' hello there' }],
    }));
  });
  try {
    const client = new OpenAiCompatibleAsrClient({
      baseUrl: server.url, apiKey: 'asr-test-key', model: 'whisper-1', env: {},
    });
    const transcript = await client.transcribe({ filePath: audioPath, language: 'en' });
    assert.equal(transcript.plainText, 'hello there');
    assert.equal(transcript.segments[0]?.startSec, 0);
    assert.equal(transcript.segments[0]?.endSec, 1.25);
    assert.match(transcript.srt, /00:00:00,000 --> 00:00:01,250/);
    await assert.rejects(() => client.transcribe({ filePath: path.join(root, 'missing.wav') }), /ASR_FILE_MISSING/);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }

  const leaking = await listen((_req, res) => {
    res.statusCode = 401;
    res.end('bad credential asr-test-key');
  });
  try {
    const client = new OpenAiCompatibleAsrClient({
      baseUrl: leaking.url, apiKey: 'asr-test-key', model: 'whisper-1', env: {},
    });
    const rootForLeak = await tempDir();
    await writeFile(path.join(rootForLeak, 'clip.wav'), 'x');
    try {
      await assert.rejects(() => client.transcribe({ filePath: path.join(rootForLeak, 'clip.wav') }), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /ASR_HTTP_401/);
        assert.equal(error.message.includes('asr-test-key'), false);
        assert.match(error.message, /\[redacted\]/);
        return true;
      });
    } finally {
      await rm(rootForLeak, { recursive: true, force: true });
    }
  } finally {
    await leaking.close();
  }
});

test('WhisperCliAsrClient execs argv and parses whisper.cpp JSON or SRT from stdout', async () => {
  let ran = false;
  assert.throws(() => new WhisperCliAsrClient({
    binary: '/bin/bash',
    execFileImpl: async () => { ran = true; return { stdout: '', stderr: '' }; },
  }), /ASR_SHELL_FORBIDDEN/);
  assert.throws(() => new WhisperCliAsrClient({
    binary: 'whisper-cli',
    extraArgs: ['-c', 'echo hi'],
    execFileImpl: async () => { ran = true; return { stdout: '', stderr: '' }; },
  }), /ASR_SHELL_FORBIDDEN/);
  assert.equal(ran, false);

  const calls: Array<{ file: string; args: readonly string[]; windowsHide: boolean }> = [];
  const cpp = new WhisperCliAsrClient({
    binary: 'whisper-cli',
    model: 'ggml-tiny.bin',
    timeoutMs: 15_000,
    execFileImpl: async (file, args, options) => {
      calls.push({ file, args, windowsHide: options.windowsHide });
      assert.equal(options.timeout, 15_000);
      const base = args[args.indexOf('-of') + 1];
      assert.equal(typeof base, 'string');
      await writeFile(`${base}.json`, JSON.stringify({
        transcription: [{
          timestamps: { from: '00:00:00,000', to: '00:00:01,200' },
          offsets: { from: 0, to: 1200 },
          text: ' hello',
        }],
      }));
      return { stdout: '', stderr: '' };
    },
  });
  const fromFile = await cpp.transcribe({ filePath: '/tmp/interview.wav', language: 'zh' });
  assert.equal(fromFile.plainText, 'hello');
  assert.equal(fromFile.segments[0]?.endSec, 1.2);
  assert.equal(calls[0]?.file, 'whisper-cli');
  assert.equal(calls[0]?.windowsHide, true);
  assert.ok(calls[0]?.args.includes('-f'));
  assert.ok(calls[0]?.args.includes('/tmp/interview.wav'));
  assert.ok(calls[0]?.args.includes('-l'));
  assert.ok(calls[0]?.args.includes('zh'));
  assert.equal(calls[0]?.args.includes('-c'), false);
  assert.equal(calls[0]?.args.join(' ').includes('sh -c'), false);

  const fromStdout = new WhisperCliAsrClient({
    binary: 'whisper',
    flavor: 'openai',
    model: 'tiny',
    execFileImpl: async (_file, args) => {
      assert.equal(args[0], '/tmp/interview.wav');
      assert.ok(args.includes('--output_format'));
      assert.ok(args.includes('--output_dir'));
      assert.equal(args.includes('-c'), false);
      return {
        stdout: '1\n00:00:00,000 --> 00:00:00,800\nfrom stdout\n',
        stderr: '',
      };
    },
  });
  const stdoutTranscript = await fromStdout.transcribe({ filePath: '/tmp/interview.wav' });
  assert.equal(stdoutTranscript.plainText, 'from stdout');
  assert.equal(parseAsrOutput(JSON.stringify({
    text: 'only text',
    duration: 2,
  })).segments[0]?.endSec, 2);
});

test('parseSilenceDetectStderr and ffprobe argv stay free of a shell', async () => {
  const stderr = [
    '[silencedetect @ 0x1] silence_start: 0.5',
    '[silencedetect @ 0x1] silence_end: 1.25 | silence_duration: 0.75',
    '[silencedetect @ 0x1] silence_start: 4',
    '[silencedetect @ 0x1] silence_end: 4.5 | silence_duration: 0.5',
    'silence_start: -1',
    'silence_end: 1 | silence_duration: 2',
    'silence_start: 9',
  ].join('\n');
  assert.deepEqual(parseSilenceDetectStderr(stderr), [
    { startSec: 0.5, endSec: 1.25 },
    { startSec: 4, endSec: 4.5 },
  ]);
  const audio = summarizeFfprobe({
    format: { duration: '4', format_name: 'mp3' },
    streams: [{ codec_type: 'audio', codec_name: 'mp3' }],
  });
  assert.equal(audio.kind, 'audio');
  assert.equal(audio.hasAudio, true);
  assert.equal(audio.durationSec, 4);
  assert.equal(audio.width, undefined);
  assert.equal(summarizeFfprobe({ format: { duration: '2' },
    streams: [{ codec_type: 'video', codec_name: 'h264', width: 320, height: 180 }] }).hasAudio, false);
  assert.throws(() => createLocalProbeRunner({ ffprobeBin: '/bin/sh' }), /MEDIA_PROBE_BINARY/);

  const calls: string[][] = [];
  const runner = createLocalProbeRunner({
    execFileImpl: async (file, args) => {
      calls.push([file, ...args]);
      if (file === 'ffprobe') {
        return {
          stdout: JSON.stringify({
            format: { duration: '3.5', format_name: 'mp4' },
            streams: [
              { codec_type: 'video', codec_name: 'h264', width: 1280, height: 720 },
              { codec_type: 'audio', codec_name: 'aac' },
            ],
          }),
          stderr: '',
        };
      }
      return { stdout: '', stderr: 'silence_start: 0.2\nsilence_end: 0.8 | silence_duration: 0.6\n' };
    },
  });
  const snapshot = await runner('/tmp/clip.mp4');
  assert.equal(snapshot.kind, 'video');
  assert.equal(snapshot.hasAudio, true);
  assert.equal(snapshot.durationSec, 3.5);
  assert.equal(snapshot.width, 1280);
  assert.deepEqual(snapshot.silences, [{ startSec: 0.2, endSec: 0.8 }]);
  assert.equal(calls[0]?.[0], 'ffprobe');
  assert.equal(calls[0]?.at(-1), '/tmp/clip.mp4');
  assert.ok(calls[0]?.includes('-print_format'));
  assert.equal(calls[1]?.[0], 'ffmpeg');
  assert.equal(calls[1]?.includes('-c'), false);
  assert.equal(calls[0]?.includes('-c'), false);
});

test('preprocessMediaAsset caches the redacted brief and skips ASR and vision on a hit', async () => {
  const root = await tempDir();
  try {
    const file = path.join(root, 'clip.mp4');
    await writeFile(file, 'video-bytes');
    const sha256 = createHash('sha256').update('video-bytes').digest('hex');
    const cacheDir = path.join(root, 'cache');
    let probes = 0;
    let asrs = 0;
    let visions = 0;
    let frames = 0;
    const input = {
      filePath: file,
      sha256,
      cacheDir,
      probeFn: async () => {
        probes += 1;
        return {
          kind: 'video' as const,
          durationSec: 12.5,
          width: 1920,
          height: 1080,
          silenceStderr: 'silence_start: 1\nsilence_end: 2.5 | silence_duration: 1.5\n',
        };
      },
      asr: { transcribe: async () => {
        asrs += 1;
        return parseAsrOutput(JSON.stringify({ segments: [{ start: 0, end: 1, text: 'hello' }] }));
      } },
      vision: { summarizeImage: async () => {
        visions += 1;
        return { summary: `desk at ${file}` };
      } },
      extractKeyframesFn: async () => {
        frames += 1;
        return [{ timeSec: 0, bytes: PNG, mimeType: 'image/png' }];
      },
    };
    const brief = await preprocessMediaAsset(input);
    assert.equal(brief.kind, 'video');
    assert.equal(brief.durationSec, 12.5);
    assert.deepEqual(brief.resolution, { width: 1920, height: 1080 });
    assert.deepEqual(brief.silences, [{ startSec: 1, endSec: 2.5 }]);
    assert.equal(brief.transcript?.plainText, 'hello');
    assert.equal(brief.keyframes[0]?.summary, `desk at [path]`);
    assert.equal(brief.markdownSummary.includes(file), false);
    assert.match(brief.markdownSummary, /# Media brief/);
    assert.match(brief.markdownSummary, /1\.000-2\.500/);
    assert.match(brief.markdownSummary, /1920x1080/);
    assert.match(brief.markdownSummary, /hello/);
    assert.match(brief.markdownSummary, /0\.000s: desk at \[path\]/);
    const cacheFile = path.join(cacheDir, `${sha256}.json`);
    const stored = await readFile(cacheFile, 'utf8');
    assert.equal(stored.includes(file), false);
    assert.equal(stored.includes(root), false);
    assert.equal((await stat(cacheFile)).mode & 0o777, 0o600);

    const started = performance.now();
    const again = await preprocessMediaAsset(input);
    const elapsed = performance.now() - started;
    assert.equal(probes, 1);
    assert.equal(asrs, 1);
    assert.equal(visions, 1);
    assert.equal(frames, 1);
    assert.deepEqual(again, brief);
    assert.ok(elapsed < (process.env.CI ? 50 : 20), `cache hit took ${elapsed}ms`);

    const markdown = renderMediaMarkdown({
      sha256, kind: 'audio', durationSec: 1, silences: [], keyframes: [],
    });
    assert.match(markdown, /- kind: audio/);
    assert.match(markdown, /- silences: none/);

    let imageAsr = 0;
    const image = await preprocessMediaAsset({
      filePath: path.join(root, 'still.png'),
      sha256: createHash('sha256').update('still').digest('hex'),
      cacheDir,
      probeFn: async () => ({ kind: 'image', width: 32, height: 32 }),
      asr: { transcribe: async () => { imageAsr += 1; return parseAsrOutput('{"segments":[]}'); } },
      vision: { summarizeImage: async () => ({ summary: 'flat color' }) },
      extractKeyframesFn: async () => [{ timeSec: 0, bytes: PNG, mimeType: 'image/png' }],
    });
    assert.equal(image.kind, 'image');
    assert.equal(image.transcript, undefined);
    assert.equal(image.keyframes[0]?.summary, 'flat color');
    assert.equal(imageAsr, 0);

    let audioVision = 0;
    const audioSha = createHash('sha256').update('audio').digest('hex');
    const audio = await preprocessMediaAsset({
      filePath: path.join(root, 'voice.wav'),
      sha256: audioSha,
      cacheDir,
      probeFn: async () => ({ kind: 'audio', durationSec: 4 }),
      asr: { transcribe: async () => parseAsrOutput(JSON.stringify({ segments: [{ start: 0, end: 1, text: 'voice' }] })) },
      vision: { summarizeImage: async () => { audioVision += 1; return { summary: 'unused' }; } },
    });
    assert.equal(audio.kind, 'audio');
    assert.equal(audio.transcript?.plainText, 'voice');
    assert.deepEqual(audio.keyframes, []);
    assert.equal(audioVision, 0);

    await assert.rejects(() => preprocessMediaAsset({
      filePath: file,
      sha256: 'abc',
      cacheDir,
      probeFn: async () => { throw new Error('should not probe'); },
    }), /MEDIA_PREPROCESS_HASH/);

    const corruptSha = createHash('sha256').update('corrupt').digest('hex');
    await writeFile(path.join(cacheDir, `${corruptSha}.json`), '{', { mode: 0o600 });
    let corruptProbes = 0;
    await assert.rejects(() => preprocessMediaAsset({
      filePath: file,
      sha256: corruptSha,
      cacheDir,
      probeFn: async () => { corruptProbes += 1; return { kind: 'audio' }; },
    }), /MEDIA_CACHE_CORRUPT/);
    assert.equal(corruptProbes, 0);

    const linkSha = createHash('sha256').update('link').digest('hex');
    const outside = path.join(root, 'outside.json');
    await writeFile(outside, '{"secret":true}\n');
    await symlink(outside, path.join(cacheDir, `${linkSha}.json`));
    await assert.rejects(() => preprocessMediaAsset({
      filePath: file,
      sha256: linkSha,
      cacheDir,
      probeFn: async () => { throw new Error('should not probe'); },
    }), /MEDIA_CACHE_SYMLINK/);
    assert.equal(await readFile(outside, 'utf8'), '{"secret":true}\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
