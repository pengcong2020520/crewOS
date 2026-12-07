#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function fail(code) {
  throw new Error(code);
}

function publicMessage(error) {
  const message = error instanceof Error ? error.message.split('\n')[0] ?? '' : '';
  if (/^(?:WECHAT_|MEDIA_|EDL_|DELIVER_)/.test(message) && message.length < 240) return message;
  return 'DELIVER_FAILED';
}

function parseArgs(argv) {
  const args = {
    render: false,
    publishWechat: false,
    mode: 'docker',
  };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--render' || flag === '--publish-wechat') {
      if (seen.has(flag)) fail('DELIVER_ARG_INVALID');
      seen.add(flag);
      if (flag === '--render') args.render = true;
      else args.publishWechat = true;
      continue;
    }
    if (flag === '--artifacts-dir' || flag === '--inputs-dir' || flag === '--outputs-dir'
      || flag === '--assets-dir' || flag === '--mode' || flag === '--image') {
      if (seen.has(flag)) fail('DELIVER_ARG_INVALID');
      seen.add(flag);
      const value = argv[index + 1];
      if (typeof value !== 'string' || value === '' || value.startsWith('--')) fail('DELIVER_ARG_INVALID');
      index += 1;
      if (flag === '--artifacts-dir') args.artifactsDir = value;
      else if (flag === '--inputs-dir') args.inputsDir = value;
      else if (flag === '--outputs-dir') args.outputsDir = value;
      else if (flag === '--assets-dir') args.assetsDir = value;
      else if (flag === '--mode') args.mode = value;
      else args.image = value;
      continue;
    }
    fail('DELIVER_ARG_INVALID');
  }
  if (!args.artifactsDir || !args.inputsDir || !args.outputsDir || !args.assetsDir || !args.image) fail('DELIVER_ARG_MISSING');
  if (args.mode !== 'docker' && args.mode !== 'local') fail('DELIVER_MODE_INVALID');
  return args;
}

function inside(rootDir, relativePath) {
  const full = path.resolve(rootDir, relativePath);
  const relative = path.relative(rootDir, full);
  if (relative.startsWith('..') || path.isAbsolute(relative)) fail('DELIVER_PATH_ESCAPE');
  return full;
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    fail('DELIVER_ARTIFACT_INVALID');
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const artifactsDir = path.resolve(args.artifactsDir);
  const hostInputsDir = path.resolve(args.inputsDir);
  const hostOutputsDir = path.resolve(args.outputsDir);
  const assetsDir = path.resolve(args.assetsDir);
  const editPlan = await readJson(inside(artifactsDir, 'video/edit-plan.json'));
  let wechatMarkdown = '';
  try {
    wechatMarkdown = await readFile(inside(artifactsDir, 'article/wechat-draft.md'), 'utf8');
  } catch (error) {
    if (error instanceof Error && error.message === 'DELIVER_PATH_ESCAPE') throw error;
    fail('DELIVER_ARTIFACT_INVALID');
  }
  const publishSpec = await readJson(inside(artifactsDir, 'article/publish-spec.json'));
  const { packageSelfMediaArtifacts } = await import(pathToFileURL(path.join(root, 'dist/apps/server/src/media/self-media-packager.js')).href);
  const packaged = packageSelfMediaArtifacts({
    editPlan,
    wechatMarkdown,
    publishSpec,
    hostInputsDir,
    hostOutputsDir,
    image: args.image,
    assetsDir: '.',
  });
  const summary = {
    dryRun: !args.render && !args.publishWechat,
    rendered: false,
    published: false,
    title: packaged.draftPayload.title,
    author: packaged.draftPayload.author,
    replacePolicy: packaged.draftPayload.replacePolicy,
    wechatValidationOk: packaged.wechatValidation.ok === true,
    mode: args.mode,
    imagePinned: packaged.dockerArgv.includes(args.image),
    ffmpegBinary: packaged.ffmpegArgv[0],
    sandboxNetworkNone: packaged.dockerArgv.includes('--network=none'),
    sandboxReadOnly: packaged.dockerArgv.includes('--read-only'),
    sandboxCapDropAll: packaged.dockerArgv.includes('--cap-drop=ALL'),
    sandboxNoNewPrivileges: packaged.dockerArgv.includes('--security-opt=no-new-privileges:true'),
    sandboxUser: packaged.dockerArgv.includes('--user=65534:65534'),
  };
  if (!args.render && !args.publishWechat) return summary;
  if (args.render) {
    const { executeEditPlanRender } = await import(pathToFileURL(path.join(root, 'dist/apps/server/src/media/media-render-executor.js')).href);
    const rendered = await executeEditPlanRender({
      editPlan,
      hostInputsDir,
      hostOutputsDir,
      mode: args.mode,
      image: args.image,
    });
    summary.rendered = true;
    summary.render = {
      outputPath: rendered.outputPath,
      sizeBytes: rendered.sizeBytes,
      durationSec: rendered.durationSec,
      width: rendered.width,
      height: rendered.height,
      mode: rendered.mode,
      elapsedMs: rendered.elapsedMs,
    };
  }
  if (args.publishWechat) {
    const { publishWechatDraft } = await import(pathToFileURL(path.join(root, 'dist/apps/server/src/media/wechat-draft-publisher.js')).href);
    const published = await publishWechatDraft({
      packaged,
      publishSpec,
      assetsDir,
    });
    summary.published = true;
    summary.wechat = published;
  }
  return summary;
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) {
  main().then((summary) => {
    process.stdout.write(`${JSON.stringify(summary)}\n`);
  }).catch((error) => {
    process.stderr.write(`${publicMessage(error)}\n`);
    process.exitCode = 1;
  });
}
