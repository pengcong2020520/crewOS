import assert from 'node:assert/strict';
import { execFile as execFileCallback, spawnSync } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { validateEditPlan } from '../apps/server/src/media/edl-schema.js';
import { executeEditPlanRender, type RenderExecFile } from '../apps/server/src/media/media-render-executor.js';
import { ffprobeArgv } from '../apps/server/src/media/media-preprocessor.js';
import { MEDIA_OUTPUT, buildMediaSandboxDockerArgs, compileFfmpegArgs, validateMediaProbe } from '../apps/server/src/media/render-edl.js';
import { packageSelfMediaArtifacts, type PackageSelfMediaInput, type PackagedSelfMedia, type WechatPublishSpec } from '../apps/server/src/media/self-media-packager.js';
import { publishWechatDraft, resolveWechatCredentials } from '../apps/server/src/media/wechat-draft-publisher.js';

const execFileAsync = promisify(execFileCallback);
const image = `crewos/media-ffmpeg@sha256:${'ab'.repeat(32)}`;
const APP_ID = 'wx-app-id-do-not-leak';
const APP_SECRET = 'app-secret-do-not-leak'; // privacy-check: allow credential synthetic fixture
const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAxAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEwAAQEAAAAAAAAAAAAAAAAAAAAGAQEBAAAAAAAAAAAAAAAAAAAGBxABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIABAAEAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AIsATX9//9k=',
  'base64',
);
const ffmpegReady = spawnSync('ffmpeg', ['-hide_banner', '-version'], { encoding: 'utf8', timeout: 5_000 }).status === 0
  && spawnSync('ffprobe', ['-hide_banner', '-version'], { encoding: 'utf8', timeout: 5_000 }).status === 0;

function summaryBody(mark: string): string {
  const seed = `${mark}先把素材收成可核对的判断，再写清主张、反例和删去的旁支。`;
  const filler = '证据只保留能改变判断的事实，反例写在旁边，参数不进入正文。';
  let body = seed;
  while ([...body].length < 150) body += filler;
  return [...body].slice(0, 150).join('');
}

function draftMarkdown(): string {
  const summary = summaryBody('成稿');
  return [
    `> 本文摘要：${summary}`,
    '',
    '## 判断先于镜头',
    '',
    '成稿保留机制和反例。短视频先给钩子，再给能够推翻钩子的证据，最后收回中心命题。',
    '',
    '## 反证留在能改判断的位置',
    '',
    '没有来源的数字不写进正文。作者栏留空，新草稿成功之后才替换同标题旧稿。',
    '',
    '![结构示意](images/body-01.jpg "结构示意")',
    '',
  ].join('\n');
}

function spec(replaceExistingByTitle = true): WechatPublishSpec {
  return {
    schemaVersion: 1,
    title: '素材先变成判断',
    digest: '先把素材收成可核对的判断，再写竖屏节奏。',
    theme: 'quiet-tech',
    author: '',
    coverImage: { path: 'images/cover.jpg', width: 900, height: 383, alt: '封面' },
    bodyImages: [{ path: 'images/body-01.jpg', width: 1200, height: 800, alt: '结构示意' }],
    replaceExistingByTitle,
  };
}

const editPlan = {
  schemaVersion: 1,
  aspectRatio: '16:9' as const,
  fps: 24 as const,
  clips: [{ source: 'clips/bars.mp4', startSec: 0, endSec: 1 }],
};

function probeJson(width: number, height: number, duration = 1): string {
  return JSON.stringify({
    format: { format_name: 'mov,mp4,m4a', duration: String(duration), size: '128' },
    streams: [
      { codec_type: 'video', codec_name: 'h264', width, height, duration: String(duration) },
      { codec_type: 'audio', codec_name: 'aac', duration: String(duration) },
    ],
  });
}

async function dirs(): Promise<{ root: string; inputs: string; outputs: string }> {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-deliver-'));
  const inputs = await mkdtemp(path.join(root, 'inputs-'));
  const outputs = await mkdtemp(path.join(root, 'outputs-'));
  await mkdir(path.join(inputs, 'clips'));
  await writeFile(path.join(inputs, 'clips/bars.mp4'), 'fixture', { mode: 0o600 });
  await writeFile(path.join(inputs, 'unrelated.txt'), 'not part of the render');
  return { root, inputs, outputs };
}

function mountDir(args: readonly string[], name: 'inputs' | 'outputs'): string {
  const value = args.find(a => a.includes(',target=/' + name));
  assert.ok(value?.startsWith('type=bind,source='));
  return value!.split(',')[1]!.slice('source='.length);
}

function renderExec(outputPath: string, probe: string, writeOutput = true): { exec: RenderExecFile; calls: Array<{ file: string; args: string[] }> } {
  const calls: Array<{ file: string; args: string[] }> = [];
  const exec: RenderExecFile = async (file, args) => {
    calls.push({ file, args: [...args] });
    if (path.basename(file) === 'ffprobe' || args.includes('ffprobe')) return { stdout: probe, stderr: '' };
    const dest = args.includes('ffmpeg') ? path.join(mountDir(args, 'outputs'), MEDIA_OUTPUT.video) : outputPath;
    if (writeOutput) await writeFile(dest, Buffer.from('mp4-bytes'));
    return { stdout: '', stderr: '' };
  };
  return { exec, calls };
}

async function packaged(root: string, replace = true): Promise<{ packaged: PackagedSelfMedia; publishSpec: WechatPublishSpec; inputs: string; outputs: string; assets: string }> {
  const inputs = await mkdtemp(path.join(root, 'inputs-'));
  const outputs = await mkdtemp(path.join(root, 'outputs-'));
  const assets = await mkdtemp(path.join(root, 'assets-'));
  await mkdir(path.join(assets, 'images'));
  await writeFile(path.join(assets, 'images/cover.jpg'), JPEG);
  await writeFile(path.join(assets, 'images/body-01.jpg'), JPEG);
  const publishSpec = spec(replace);
  const input: PackageSelfMediaInput = {
    editPlan,
    wechatMarkdown: draftMarkdown(),
    publishSpec,
    hostInputsDir: inputs,
    hostOutputsDir: outputs,
    image,
  };
  return { packaged: packageSelfMediaArtifacts(input), publishSpec, inputs, outputs, assets };
}

interface RecordedCall { method: string; url: string; body: Buffer; contentType: string }
type MockMode = 'ok' | 'delete-fails' | 'add-fails' | 'upload-fails' | 'ip-blocked' | 'ip-blocked-ipv6';

function pathnameOf(url: string): string {
  return new URL(url, 'http://127.0.0.1').pathname;
}

async function withWechat(mode: MockMode, title: string, run: (base: string, calls: RecordedCall[]) => Promise<void>): Promise<void> {
  const calls: RecordedCall[] = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    const url = req.url ?? '';
    calls.push({ method: req.method ?? '', url, body, contentType: String(req.headers['content-type'] ?? '') });
    const pathname = pathnameOf(url);
    res.setHeader('content-type', 'application/json; charset=utf-8');
    if (mode === 'ip-blocked' && pathname === '/cgi-bin/token') {
      res.end(JSON.stringify({ errcode: 40164, errmsg: 'invalid ip 1.2.3.4 not in whitelist, access_token=SHOULD_NOT_LEAK' }));
      return;
    }
    if (mode === 'ip-blocked-ipv6' && pathname === '/cgi-bin/token') {
      res.end(JSON.stringify({ errcode: 40164, errmsg: 'invalid ip 183.241.206.6 ipv6 ::ffff:183.241.206.6, not in whitelist rid: 6b16c165-15cf5b91-0ac31869' }));
      return;
    }
    if (pathname === '/cgi-bin/token') {
      res.end(JSON.stringify({ access_token: 'token-from-mock', expires_in: 7200 }));
      return;
    }
    if (pathname === '/cgi-bin/draft/batchget') {
      res.end(JSON.stringify({
        total_count: 2,
        item_count: 2,
        item: [
          { media_id: 'old-same', content: { news_item: [{ title }] } },
          { media_id: 'other-title', content: { news_item: [{ title: '另一篇标题' }] } },
        ],
      }));
      return;
    }
    if (pathname === '/cgi-bin/media/uploadimg') {
      if (mode === 'upload-fails') {
        res.end(JSON.stringify({ errcode: 40005, errmsg: 'invalid file' }));
        return;
      }
      res.end(JSON.stringify({ url: 'http://mmbiz.qpic.cn/mmbiz_jpg/body-01/0' }));
      return;
    }
    if (pathname === '/cgi-bin/material/add_material') {
      res.end(JSON.stringify({ media_id: 'thumb-cover' }));
      return;
    }
    if (pathname === '/cgi-bin/draft/add') {
      if (mode === 'add-fails') {
        res.end(JSON.stringify({ errcode: 40113, errmsg: 'invalid draft' }));
        return;
      }
      res.end(JSON.stringify({ media_id: 'new-draft' }));
      return;
    }
    if (pathname === '/cgi-bin/draft/delete') {
      if (mode === 'delete-fails') {
        res.end(JSON.stringify({ errcode: 45009, errmsg: 'delete failed' }));
        return;
      }
      res.end(JSON.stringify({ errcode: 0, errmsg: 'ok' }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ errcode: 404, errmsg: 'missing' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('WECHAT_MOCK_LISTEN');
  try {
    await run(`http://127.0.0.1:${address.port}`, calls);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test('executeEditPlanRender docker mode uses the sandbox argv and rejects shells', async () => {
  const { root, inputs, outputs } = await dirs();
  try {
    const outputPath = path.join(outputs, MEDIA_OUTPUT.video);
    const { exec, calls } = renderExec(outputPath, probeJson(1920, 1080));
    const result = await executeEditPlanRender({
      editPlan, hostInputsDir: inputs, hostOutputsDir: outputs, image, execFileImpl: exec,
    });
    const validated = validateEditPlan(editPlan);
    const compiled = compileFfmpegArgs(validated, { inputsDir: '/inputs', outputsDir: '/outputs' });
    const inputsDir = mountDir(calls[0]!.args, 'inputs');
    const outputsDir = mountDir(calls[0]!.args, 'outputs');
    assert.notEqual(inputsDir, inputs);
    assert.notEqual(outputsDir, outputs);
    assert.equal(path.dirname(inputsDir), path.dirname(outputsDir));
    await assert.rejects(lstat(path.dirname(inputsDir)), /ENOENT/);
    const expected = buildMediaSandboxDockerArgs({
      image, inputsDir, outputsDir, commandArgs: ['ffmpeg', ...compiled.renderArgs],
    });
    const expectedProbe = buildMediaSandboxDockerArgs({
      image, inputsDir, outputsDir, outputsReadOnly: true,
      commandArgs: ['ffprobe', ...ffprobeArgv(`/outputs/${MEDIA_OUTPUT.video}`)],
    });
    assert.equal(calls[0]?.file, 'docker');
    assert.deepEqual(calls[0]?.args, expected);
    assert.equal(calls[0]?.args.includes('sh'), false);
    assert.equal(calls[0]?.args.includes('bash'), false);
    assert.equal(calls[0]?.args.includes('-c'), false);
    assert.equal(calls[0]?.args.includes('--network=none'), true);
    assert.equal(calls[0]?.args.includes('--read-only'), true);
    assert.equal(calls[0]?.args.includes('--cap-drop=ALL'), true);
    assert.equal(calls[0]?.args.includes('--security-opt=no-new-privileges:true'), true);
    assert.equal(calls[0]?.args.includes('--user=65534:65534'), true);
    assert.equal(calls[1]?.file, 'docker');
    assert.deepEqual(calls[1]?.args, expectedProbe);
    assert.equal(calls[1]?.args.includes(`type=bind,source=${outputsDir},target=/outputs,readonly`), true);
    assert.equal(result.mode, 'docker');
    assert.equal(result.outputPath, outputPath);
    assert.equal(result.width, 1920);
    assert.equal(result.height, 1080);
    assert.equal(result.sizeBytes > 0, true);
    assert.equal(result.durationSec > 0, true);
    assert.deepEqual(result.argv, expected);

    const shellCalls: string[] = [];
    await assert.rejects(() => executeEditPlanRender({
      editPlan, hostInputsDir: inputs, hostOutputsDir: outputs, mode: 'local', ffmpegBin: '/bin/bash', image,
      execFileImpl: async (file) => {
        shellCalls.push(file);
        return { stdout: '', stderr: '' };
      },
    }), /MEDIA_RENDER_BINARY/);
    await assert.rejects(() => executeEditPlanRender({
      editPlan, hostInputsDir: inputs, hostOutputsDir: outputs, mode: 'local', ffmpegBin: 'zsh', image,
      execFileImpl: async () => { throw new Error('ran'); },
    }), /MEDIA_RENDER_BINARY/);
    await assert.rejects(() => executeEditPlanRender({
      editPlan, hostInputsDir: inputs, hostOutputsDir: outputs, mode: 'local', ffprobeBin: 'sh', image,
      execFileImpl: async () => { throw new Error('ran'); },
    }), /MEDIA_RENDER_BINARY/);
    await assert.rejects(() => executeEditPlanRender({
      editPlan, hostInputsDir: inputs, hostOutputsDir: outputs, mode: 'docker', dockerBin: '/bin/sh', image,
      execFileImpl: async () => { throw new Error('ran'); },
    }), /MEDIA_RENDER_BINARY/);
    assert.deepEqual(shellCalls, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('executeEditPlanRender keeps original modes during rootless render and publishes only after successful inspection', async () => {
  const { root, inputs, outputs } = await dirs();
  try {
    if (process.platform !== 'win32') {
      await chmod(inputs, 0o700);
      await chmod(outputs, 0o755);
    }
    const outputPath = path.join(outputs, MEDIA_OUTPUT.video);
    const captionsPath = path.join(outputs, MEDIA_OUTPUT.captions);
    const subtitledPlan = {
      ...editPlan,
      subtitles: [{ startSec: 0, endSec: 0.8, text: 'Rootless caption check' }],
    };
    const seenModes: Array<{ step: string; inputsMode: number; outputsMode: number; captionsMode?: number }> = [];
    const exec: RenderExecFile = async (_file, args) => {
      const privateIn = mountDir(args, 'inputs');
      const privateOut = mountDir(args, 'outputs');
      assert.equal(path.dirname(privateIn), path.dirname(privateOut));
      if (process.platform !== 'win32') {
        assert.equal((await lstat(path.dirname(privateIn))).mode & 0o777, 0o700);
        assert.equal((await lstat(privateOut)).mode & 0o777, 0o707);
      }
      assert.deepEqual(await readdir(privateIn), ['clips']);
      assert.equal(await readFile(path.join(privateIn, 'clips/bars.mp4'), 'utf8'), 'fixture');
      const inStat = await lstat(inputs);
      const outStat = await lstat(outputs);
      if (args.includes('ffprobe')) {
        seenModes.push({ step: 'probe', inputsMode: inStat.mode & 0o777, outputsMode: outStat.mode & 0o777 });
        return { stdout: probeJson(1920, 1080), stderr: '' };
      }
      const capStat = await lstat(path.join(privateOut, MEDIA_OUTPUT.captions));
      seenModes.push({
        step: 'render',
        inputsMode: inStat.mode & 0o777,
        outputsMode: outStat.mode & 0o777,
        captionsMode: capStat.mode & 0o777,
      });
      await writeFile(path.join(privateOut, MEDIA_OUTPUT.video), Buffer.from('mp4-bytes'));
      return { stdout: '', stderr: '' };
    };
    await executeEditPlanRender({
      editPlan: subtitledPlan, hostInputsDir: inputs, hostOutputsDir: outputs, mode: 'docker', image, execFileImpl: exec,
    });
    if (process.platform !== 'win32') {
      assert.equal(seenModes[0]?.step, 'render');
      assert.equal(seenModes[0]!.inputsMode, 0o700);
      assert.equal(seenModes[0]!.outputsMode, 0o755);
      assert.equal(seenModes[0]?.captionsMode, 0o644);
      assert.equal(seenModes[1]?.step, 'probe');
      assert.equal((seenModes[1]!.outputsMode & 0o002), 0);
      assert.equal((await lstat(inputs)).mode & 0o777, 0o700);
      assert.equal((await lstat(outputs)).mode & 0o777, 0o755);
    }

    assert.match(await readFile(captionsPath, 'utf8'), /Rootless caption/);
    assert.equal(await readFile(outputPath, 'utf8'), 'mp4-bytes');
    // A failed probe must not replace the previously verified result.
    const probeFailExec: RenderExecFile = async (_file, args) => {
      if (args.includes('ffprobe')) throw new Error('EXEC_FAILED');
      await writeFile(path.join(mountDir(args, 'outputs'), MEDIA_OUTPUT.video), 'failed-render');
      return { stdout: '', stderr: '' };
    };
    await assert.rejects(() => executeEditPlanRender({
      editPlan, hostInputsDir: inputs, hostOutputsDir: outputs, mode: 'docker', image, execFileImpl: probeFailExec,
    }), /MEDIA_RENDER_PROBE/);
    assert.equal(await readFile(outputPath, 'utf8'), 'mp4-bytes');
    assert.deepEqual((await readdir(outputs)).sort(), [MEDIA_OUTPUT.captions, MEDIA_OUTPUT.video].sort());
    if (process.platform !== 'win32') {
      assert.equal((await lstat(inputs)).mode & 0o777, 0o700);
      assert.equal((await lstat(outputs)).mode & 0o777, 0o755);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Docker render rejects linked inputs and linked publication paths without leaving work files', async () => {
  const { root, inputs, outputs } = await dirs();
  try {
    const victim = path.join(root, 'untouched');
    await writeFile(victim, 'original');
    const file = path.join(outputs, MEDIA_OUTPUT.video);
    const { exec, calls } = renderExec(file, probeJson(1920, 1080));
    const run = () => executeEditPlanRender({ editPlan, hostInputsDir: inputs, hostOutputsDir: outputs, image, execFileImpl: exec });
    await symlink(victim, file);
    await assert.rejects(run(), /MEDIA_RENDER_SYMLINK/);
    assert.equal(await readFile(victim, 'utf8'), 'original');
    assert.deepEqual(await readdir(outputs), [MEDIA_OUTPUT.video]);
    await rm(file);
    const src = path.join(inputs, 'clips/bars.mp4');
    await rm(src);
    await symlink(victim, src);
    calls.length = 0;
    await assert.rejects(run(), /MEDIA_RENDER_PATH_ESCAPE/);
    assert.equal(calls.length, 0);
    assert.deepEqual(await readdir(outputs), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('executeEditPlanRender local mode uses host paths and rejects bad probes', async () => {
  const { root, inputs, outputs } = await dirs();
  try {
    const outputPath = path.join(outputs, MEDIA_OUTPUT.video);
    const portrait = {
      ...editPlan,
      aspectRatio: '9:16' as const,
    };
    const { exec, calls } = renderExec(outputPath, probeJson(1080, 1920));
    const result = await executeEditPlanRender({
      editPlan: portrait, hostInputsDir: inputs, hostOutputsDir: outputs, mode: 'local', image, execFileImpl: exec,
    });
    const compiled = compileFfmpegArgs(validateEditPlan(portrait), { inputsDir: inputs, outputsDir: outputs });
    assert.equal(calls[0]?.file, 'ffmpeg');
    assert.deepEqual(calls[0]?.args, compiled.renderArgs);
    assert.equal(calls[0]?.args.includes('-c'), false);
    assert.equal(result.mode, 'local');
    assert.equal(result.width, 1080);
    assert.equal(result.height, 1920);

    const mismatch = renderExec(outputPath, probeJson(100, 100));
    await assert.rejects(() => executeEditPlanRender({
      editPlan, hostInputsDir: inputs, hostOutputsDir: outputs, mode: 'local', image, execFileImpl: mismatch.exec,
    }), /MEDIA_RENDER_RESOLUTION/);
    await rm(outputPath, { force: true });
    const missing = renderExec(outputPath, probeJson(1920, 1080), false);
    await assert.rejects(() => executeEditPlanRender({
      editPlan, hostInputsDir: inputs, hostOutputsDir: outputs, mode: 'local', image, execFileImpl: missing.exec,
    }), /MEDIA_RENDER_OUTPUT_MISSING/);
    const emptyExec: RenderExecFile = async (file) => {
      if (path.basename(file) !== 'ffprobe') await writeFile(outputPath, Buffer.alloc(0));
      return { stdout: probeJson(1920, 1080), stderr: '' };
    };
    await assert.rejects(() => executeEditPlanRender({
      editPlan, hostInputsDir: inputs, hostOutputsDir: outputs, mode: 'local', image, execFileImpl: emptyExec,
    }), /MEDIA_RENDER_OUTPUT_EMPTY/);

    const audioProbe = JSON.stringify({
      format: { format_name: 'mov,mp4', duration: '1', size: '32' },
      streams: [{ codec_type: 'audio', codec_name: 'aac', duration: '1' }],
    });
    const audio = renderExec(outputPath, audioProbe);
    await assert.rejects(() => executeEditPlanRender({
      editPlan, hostInputsDir: inputs, hostOutputsDir: outputs, mode: 'local', image, execFileImpl: audio.exec,
    }), /MEDIA_RENDER_KIND/);
    const zero = renderExec(outputPath, probeJson(1920, 1080, 0));
    await assert.rejects(() => executeEditPlanRender({
      editPlan, hostInputsDir: inputs, hostOutputsDir: outputs, mode: 'local', image, execFileImpl: zero.exec,
    }), /MEDIA_RENDER_DURATION/);

    const outside = path.join(root, 'outside.mp4');
    await writeFile(outside, Buffer.from('x'));
    await rm(outputPath, { force: true });
    await symlink(outside, outputPath);
    const linked = renderExec(outputPath, probeJson(1920, 1080), false);
    await assert.rejects(() => executeEditPlanRender({
      editPlan, hostInputsDir: inputs, hostOutputsDir: outputs, mode: 'local', image, execFileImpl: linked.exec,
    }), /MEDIA_RENDER_SYMLINK/);
    await rm(outputPath, { force: true });

    const inputLink = path.join(root, 'input-link');
    await symlink(inputs, inputLink);
    await assert.rejects(() => executeEditPlanRender({
      editPlan, hostInputsDir: inputLink, hostOutputsDir: outputs, mode: 'local', image,
      execFileImpl: async () => { throw new Error('ran'); },
    }), /MEDIA_RENDER_SYMLINK/);
    await assert.rejects(() => executeEditPlanRender({
      editPlan,
      hostInputsDir: `${inputs}${path.sep}..${path.sep}${path.basename(inputs)}`,
      hostOutputsDir: outputs,
      mode: 'local',
      image,
      execFileImpl: async () => { throw new Error('ran'); },
    }), /MEDIA_RENDER_PATH_ESCAPE/);
    await assert.rejects(() => executeEditPlanRender({
      editPlan, hostInputsDir: path.join(root, 'missing-inputs'), hostOutputsDir: outputs, mode: 'local', image,
      execFileImpl: async () => { throw new Error('ran'); },
    }), /MEDIA_RENDER_INPUT_DIR/);
    await assert.rejects(() => executeEditPlanRender({
      editPlan: { schemaVersion: 2 }, hostInputsDir: inputs, hostOutputsDir: outputs, mode: 'local', image,
      execFileImpl: async () => { throw new Error('ran'); },
    }), /EDL_INVALID_SCHEMA_VERSION/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('local ffmpeg renders a one-second color bar', { skip: ffmpegReady ? false : 'ffmpeg and ffprobe are not installed', timeout: 20_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-ffmpeg-'));
  try {
    const inputs = path.join(root, 'inputs');
    const outputs = path.join(root, 'outputs');
    await mkdir(path.join(inputs, 'clips'), { recursive: true });
    await mkdir(outputs);
    const clip = path.join(inputs, 'clips/bars.mp4');
    await execFileAsync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=24',
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
      '-t', '1', '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest', clip,
    ], { timeout: 10_000 });
    const plan = { ...editPlan, clips: [{ source: 'clips/bars.mp4', startSec: 0, endSec: 0.4 }] };
    const result = await executeEditPlanRender({
      editPlan: plan, hostInputsDir: inputs, hostOutputsDir: outputs, mode: 'local', image, timeoutMs: 15_000,
    });
    assert.equal(result.mode, 'local');
    assert.equal(result.width, 1920);
    assert.equal(result.height, 1080);
    assert.equal(result.sizeBytes > 0, true);
    assert.equal(result.durationSec > 0, true);
    assert.equal(result.elapsedMs < 2_000, true);
    const probed = await execFileAsync('ffprobe', ffprobeArgv(result.outputPath), { timeout: 5_000, encoding: 'utf8' });
    const report = validateMediaProbe(probed.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.summary?.width, 1920);
    assert.equal(report.summary?.height, 1080);
    assert.equal((report.summary?.durationSec ?? 0) > 0, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('publishWechatDraft creates a utf-8 draft before deleting the old same title', async () => {
  assert.equal(JPEG[0], 0xff);
  assert.equal(JPEG[1], 0xd8);
  assert.equal(JPEG[2], 0xff);
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-wechat-'));
  try {
    const built = await packaged(root, true);
    await withWechat('ok', built.publishSpec.title, async (apiBaseUrl, calls) => {
      const result = await publishWechatDraft({
        packaged: built.packaged,
        publishSpec: built.publishSpec,
        assetsDir: built.assets,
        credentials: { appId: APP_ID, appSecret: APP_SECRET },
        env: {},
        apiBaseUrl,
      });
      const paths = calls.map((call) => pathnameOf(call.url));
      assert.deepEqual(paths, [
        '/cgi-bin/token',
        '/cgi-bin/draft/batchget',
        '/cgi-bin/media/uploadimg',
        '/cgi-bin/material/add_material',
        '/cgi-bin/draft/add',
        '/cgi-bin/draft/delete',
      ]);
      const token = new URL(calls[0]?.url ?? '', apiBaseUrl);
      assert.equal(token.searchParams.get('grant_type'), 'client_credential');
      assert.equal(token.searchParams.get('appid'), APP_ID);
      assert.equal(token.searchParams.get('secret'), APP_SECRET);
      assert.equal(calls[1]?.body.toString('utf8'), '{"offset":0,"count":20,"no_content":1}');
      assert.match(calls[2]?.contentType ?? '', /multipart\/form-data/);
      assert.equal((calls[2]?.body.includes(Buffer.from('name="media"')) ?? false), true);
      assert.equal(calls[3]?.url.includes('type=image'), true);
      assert.equal(calls[3]?.url.includes('/material/add_material'), true);
      const raw = calls[4]?.body.toString('utf8') ?? '';
      const article = (JSON.parse(raw) as { articles: Array<Record<string, unknown>> }).articles[0];
      assert.equal(article?.author, '');
      assert.equal(article?.thumb_media_id, 'thumb-cover');
      assert.equal(article?.need_open_comment, 0);
      assert.equal(article?.only_fans_can_comment, 0);
      assert.equal(raw.includes('素材先变成判断'), true);
      assert.equal(raw.includes('\\u7d20'), false);
      assert.equal(String(article?.content).includes('http://mmbiz.qpic.cn/mmbiz_jpg/body-01/0'), true);
      assert.equal(String(article?.content).includes('images/body-01.jpg'), false);
      assert.equal(JSON.parse(calls[5]?.body.toString('utf8') ?? '{}').media_id, 'old-same');
      assert.equal(paths.indexOf('/cgi-bin/draft/add') < paths.indexOf('/cgi-bin/draft/delete'), true);
      assert.equal(paths.filter((item) => item === '/cgi-bin/draft/delete').length, 1);
      assert.equal(result.mediaId, 'new-draft');
      assert.equal(result.thumbMediaId, 'thumb-cover');
      assert.equal(result.uploadedBodyImages['images/body-01.jpg'], 'http://mmbiz.qpic.cn/mmbiz_jpg/body-01/0');
      assert.deepEqual(result.replacedDraftIds, ['old-same']);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.title, '素材先变成判断');
      assert.equal(result.replacePolicy, 'create_then_delete_old_same_title');
      const visible = JSON.stringify(result);
      assert.equal(visible.includes(APP_SECRET), false);
      assert.equal(visible.includes(APP_ID), false);
      assert.equal(visible.includes('token-from-mock'), false);
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('draft delete failure is a warning and add failure does not delete', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-wechat-fail-'));
  try {
    const built = await packaged(root, true);
    const input = {
      packaged: built.packaged,
      publishSpec: built.publishSpec,
      assetsDir: built.assets,
      credentials: { appId: APP_ID, appSecret: APP_SECRET },
      env: {},
    };
    await withWechat('delete-fails', built.publishSpec.title, async (apiBaseUrl, calls) => {
      const result = await publishWechatDraft({ ...input, apiBaseUrl });
      assert.equal(result.mediaId, 'new-draft');
      assert.deepEqual(result.replacedDraftIds, []);
      assert.deepEqual(result.warnings, ['WECHAT_DRAFT_DELETE_FAILED:old-same']);
      const paths = calls.map((call) => pathnameOf(call.url));
      assert.equal(paths.includes('/cgi-bin/draft/add'), true);
      assert.equal(paths.indexOf('/cgi-bin/draft/add') < paths.lastIndexOf('/cgi-bin/draft/delete'), true);
      assert.equal(JSON.stringify(result).includes(APP_SECRET), false);
    });
    await withWechat('add-fails', built.publishSpec.title, async (apiBaseUrl, calls) => {
      await assert.rejects(() => publishWechatDraft({ ...input, apiBaseUrl }), /WECHAT_API_40113/);
      assert.equal(calls.some((call) => pathnameOf(call.url) === '/cgi-bin/draft/delete'), false);
      assert.equal(calls.some((call) => pathnameOf(call.url) === '/cgi-bin/draft/add'), true);
    });
    await withWechat('upload-fails', built.publishSpec.title, async (apiBaseUrl, calls) => {
      await assert.rejects(() => publishWechatDraft({ ...input, apiBaseUrl }), /WECHAT_API_40005/);
      const paths = calls.map((call) => pathnameOf(call.url));
      assert.equal(paths.includes('/cgi-bin/draft/add'), false);
      assert.equal(paths.includes('/cgi-bin/draft/delete'), false);
    });
    const only = await packaged(root, false);
    await withWechat('ok', only.publishSpec.title, async (apiBaseUrl, calls) => {
      const result = await publishWechatDraft({
        packaged: only.packaged,
        publishSpec: only.publishSpec,
        assetsDir: only.assets,
        credentials: { appId: APP_ID, appSecret: APP_SECRET },
        env: {},
        apiBaseUrl,
      });
      assert.equal(result.replacePolicy, 'create_only');
      assert.deepEqual(result.replacedDraftIds, []);
      assert.equal(calls.some((call) => pathnameOf(call.url) === '/cgi-bin/draft/delete'), false);
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('wechat publisher fails closed without network and redacts the IP whitelist error', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-wechat-closed-'));
  try {
    const built = await packaged(root, true);
    let fetches = 0;
    const fetchImpl: typeof fetch = async () => {
      fetches += 1;
      throw new Error('should-not-fetch');
    };
    const baseInput = {
      packaged: built.packaged,
      publishSpec: built.publishSpec,
      assetsDir: built.assets,
      credentials: { appId: APP_ID, appSecret: APP_SECRET },
      env: {},
      fetchImpl,
      apiBaseUrl: 'https://api.weixin.qq.com',
    };
    await assert.rejects(() => publishWechatDraft({
      ...baseInput,
      packaged: {
        ...built.packaged,
        draftPayload: { ...built.packaged.draftPayload, author: '编辑' as '' },
      },
    }), /WECHAT_AUTHOR_INVALID/);
    await assert.rejects(() => publishWechatDraft({
      ...baseInput,
      packaged: { ...built.packaged, wechatValidation: { ...built.packaged.wechatValidation, ok: false } },
    }), /WECHAT_ARTICLE_INVALID/);
    await assert.rejects(() => publishWechatDraft({ ...baseInput, apiBaseUrl: 'http://example.com' }), /WECHAT_API_BASE_INVALID/);
    await assert.rejects(() => publishWechatDraft({
      ...baseInput,
      publishSpec: { ...built.publishSpec, bodyImages: [{ path: '../secret.jpg', width: 1200, height: 800 }] },
    }), /WECHAT_INVALID_ASSET_PATH/);
    await rm(path.join(built.assets, 'images/body-01.jpg'));
    await assert.rejects(() => publishWechatDraft(baseInput), /WECHAT_ASSET_MISSING/);
    await writeFile(path.join(built.assets, 'images/body-01.jpg'), Buffer.from('not-a-jpeg'));
    await assert.rejects(() => publishWechatDraft(baseInput), /WECHAT_ASSET_TYPE/);
    await writeFile(path.join(built.assets, 'images/body-01.jpg'), JPEG);
    const outside = path.join(root, 'outside.jpg');
    await writeFile(outside, JPEG);
    await rm(path.join(built.assets, 'images/body-01.jpg'));
    await symlink(outside, path.join(built.assets, 'images/body-01.jpg'));
    await assert.rejects(() => publishWechatDraft(baseInput), /WECHAT_ASSET_SYMLINK/);
    await rm(path.join(built.assets, 'images/body-01.jpg'));
    await writeFile(path.join(built.assets, 'images/body-01.jpg'), Buffer.concat([JPEG, Buffer.alloc(10 * 1024 * 1024)]));
    await assert.rejects(() => publishWechatDraft(baseInput), /WECHAT_ASSET_TOO_LARGE/);
    assert.equal(fetches, 0);
    await writeFile(path.join(built.assets, 'images/body-01.jpg'), JPEG);

    await withWechat('ip-blocked', built.publishSpec.title, async (apiBaseUrl) => {
      await assert.rejects(() => publishWechatDraft({
        ...baseInput,
        apiBaseUrl,
        fetchImpl: undefined,
      }), (error: unknown) => {
        const text = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
        assert.match(text, /WECHAT_IP_NOT_WHITELISTED:1\.2\.3\.4/);
        assert.equal(text.includes(APP_SECRET), false);
        assert.equal(text.includes(APP_ID), false);
        assert.equal(text.includes('SHOULD_NOT_LEAK'), false);
        assert.equal(text.includes('token-from-mock'), false);
        return true;
      });
    });
    await withWechat('ip-blocked-ipv6', built.publishSpec.title, async (apiBaseUrl) => {
      await assert.rejects(() => publishWechatDraft({
        ...baseInput,
        apiBaseUrl,
        fetchImpl: undefined,
      }), (error: unknown) => {
        const text = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
        assert.match(text, /WECHAT_IP_NOT_WHITELISTED:183\.241\.206\.6/);
        assert.equal(text.includes(APP_SECRET), false);
        assert.equal(text.includes(APP_ID), false);
        assert.equal(text.includes('6b16c165'), false);
        return true;
      });
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('resolveWechatCredentials prefers env, then a config file, and rejects symlink or missing values', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-wechat-config-'));
  try {
    const file = path.join(root, 'config');
    await writeFile(file, 'export WECHAT_APPID=file-app\nWECHAT_APPSECRET="file-secret-value"\n# note\n', { mode: 0o600 });
    const fromEnv = await resolveWechatCredentials({
      env: {
        WECHAT_APPID: 'env-app',
        WECHAT_APPSECRET: 'env-secret-value',
        CREWOS_WECHAT_CONFIG_PATH: path.join(root, 'missing'),
      },
    });
    assert.equal(fromEnv.appId, 'env-app');
    assert.equal(fromEnv.appSecret, 'env-secret-value');
    const fromFile = await resolveWechatCredentials({ env: { CREWOS_WECHAT_CONFIG_PATH: file } });
    assert.equal(fromFile.appId, 'file-app');
    assert.equal(fromFile.appSecret, 'file-secret-value');
    const mixed = await resolveWechatCredentials({
      env: { WECHAT_APPID: 'env-app' },
      configPath: file,
    });
    assert.equal(mixed.appId, 'env-app');
    assert.equal(mixed.appSecret, 'file-secret-value');
    await assert.rejects(() => resolveWechatCredentials({ env: {}, configPath: path.join(root, 'missing') }), /WECHAT_CREDENTIALS_MISSING/);
    const secretFile = path.join(root, 'secret-target');
    await writeFile(secretFile, 'WECHAT_APPID=wx\nWECHAT_APPSECRET=symlink-secret-value\n');
    const link = path.join(root, 'config-link');
    await symlink(secretFile, link);
    await assert.rejects(() => resolveWechatCredentials({ env: {}, configPath: link }), (error: unknown) => {
      const text = error instanceof Error ? error.message : String(error);
      assert.equal(text, 'WECHAT_CONFIG_SYMLINK');
      assert.equal(text.includes('symlink-secret-value'), false);
      return true;
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('self-media-deliver dry-run prints a plan and does not execute ffmpeg or WeChat', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-deliver-cli-'));
  try {
    const artifacts = path.join(root, 'artifacts');
    const inputs = await mkdtemp(path.join(root, 'inputs-'));
    const outputs = await mkdtemp(path.join(root, 'outputs-'));
    const assets = await mkdtemp(path.join(root, 'assets-'));
    await mkdir(path.join(artifacts, 'video'), { recursive: true });
    await mkdir(path.join(artifacts, 'article'), { recursive: true });
    await writeFile(path.join(artifacts, 'video/edit-plan.json'), `${JSON.stringify(editPlan)}\n`);
    await writeFile(path.join(artifacts, 'article/wechat-draft.md'), draftMarkdown());
    await writeFile(path.join(artifacts, 'article/publish-spec.json'), `${JSON.stringify(spec(true))}\n`);
    const { stdout, stderr } = await execFileAsync(process.execPath, [
      path.resolve('scripts/self-media-deliver.mjs'),
      '--artifacts-dir', artifacts,
      '--inputs-dir', inputs,
      '--outputs-dir', outputs,
      '--assets-dir', assets,
      '--image', image,
    ], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, WECHAT_APPID: '', WECHAT_APPSECRET: '' } });
    const summary = JSON.parse(stdout) as Record<string, unknown>;
    assert.equal(stderr, '');
    assert.equal(summary.dryRun, true);
    assert.equal(summary.rendered, false);
    assert.equal(summary.published, false);
    assert.equal(summary.author, '');
    assert.equal(summary.title, '素材先变成判断');
    assert.equal(summary.replacePolicy, 'create_then_delete_old_same_title');
    assert.equal(summary.wechatValidationOk, true);
    assert.equal(summary.ffmpegBinary, 'ffmpeg');
    assert.equal(summary.sandboxNetworkNone, true);
    assert.equal(summary.sandboxReadOnly, true);
    assert.equal(summary.sandboxCapDropAll, true);
    assert.equal(summary.sandboxNoNewPrivileges, true);
    assert.equal(summary.sandboxUser, true);
    assert.equal(stdout.includes(APP_SECRET), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
