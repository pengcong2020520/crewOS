import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { LarkChannel, NormalizedMessage } from '@larksuiteoapi/node-sdk';
import type { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { connectBusinessChannel } from '../apps/server/src/gateway/lark-channel.js';
import type { EditPlanRenderResult } from '../apps/server/src/media/media-render-executor.js';
import {
  createSelfMediaChannelHooks,
  createSelfMediaDeliveryConfigFromEnv,
  deliverSelfMediaProject,
  formatSelfMediaDeliveryReceipt,
  publicMediaErrorCode,
  type SelfMediaDeliveryConfig,
} from '../apps/server/src/media/self-media-feishu-delivery.js';
import { extractInboxMediaRefs, ingestInboxMediaForProject } from '../apps/server/src/media/self-media-inbox-hook.js';
import { createPinnedDockerProbeRunner } from '../apps/server/src/media/self-media-docker-probe.js';
import type { PublishedWechatDraft } from '../apps/server/src/media/wechat-draft-publisher.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';
import { WorkflowRunner as WorkflowRunnerClass, type RoleExecutor } from '../apps/server/src/engine/workflow.js';
import { CrewDb } from '../apps/server/src/store/db.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { durablePiMockExecutor } from './helpers/offline-pi.js';

const image = `crewos/media-ffmpeg@sha256:${'ab'.repeat(32)}`;
const SECRET = 'wx-secret-do-not-leak-9f3a';
const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAxAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEwAAQEAAAAAAAAAAAAAAAAAAAAGAQEBAAAAAAAAAAAAAAAAAAAGBxABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIABAAEAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AIsATX9//9k=',
  'base64',
);

function summaryBody(mark: string): string {
  const seed = `${mark}先把素材收成可核对的判断，再写清主张、反例和删去的旁支。`;
  const filler = '证据只保留能改变判断的事实，反例写在旁边，参数不进入正文。';
  let body = seed;
  while ([...body].length < 150) body += filler;
  return [...body].slice(0, 150).join('');
}

function draftMarkdown(mark = '成稿'): string {
  const summary = summaryBody(mark);
  return [
    `> 本文摘要：${summary}`,
    '',
    '## 判断先于镜头',
    '',
    `${mark}保留机制和反例。短视频先给钩子，再给能够推翻钩子的证据，最后收回中心命题。`,
    '',
    '## 反证留在能改判断的位置',
    '',
    '没有来源的数字不写进正文。作者栏留空，新草稿成功之后才替换同标题旧稿。',
    '',
    '![结构示意](images/body-01.jpg "结构示意")',
    '',
  ].join('\n');
}

const questions = JSON.stringify([{
  id: 'aspect',
  question: '短视频画幅用哪一种？',
  reason: '画幅决定剪辑分辨率和封面安全区。',
  options: [{ key: 'A', label: '9:16 竖屏' }, { key: 'B', label: '16:9 横屏' }],
  default_option: 'A',
}]);

const editPlan = {
  schemaVersion: 1,
  aspectRatio: '9:16',
  fps: 30,
  clips: [
    { source: 'clips/hook.mp4', startSec: 0, endSec: 4.5, transition: 'cut' },
    { source: 'clips/proof.mp4', startSec: 1, endSec: 8, transition: 'fade', trimSilence: true },
  ],
  subtitles: [{ startSec: 0.4, endSec: 3.2, text: '先把素材收成可核对的判断' }],
  titleCard: { text: '素材怎么变成成片', durationSec: 2 },
  coverFrameSec: 1,
};

const publishSpec = {
  schemaVersion: 1,
  title: '素材先变成判断',
  digest: '先把素材收成可核对的判断，再写竖屏节奏。',
  theme: 'quiet-tech',
  author: '',
  coverImage: { path: 'images/cover.jpg', width: 900, height: 383, alt: '封面' },
  bodyImages: [{ path: 'images/body-01.jpg', width: 1200, height: 800, alt: '结构示意' }],
  replaceExistingByTitle: true,
};

function config(patch: Partial<SelfMediaDeliveryConfig> = {}): SelfMediaDeliveryConfig {
  return { renderEnabled: false, wechatPublishEnabled: false, ...patch };
}

async function writeImages(dir: string): Promise<void> {
  await mkdir(path.join(dir, 'images'), { recursive: true });
  await writeFile(path.join(dir, 'images/cover.jpg'), JPEG);
  await writeFile(path.join(dir, 'images/body-01.jpg'), JPEG);
}

async function writeArtifacts(root: string, projectId: string, mark = '成稿'): Promise<void> {
  const artifacts = path.join(root, 'workspace', projectId, 'artifacts');
  await mkdir(path.join(artifacts, 'video'), { recursive: true });
  await mkdir(path.join(artifacts, 'article'), { recursive: true });
  await writeFile(path.join(artifacts, 'video/edit-plan.json'), `${JSON.stringify(editPlan)}\n`);
  await writeFile(path.join(artifacts, 'article/wechat-draft.md'), draftMarkdown(mark));
  await writeFile(path.join(artifacts, 'article/publish-spec.json'), `${JSON.stringify(publishSpec)}\n`);
}

async function artifactHashes(root: string, projectId: string): Promise<string[]> {
  const artifacts = path.join(root, 'workspace', projectId, 'artifacts');
  const files = ['video/edit-plan.json', 'article/wechat-draft.md', 'article/publish-spec.json'];
  const hashes: string[] = [];
  for (const file of files) hashes.push(createHash('sha256').update(await readFile(path.join(artifacts, file))).digest('hex'));
  return hashes;
}

function renderResult(root: string): EditPlanRenderResult {
  return {
    outputPath: path.join(root, 'HOST_ONLY', 'final-video.mp4'),
    sizeBytes: 4096,
    durationSec: 4.5,
    width: 1080,
    height: 1920,
    mode: 'docker',
    argv: ['docker', SECRET],
    elapsedMs: 18,
  };
}

function publishedDraft(): PublishedWechatDraft {
  return {
    mediaId: 'draft-media-1',
    thumbMediaId: 'thumb-1',
    uploadedBodyImages: { 'images/body-01.jpg': 'http://mmbiz.qpic.cn/body' },
    replacedDraftIds: ['old-1', 'old-2'],
    warnings: [`KEEP_WARNING`, `${SECRET}-warning`],
    title: '素材先变成判断',
    replacePolicy: 'create_then_delete_old_same_title',
  };
}

function assertNoLeak(text: string, root: string): void {
  assert.equal(text.includes(SECRET), false);
  assert.equal(text.includes(root), false);
  assert.equal(text.includes('HOST_ONLY'), false);
  assert.equal(/\/(?:Users|home|private|var|tmp)\//.test(text), false);
}

async function openProject(packId = 'self-media-studio'): Promise<{ root: string; db: CrewDb; projectId: string }> {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-feishu-media-'));
  const db = new CrewDb(path.join(root, 'crewos.sqlite'));
  const pack = await loadCrewPack(path.resolve('crews', packId));
  const project = db.createProject({
    title: '自媒体', demand: '把素材剪成竖屏', chatId: 'chat', rootId: 'root', ownerId: 'owner',
    packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: await hashPack(pack.dir),
    entryNodeId: pack.workflow.entry, budgetLimitUsd: 2.5, stepLimitUsd: 0.45,
  });
  return { root, db, projectId: project.id };
}

test('env flags stay opt-in and only 1 or true enables WeChat', () => {
  const unset = createSelfMediaDeliveryConfigFromEnv({});
  assert.equal(unset.renderEnabled, false);
  assert.equal(unset.wechatPublishEnabled, false);
  assert.equal(unset.hostInputsDir, undefined);
  assert.deepEqual(createSelfMediaChannelHooks({}), {});
  assert.equal(createSelfMediaDeliveryConfigFromEnv({ CREWOS_WECHAT_PUBLISH_ENABLED: 'yes' }).wechatPublishEnabled, false);
  assert.deepEqual(Object.keys(createSelfMediaChannelHooks({ CREWOS_WECHAT_PUBLISH_ENABLED: '0' })), []);
  assert.deepEqual(createSelfMediaChannelHooks({ CREWOS_MEDIA_FFMPEG_IMAGE: image }), {});
  assert.deepEqual(createSelfMediaChannelHooks({ CREWOS_MEDIA_INBOX_DIR: path.resolve('/tmp/crewos-media-inbox') }), {});
  assert.deepEqual(createSelfMediaChannelHooks({ CREWOS_MEDIA_INBOX_DIR: path.resolve('/tmp/crewos-media-inbox'),
    CREWOS_WECHAT_PUBLISH_ENABLED: 'true' }), {});
  const publishOnly = createSelfMediaChannelHooks({ CREWOS_WECHAT_PUBLISH_ENABLED: 'true' });
  assert.equal(typeof publishOnly.selfMediaDelivery, 'function');
  assert.equal(publishOnly.selfMediaInbox, undefined);
  const inbox = path.resolve('/tmp/crewos-media-inbox');
  const ready = createSelfMediaDeliveryConfigFromEnv({
    CREWOS_MEDIA_INBOX_DIR: inbox,
    CREWOS_MEDIA_FFMPEG_IMAGE: image,
    CREWOS_WECHAT_PUBLISH_ENABLED: '1',
    CREWOS_WECHAT_CONFIG_PATH: path.join(inbox, 'wechat.conf'),
  });
  assert.equal(ready.renderEnabled, true);
  assert.equal(ready.wechatPublishEnabled, true);
  assert.equal(ready.ffmpegImage, image);
  assert.equal(ready.hostInputsDir, inbox);
  const badImage = createSelfMediaDeliveryConfigFromEnv({
    CREWOS_MEDIA_INBOX_DIR: inbox,
    CREWOS_MEDIA_FFMPEG_IMAGE: 'crewos/media-ffmpeg:latest',
  });
  assert.equal(badImage.renderEnabled, false);
  assert.equal(badImage.renderUnavailableCode, 'MEDIA_IMAGE_NOT_PINNED');
  assert.equal(publicMediaErrorCode(new Error(`WECHAT_IP_NOT_WHITELISTED:183.241.206.6 ${SECRET}`)),
    'WECHAT_IP_NOT_WHITELISTED:183.241.206.6');
  assert.equal(publicMediaErrorCode(new Error(`MEDIA_RENDER_FAILED ${SECRET}`)), 'MEDIA_RENDER_FAILED');
});

test('pinned Docker inbox probe uses two network-off image commands', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-probe-test-'));
  const inbox = path.join(root, 'inbox');
  await mkdir(inbox);
  await writeFile(path.join(inbox, 'testsrc-av.mp4'), 'target-bytes');
  await writeFile(path.join(inbox, 'sibling-private.mp4'), 'private-bytes');
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  const probe = createPinnedDockerProbeRunner(image, {
    dockerBin: '/usr/bin/docker',
    stagingRoot: path.join(root, 'stage'),
    execFileImpl: async (file, args) => {
      calls.push({ file, args });
      const mount = args[args.indexOf('--mount') + 1]!;
      const source = mount.match(/source=([^,]+)/)?.[1];
      assert.ok(source);
      assert.deepEqual(await readdir(source), ['testsrc-av.mp4']);
      assert.equal(await readFile(path.join(source, 'testsrc-av.mp4'), 'utf8'), 'target-bytes');
      return args.includes('ffprobe')
        ? { stdout: JSON.stringify({ format: { duration: '4.000' }, streams: [
          { codec_type: 'video', codec_name: 'h264', width: 360, height: 640 },
          { codec_type: 'audio', codec_name: 'aac' },
        ] }), stderr: '' }
        : { stdout: '', stderr: 'silence_start: 1\nsilence_end: 1.5\n' };
    },
  });
  const snapshot = await probe(path.join(inbox, 'testsrc-av.mp4'));
  assert.equal(snapshot.kind, 'video');
  assert.equal(snapshot.durationSec, 4);
  assert.deepEqual(snapshot.silences, [{ startSec: 1, endSec: 1.5 }]);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.file, '/usr/bin/docker');
    assert.ok(call.args.includes('--network=none'));
    assert.ok(call.args.includes('--read-only'));
    assert.ok(call.args.includes('--cap-drop=ALL'));
    assert.ok(call.args.includes('--user=65534:65534'));
    assert.ok(call.args.includes('--pull=never'));
    assert.ok(call.args.includes(image));
    assert.ok(call.args.some((arg) => arg.startsWith(`type=bind,source=${root}/stage/probe-`)
      && arg.endsWith(',target=/inputs,readonly')));
    assert.equal(call.args.some((arg) => arg.includes(inbox)), false);
    assert.ok(call.args.includes('/inputs/testsrc-av.mp4'));
  }
  assert.deepEqual(calls.map((call) => call.args.at(call.args.indexOf(image) + 1)), ['ffprobe', 'ffmpeg']);
  assert.throws(() => createPinnedDockerProbeRunner('crewos/media-ffmpeg:latest'), /MEDIA_IMAGE_NOT_PINNED/);
  assert.throws(() => createPinnedDockerProbeRunner(image, { dockerBin: '/bin/sh' }), /MEDIA_PROBE_BINARY/);
  await rm(root, { recursive: true, force: true });
});

test('finished self-media workflow delivers once, then replays without rendering or publishing again', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-self-media-feishu-'));
  const pack = await loadCrewPack(path.resolve('crews/self-media-studio'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const calls = { render: 0, publish: 0 };
  try {
    const project = db.createProject({
      title: '自媒体样例', demand: '把这段素材剪成竖屏，并写成公众号', chatId: 'self-media-chat',
      rootId: 'self-media-root', ownerId: 'owner', packId: pack.manifest.id, packVersion: pack.manifest.version,
      packHash: await hashPack(pack.dir), entryNodeId: pack.workflow.entry, budgetLimitUsd: 2.5, stepLimitUsd: 0.45,
    });
    let outlines = 0;
    let drafts = 0;
    let audits = 0;
    const executor: RoleExecutor = durablePiMockExecutor(db, async ({ node }) => {
      const artifacts: Record<string, string> = {};
      if (node.id === 'decompose_and_outline') {
        const mark = outlines++ === 0 ? '初稿' : '修订稿';
        artifacts.media_outline = `# 大纲\n\n## 四层卡\n写作风格来自素材原话。\n\n## 章节判断\n证据不足就收窄命题。\n\n## 短视频节奏\n钩子、反例、收束。\n\n版本：${mark}\n`;
        artifacts.clarify_questions = questions;
      } else if (node.id === 'author_video_edl') {
        artifacts.video_edl = `${JSON.stringify(editPlan)}\n`;
        artifacts.video_script = '# 分镜\n\n第一镜用开场原话，第二镜承接反例。\n';
      } else if (node.id === 'draft_wechat_article') {
        artifacts.wechat_draft_md = draftMarkdown(drafts++ === 0 ? '初稿' : '修订稿');
        artifacts.wechat_publish_spec = `${JSON.stringify(publishSpec)}\n`;
      } else {
        const verdict = audits++ === 0 ? 'BLOCK' : 'PASS';
        artifacts.audit_report = `VERDICT: ${verdict}\n已核对 video/edit-plan.json、video/shot-list.md、article/wechat-draft.md、article/publish-spec.json。\n`;
      }
      db.emitEvent(project.id, 'agent_tool_call', { nodeId: node.id, tool: 'load_skill', status: 'succeeded' });
      for (const [id, content] of Object.entries(artifacts)) {
        db.emitEvent(project.id, 'agent_tool_call', {
          nodeId: node.id, artifactId: id, tool: 'write_artifact',
          sha256: createHash('sha256').update(content).digest('hex'), status: 'succeeded',
        });
      }
      return { artifacts, costUsd: 0.001 };
    });
    const runner = new WorkflowRunnerClass(db, root, pack, executor);
    assert.equal((await runner.resume(project.id)).current_node_id, 'gate_outline_confirm');
    runner.submitGate(project.id, 'owner', 'reject');
    assert.equal((await runner.resume(project.id)).current_node_id, 'gate_outline_confirm');
    runner.submitGate(project.id, 'owner', 'approve', { aspect: 'A' });
    assert.equal((await runner.resume(project.id)).current_node_id, 'gate_publish_confirm');
    runner.submitGate(project.id, 'owner', 'approve');
    assert.equal((await runner.resume(project.id)).status, 'done');

    const hostInputsDir = await mkdtemp(path.join(root, 'inbox-'));
    await writeImages(hostInputsDir);
    const before = await artifactHashes(root, project.id);
    const deliveryConfig = config({
      renderEnabled: true, wechatPublishEnabled: true, hostInputsDir, ffmpegImage: image,
      wechatConfigPath: path.join(hostInputsDir, 'wechat.conf'),
    });
    const input = {
      db, project: db.getProject(project.id)!, repoRoot: root, config: deliveryConfig,
      env: { WECHAT_APPSECRET: SECRET, WECHAT_APPID: 'wx-app-do-not-leak' },
      renderImpl: async () => {
        calls.render += 1;
        return renderResult(root);
      },
      publishImpl: async () => {
        calls.publish += 1;
        return publishedDraft();
      },
    };
    const first = await deliverSelfMediaProject(input);
    assert.equal(first.applicable, true);
    assert.equal(first.replayed, false);
    assert.equal(first.validationOk, true);
    assert.equal(first.authorBlank, true);
    assert.equal(first.title, '素材先变成判断');
    assert.equal(calls.render, 1);
    assert.equal(calls.publish, 1);
    const preview = path.join(root, 'workspace', project.id, 'deliveries/self-media/wechat-preview.html');
    const previewStat = await lstat(preview);
    assert.equal(previewStat.isSymbolicLink(), false);
    assert.equal(previewStat.mode & 0o777, 0o600);
    const html = await readFile(preview, 'utf8');
    assert.match(html, /素材先变成判断/);
    assert.equal(html.includes('quiet-tech'), false);
    const receipt = formatSelfMediaDeliveryReceipt(first);
    assert.match(receipt, /排版校验：通过/);
    assert.match(receipt, /标题：素材先变成判断/);
    assert.match(receipt, /作者：留空/);
    assert.match(receipt, new RegExp(`预览：workspace/${project.id}/deliveries/self-media/wechat-preview.html`));
    assert.match(receipt, /成片渲染：成功，1080x1920，时长 4\.500 秒，大小 4096 字节/);
    assert.match(receipt, /公众号草稿箱：已创建，mediaId=draft-media-1，替换旧草稿 2 篇/);
    assert.match(receipt, /KEEP_WARNING/);
    assertNoLeak(receipt, root);
    assertNoLeak(html, root);
    const row = db.raw.prepare(`SELECT payload_json FROM project_events
      WHERE project_id=? AND kind='self_media_delivered' AND dedup_key=?`)
      .get(project.id, `self-media-delivered:${project.id}:success:ok:ok`) as { payload_json: string };
    assertNoLeak(row.payload_json, root);
    assert.equal(JSON.parse(row.payload_json).render.relPath,
      `workspace/${project.id}/deliveries/self-media/outputs/final-video.mp4`);
    assert.deepEqual(await artifactHashes(root, project.id), before);
    assert.equal(db.getProject(project.id)?.status, 'done');

    db.raw.prepare(`UPDATE project_events SET dedup_key=? WHERE project_id=? AND kind='self_media_delivered'`)
      .run(`self-media-delivered:${project.id}:success`, project.id);
    const second = await deliverSelfMediaProject(input);
    assert.equal(second.replayed, true);
    assert.equal(calls.render, 1);
    assert.equal(calls.publish, 1);
    assert.match(formatSelfMediaDeliveryReceipt(second), /未再次渲染或发布/);
    assert.equal((db.raw.prepare(`SELECT count(*) AS n FROM project_events
      WHERE project_id=? AND kind='self_media_delivered'`).get(project.id) as { n: number }).n, 1);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('render can succeed while WeChat is off, and an IP whitelist error stays public', async () => {
  const opened = await openProject();
  const { root, db, projectId } = opened;
  try {
    await writeArtifacts(root, projectId);
    db.setProjectState(projectId, 'done', 'done');
    const hostInputsDir = await mkdtemp(path.join(root, 'inbox-'));
    let renders = 0;
    let publishes = 0;
    const skipped = await deliverSelfMediaProject({
      db, project: db.getProject(projectId)!, repoRoot: root,
      config: config({ renderEnabled: true, wechatPublishEnabled: false, hostInputsDir, ffmpegImage: image }),
      env: { WECHAT_APPSECRET: SECRET },
      renderImpl: async () => { renders += 1; return renderResult(root); },
      publishImpl: async () => { publishes += 1; return publishedDraft(); },
    });
    assert.equal(skipped.render.status, 'ok');
    assert.equal(skipped.wechat.status, 'skipped');
    assert.equal(renders, 1);
    assert.equal(publishes, 0);
    assert.match(formatSelfMediaDeliveryReceipt(skipped), /公众号草稿箱：未开启/);
    assert.equal(db.getProject(projectId)?.status, 'done');

    const blockedDbRoot = await mkdtemp(path.join(root, 'blocked-'));
    const blockedDb = new CrewDb(path.join(blockedDbRoot, 'crewos.sqlite'));
    try {
      const pack = await loadCrewPack(path.resolve('crews/self-media-studio'));
      const blocked = blockedDb.createProject({
        title: '白名单', demand: '再写一版', chatId: 'chat', rootId: 'root-b', ownerId: 'owner',
        packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: await hashPack(pack.dir),
        entryNodeId: pack.workflow.entry, budgetLimitUsd: 2.5, stepLimitUsd: 0.45,
      });
      await writeArtifacts(root, blocked.id);
      await writeImages(hostInputsDir);
      blockedDb.setProjectState(blocked.id, 'done', 'done');
      let blockedPublishes = 0;
      const failed = await deliverSelfMediaProject({
        db: blockedDb, project: blockedDb.getProject(blocked.id)!, repoRoot: root,
        config: config({ renderEnabled: true, wechatPublishEnabled: true, hostInputsDir, ffmpegImage: image }),
        env: { WECHAT_APPSECRET: SECRET },
        renderImpl: async () => renderResult(root),
        publishImpl: async () => {
          blockedPublishes += 1;
          throw new Error(`WECHAT_IP_NOT_WHITELISTED:183.241.206.6 token=${SECRET}`);
        },
      });
      assert.equal(failed.wechat.status, 'failed');
      assert.equal(failed.wechat.code, 'WECHAT_IP_NOT_WHITELISTED:183.241.206.6');
      const receipt = formatSelfMediaDeliveryReceipt(failed);
      assert.match(receipt, /WECHAT_IP_NOT_WHITELISTED:183\.241\.206\.6/);
      assert.match(receipt, /IP 白名单/);
      assertNoLeak(receipt, root);
      const stored = blockedDb.raw.prepare(`SELECT payload_json FROM project_events WHERE project_id=? AND kind='self_media_delivered'`)
        .get(blocked.id) as { payload_json: string };
      assertNoLeak(stored.payload_json, root);
      assert.equal(blockedDb.getProject(blocked.id)?.status, 'done');
      const retried = await deliverSelfMediaProject({
        db: blockedDb, project: blockedDb.getProject(blocked.id)!, repoRoot: root,
        config: config({ renderEnabled: true, wechatPublishEnabled: true, hostInputsDir, ffmpegImage: image }),
        renderImpl: async () => renderResult(root),
        publishImpl: async () => { blockedPublishes += 1; return publishedDraft(); },
      });
      assert.equal(retried.replayed, false);
      assert.equal(retried.wechat.status, 'ok');
      assert.equal(blockedPublishes, 2);
      const replayed = await deliverSelfMediaProject({
        db: blockedDb, project: blockedDb.getProject(blocked.id)!, repoRoot: root,
        config: config({ renderEnabled: true, wechatPublishEnabled: true, hostInputsDir, ffmpegImage: image }),
        publishImpl: async () => { blockedPublishes += 1; return publishedDraft(); },
      });
      assert.equal(replayed.replayed, true);
      assert.equal(blockedPublishes, 2);
    } finally { blockedDb.close(); }
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('a legacy failed delivery record permits a retry, then the success is idempotent', async () => {
  const { root, db, projectId } = await openProject();
  try {
    await writeArtifacts(root, projectId);
    db.setProjectState(projectId, 'done', 'done');
    const hostInputsDir = await mkdtemp(path.join(root, 'inbox-'));
    let renders = 0;
    const input = {
      db, project: db.getProject(projectId)!, repoRoot: root,
      config: config({ renderEnabled: true, wechatPublishEnabled: false, hostInputsDir, ffmpegImage: image }),
      renderImpl: async () => {
        renders += 1;
        if (renders === 1) throw new Error(`MEDIA_RENDER_FAILED ${SECRET}`);
        return renderResult(root);
      },
    };
    const failed = await deliverSelfMediaProject(input);
    assert.equal(failed.render.status, 'failed');
    assert.equal(failed.replayed, false);
    db.raw.prepare(`UPDATE project_events SET dedup_key=?
      WHERE project_id=? AND kind='self_media_delivered'`)
      .run(`self-media-delivered:${projectId}`, projectId);
    const retried = await deliverSelfMediaProject(input);
    assert.equal(retried.render.status, 'ok');
    assert.equal(retried.replayed, false);
    assert.equal(renders, 2);
    const replayed = await deliverSelfMediaProject(input);
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.render.status, 'ok');
    assert.equal(renders, 2);
    assert.equal((db.raw.prepare(`SELECT count(*) AS n FROM project_events
      WHERE project_id=? AND kind='self_media_delivered'`).get(projectId) as { n: number }).n, 2);
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('a render-skipped success cannot seal a later complete media configuration', async () => {
  const { root, db, projectId } = await openProject();
  try {
    await writeArtifacts(root, projectId);
    db.setProjectState(projectId, 'done', 'done');
    const inbox = await mkdtemp(path.join(root, 'inbox-'));
    await writeImages(inbox);
    const base = { db, project: db.getProject(projectId)!, repoRoot: root };
    const partial = await deliverSelfMediaProject({ ...base,
      config: config({ renderEnabled: false, wechatPublishEnabled: false, ffmpegImage: image }),
    });
    assert.equal(partial.render.status, 'skipped');
    let renders = 0;
    const complete = await deliverSelfMediaProject({ ...base,
      config: config({ renderEnabled: true, wechatPublishEnabled: false, hostInputsDir: inbox, ffmpegImage: image }),
      renderImpl: async () => { renders += 1; return renderResult(root); },
    });
    assert.equal(complete.replayed, false);
    assert.equal(complete.render.status, 'ok');
    assert.equal(renders, 1);
    assert.equal((await deliverSelfMediaProject({ ...base,
      config: config({ renderEnabled: true, wechatPublishEnabled: false, hostInputsDir: inbox, ffmpegImage: image }),
      renderImpl: async () => { renders += 1; return renderResult(root); },
    })).replayed, true);
    assert.equal(renders, 1);
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('contract-valid titles with absolute paths are hidden in Feishu receipts', async () => {
  for (const title of ['Private /mnt/private/footage.mp4', '私有/mnt/private/footage.mp4',
    'Private/mnt/private/footage.mp4', '"/mnt/private/footage.mp4"']) {
    const { root, db, projectId } = await openProject();
    try {
      await writeArtifacts(root, projectId);
      await writeFile(path.join(root, 'workspace', projectId, 'artifacts/article/publish-spec.json'),
        JSON.stringify({ ...publishSpec, title }));
      const inbox = await mkdtemp(path.join(root, 'inbox-'));
      await writeImages(inbox);
      db.setProjectState(projectId, 'done', 'done');
      const result = await deliverSelfMediaProject({ db, project: db.getProject(projectId)!, repoRoot: root,
        config: config({ hostInputsDir: inbox, renderEnabled: false, wechatPublishEnabled: false }),
      });
      assert.equal(result.packageCode, undefined);
      const receipt = formatSelfMediaDeliveryReceipt(result);
      assert.equal(receipt.includes('/mnt/private/footage.mp4'), false);
      assert.match(receipt, /标题：\[路径已隐藏\]/);
    } finally { db.close(); await rm(root, { recursive: true, force: true }); }
  }
});

test('a failed package can be corrected and a successful WeChat step is not repeated', async () => {
  const { root, db, projectId } = await openProject();
  try {
    await writeArtifacts(root, projectId);
    db.setProjectState(projectId, 'done', 'done');
    const planFile = path.join(root, 'workspace', projectId, 'artifacts/video/edit-plan.json');
    await writeFile(planFile, '{broken');
    const hostInputsDir = await mkdtemp(path.join(root, 'inbox-'));
    let renders = 0;
    let publishes = 0;
    const input = {
      db, project: db.getProject(projectId)!, repoRoot: root,
      config: config({ renderEnabled: true, wechatPublishEnabled: true, hostInputsDir, ffmpegImage: image }),
      renderImpl: async () => {
        renders += 1;
        if (renders === 1) throw new Error('MEDIA_RENDER_FAILED');
        return renderResult(root);
      },
      publishImpl: async () => { publishes += 1; return publishedDraft(); },
    };
    const badPackage = await deliverSelfMediaProject(input);
    assert.equal(badPackage.packageCode, 'MEDIA_DELIVERY_ARTIFACT');
    assert.equal(renders, 0);
    await writeFile(planFile, `${JSON.stringify(editPlan)}\n`);
    await writeImages(hostInputsDir);
    const partlyFailed = await deliverSelfMediaProject(input);
    assert.equal(partlyFailed.render.status, 'failed');
    assert.equal(partlyFailed.wechat.status, 'ok');
    assert.equal(publishes, 1);
    const recovered = await deliverSelfMediaProject(input);
    assert.equal(recovered.render.status, 'ok');
    assert.equal(recovered.wechat.status, 'ok');
    assert.equal(recovered.replayed, false);
    assert.equal(renders, 2);
    assert.equal(publishes, 1);
    assert.equal((await deliverSelfMediaProject(input)).replayed, true);
    assert.equal(publishes, 1);
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('inbox refs are parsed, cached by SHA-256, and traversal is rejected', async () => {
  assert.deepEqual(extractInboxMediaRefs('请处理 inbox:clips/take1.mp4。以及 inbox:clips/take1.mp4, inbox:audio/a.wav'), [
    'clips/take1.mp4', 'audio/a.wav',
  ]);
  assert.deepEqual(extractInboxMediaRefs('myinbox:clips/secret.mp4'), []);
  assert.equal(extractInboxMediaRefs([1, 2, 3, 4, 5].map((n) => `inbox:clips/${n}.mp4`).join(' ')).length, 4);

  const root = await mkdtemp(path.join(tmpdir(), 'crewos-inbox-hook-'));
  const db = new CrewDb(path.join(root, 'crewos.sqlite'));
  const inbox = await mkdtemp(path.join(root, 'inbox-'));
  await mkdir(path.join(inbox, 'clips'));
  await writeFile(path.join(inbox, 'clips/take1.mp4'), 'same-bytes');
  let probes = 0;
  const probeFn = async () => {
    probes += 1;
    return { kind: 'video' as const, durationSec: 1.25, width: 1920, height: 1080, silences: [] };
  };
  const pack = await loadCrewPack(path.resolve('crews/self-media-studio'));
  const make = async (rootId: string, demand: string) => db.createProject({
    title: '收件', demand, chatId: 'chat', rootId, ownerId: 'owner',
    packId: pack.manifest.id, packVersion: pack.manifest.version, packHash: await hashPack(pack.dir),
    entryNodeId: pack.workflow.entry, budgetLimitUsd: 2.5, stepLimitUsd: 0.45,
  });
  try {
    const first = await make('root-a', '剪 inbox:clips/take1.mp4。');
    const ingested = await ingestInboxMediaForProject({
      db, project: first, repoRoot: root, demandText: first.demand_raw, inboxDir: inbox, probeFn,
    });
    assert.equal(probes, 1);
    assert.equal(ingested.items[0]?.relativePath, 'clips/take1.mp4');
    assert.equal(ingested.items[0]?.briefRelPath, `workspace/${first.id}/inputs/media-brief-1.md`);
    const briefPath = path.join(root, 'workspace', first.id, 'inputs/media-brief-1.md');
    const briefStat = await lstat(briefPath);
    assert.equal(briefStat.mode & 0o777, 0o444);
    const brief = await readFile(briefPath, 'utf8');
    assert.match(brief, /sha256: [a-f0-9]{64}/);
    assertNoLeak(brief, inbox);
    assert.equal(brief.includes(root), false);
    const event = db.raw.prepare(`SELECT payload_json FROM project_events WHERE project_id=? AND kind='self_media_inbox_prepared'`)
      .get(first.id) as { payload_json: string };
    assertNoLeak(event.payload_json, inbox);

    const second = await make('root-b', '再剪 inbox:clips/take1.mp4');
    await ingestInboxMediaForProject({
      db, project: second, repoRoot: root, demandText: second.demand_raw, inboxDir: inbox, probeFn,
    });
    assert.equal(probes, 1);
    const escaped = await make('root-c', '偷看 inbox:../secret.mp4');
    await assert.rejects(ingestInboxMediaForProject({
      db, project: escaped, repoRoot: root, demandText: escaped.demand_raw, inboxDir: inbox, probeFn,
    }), /MEDIA_INBOX_TRAVERSAL/);
    assert.equal(probes, 1);
    await assert.rejects(readFile(path.join(root, 'workspace', escaped.id, 'inputs/media-brief-1.md'), 'utf8'));
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('a done self-media project posts the delivery receipt, and other packs do not', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-feishu-receipt-'));
  const db = new CrewDb(path.join(root, 'crewos.sqlite'));
  const pack = await loadCrewPack(path.resolve('crews/self-media-studio'));
  const packHash = await hashPack(pack.dir);
  const hostInputsDir = await mkdtemp(path.join(root, 'inbox-'));
  await writeImages(hostInputsDir);
  const sent: string[] = [];
  let renders = 0;
  let publishes = 0;
  let resumed = 0;
  const runner = {
    repoRoot: root,
    resume: async (id: string) => {
      resumed += 1;
      await writeArtifacts(root, id, '修订稿');
      db.setProjectState(id, 'done', 'done');
      return db.getProject(id)!;
    },
  } as unknown as WorkflowRunner;
  let onMessage: ((message: NormalizedMessage) => Promise<void>) | undefined;
  const fakeChannel = {
    on: (_name: string, handler: typeof onMessage) => { onMessage = handler; return () => {}; },
    connect: async () => {}, disconnect: async () => {},
    send: async (_chat: string, input: { text: string }) => {
      sent.push(input.text);
      return { messageId: `bot-${sent.length}` };
    },
  } as unknown as LarkChannel;
  const connection = await connectBusinessChannel({
    appId: 'app', appSecret: 'secret', domain: 'feishu', db, lanes: new Lanes(), runner,
    ingress: { allowedGroupChats: new Set(['chat']), pack, packHash },
    channelFactory: (() => fakeChannel) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel,
    selfMediaDelivery: (request) => deliverSelfMediaProject({
      ...request,
      config: config({ renderEnabled: true, wechatPublishEnabled: true, hostInputsDir, ffmpegImage: image }),
      env: { WECHAT_APPSECRET: SECRET },
      renderImpl: async () => { renders += 1; return renderResult(root); },
      publishImpl: async () => { publishes += 1; return publishedDraft(); },
    }),
  });
  const message = (messageId: string, content: string, chatId = 'chat'): NormalizedMessage => ({
    messageId, chatId, chatType: 'group', senderId: 'open-owner', content, rawContentType: 'text',
    resources: [], mentions: [], mentionAll: false, mentionedBot: true, createTime: Date.now(),
    raw: { sender: { sender_id: { union_id: 'owner' } } },
  });
  try {
    assert.ok(onMessage);
    await onMessage(message('root-1', '/new 把素材剪成竖屏并写成公众号'));
    await connection.drain();
    assert.equal(resumed, 1);
    assert.equal(renders, 1);
    assert.equal(publishes, 1);
    const receipt = sent.find((text) => text.includes('自媒体投递回执'));
    assert.ok(receipt);
    assert.match(receipt, /排版校验：通过/);
    assert.match(receipt, /mediaId=draft-media-1/);
    assert.match(receipt, /作者：留空/);
    assertNoLeak(receipt, root);
    const project = db.getProjectByThread('chat', 'root-1');
    assert.equal(project?.status, 'done');
    assert.equal(project?.pack_id, 'self-media-studio');
    const receiptCount = sent.filter((text) => text.includes('自媒体投递回执')).length;
    await onMessage(message('root-1', '/new 把素材剪成竖屏并写成公众号'));
    await connection.drain();
    assert.equal(resumed, 1);
    assert.equal(renders, 1);
    assert.equal(publishes, 1);
    assert.equal(sent.filter((text) => text.includes('自媒体投递回执')).length, receiptCount);
  } finally { await connection.disconnect(); }

  const otherRoot = await mkdtemp(path.join(root, 'other-'));
  const otherDb = new CrewDb(path.join(otherRoot, 'crewos.sqlite'));
  const harness = await loadCrewPack(path.resolve('crews/harness-crew'));
  const harnessHash = await hashPack(harness.dir);
  let otherCalls = 0;
  const otherSent: string[] = [];
  const otherRunner = {
    repoRoot: otherRoot,
    resume: async (id: string) => {
      otherDb.setProjectState(id, 'done', 'done');
      return otherDb.getProject(id)!;
    },
  } as unknown as WorkflowRunner;
  let otherMessage: ((message: NormalizedMessage) => Promise<void>) | undefined;
  const otherChannel = {
    on: (_name: string, handler: typeof otherMessage) => { otherMessage = handler; return () => {}; },
    connect: async () => {}, disconnect: async () => {},
    send: async (_chat: string, input: { text: string }) => {
      otherSent.push(input.text);
      return { messageId: `bot-${otherSent.length}` };
    },
  } as unknown as LarkChannel;
  const other = await connectBusinessChannel({
    appId: 'app', appSecret: 'secret', domain: 'feishu', db: otherDb, lanes: new Lanes(), runner: otherRunner,
    ingress: { allowedGroupChats: new Set(['chat']), pack: harness, packHash: harnessHash },
    channelFactory: (() => otherChannel) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel,
    selfMediaDelivery: async () => { otherCalls += 1; throw new Error('OTHER_PACK_MUST_NOT_DELIVER'); },
  });
  try {
    await otherMessage!(message('root-h', '/new 做一个范围说明'));
    await other.drain();
    assert.equal(otherCalls, 0);
    assert.equal(otherSent.some((text) => text.includes('自媒体投递回执')), false);
    assert.equal(otherDb.getProjectByThread('chat', 'root-h')?.status, 'done');
  } finally { await other.disconnect(); otherDb.close(); }

  const quietDb = new CrewDb(path.join(root, 'quiet.sqlite'));
  const quietSent: string[] = [];
  let quietMessage: ((message: NormalizedMessage) => Promise<void>) | undefined;
  const quietRunner = {
    repoRoot: root,
    resume: async (id: string) => {
      await writeArtifacts(root, id);
      quietDb.setProjectState(id, 'done', 'done');
      return quietDb.getProject(id)!;
    },
  } as unknown as WorkflowRunner;
  const quietChannel = {
    on: (_name: string, handler: typeof quietMessage) => { quietMessage = handler; return () => {}; },
    connect: async () => {}, disconnect: async () => {},
    send: async (_chat: string, input: { text: string }) => {
      quietSent.push(input.text);
      return { messageId: `bot-${quietSent.length}` };
    },
  } as unknown as LarkChannel;
  const quiet = await connectBusinessChannel({
    appId: 'app', appSecret: 'secret', domain: 'feishu', db: quietDb, lanes: new Lanes(), runner: quietRunner,
    ingress: { allowedGroupChats: new Set(['chat']), pack, packHash },
    channelFactory: (() => quietChannel) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel,
  });
  try {
    await quietMessage!(message('root-q', '/new 只走原来的完成消息'));
    await quiet.drain();
    assert.equal(quietSent.some((text) => text.includes('自媒体投递回执')), false);
    assert.match(quietSent.join('\n'), /工作流已完成/);
  } finally { await quiet.disconnect(); quietDb.close(); db.close(); await rm(root, { recursive: true, force: true }); }
});

test('the original thread retries failed delivery only and sends one durable success receipt', async () => {
  const { root, db, projectId } = await openProject();
  const pack = await loadCrewPack(path.resolve('crews/self-media-studio'));
  const packHash = await hashPack(pack.dir);
  const inbox = await mkdtemp(path.join(root, 'inbox-'));
  await writeArtifacts(root, projectId);
  await writeImages(inbox);
  db.setProjectState(projectId, 'done', 'done');
  const mediaConfig = config({ renderEnabled: true, wechatPublishEnabled: false, hostInputsDir: inbox, ffmpegImage: image });
  const sent: Array<{ text: string; replyTo?: string }> = [];
  let onMessage: ((message: NormalizedMessage) => Promise<void>) | undefined;
  let resumes = 0;
  let renders = 0;
  const channel = {
    on: (_name: string, handler: typeof onMessage) => { onMessage = handler; return () => {}; },
    connect: async () => {}, disconnect: async () => {},
    send: async (_chat: string, input: { text: string }, opts?: { replyTo?: string }) => {
      sent.push({ text: input.text, replyTo: opts?.replyTo }); return { messageId: `bot-${sent.length}` };
    },
  } as unknown as LarkChannel;
  const runner = { repoRoot: root, resume: async () => { resumes += 1; throw new Error('TEAM_MUST_NOT_RERUN'); } } as unknown as WorkflowRunner;
  const connection = await connectBusinessChannel({ appId: 'app', appSecret: 'secret', domain: 'feishu', db,
    lanes: new Lanes(), runner, ingress: { allowedGroupChats: new Set(['chat']), pack, packHash },
    channelFactory: (() => channel) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel,
    selfMediaDelivery: (request) => deliverSelfMediaProject({ ...request, config: mediaConfig,
      renderImpl: async () => { renders += 1; return renderResult(root); } }),
  });
  const message = (id: string, text: string, actor = 'owner', rootId = 'root'): NormalizedMessage => ({
    messageId: id, chatId: 'chat', chatType: 'group', rootId, senderId: actor, content: text,
    rawContentType: 'text', resources: [], mentions: [], mentionAll: false, mentionedBot: false,
    createTime: Date.now(), raw: { sender: { sender_id: { union_id: actor } } },
  });
  try {
    const failed = await deliverSelfMediaProject({ db, project: db.getProject(projectId)!, repoRoot: root,
      config: mediaConfig, renderImpl: async () => { throw new Error('MEDIA_RENDER_FAILED'); } });
    assert.equal(failed.render.status, 'failed');
    await onMessage!(message('retry-outsider', '/retry', 'outsider'));
    await onMessage!(message('retry-main', `/retry ${db.projectCode(projectId)}`, 'owner', 'retry-main'));
    assert.match(sent.at(-1)?.text ?? '', /请在项目原话题发送 \/retry/);
    await connection.drain();
    assert.equal(renders, 0);
    await onMessage!(message('retry-one', '/retry'));
    await connection.drain();
    assert.equal(renders, 1);
    assert.equal(resumes, 0);
    assert.equal(sent.filter((item) => item.text.includes('自媒体投递回执')).length, 1);
    assert.equal(sent.find((item) => item.text.includes('自媒体投递回执'))?.replyTo, 'root');
    await onMessage!(message('retry-one', '/retry'));
    await onMessage!(message('retry-two', '/retry'));
    await connection.drain();
    assert.equal(renders, 1);
    assert.equal(sent.filter((item) => item.text.includes('自媒体投递回执')).length, 1);
    assert.equal((db.raw.prepare(`SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='self_media_receipt_sent'`)
      .get(projectId) as { n: number }).n, 1);
  } finally { await connection.disconnect(); db.close(); await rm(root, { recursive: true, force: true }); }
});

test('startup recovers a failed completed delivery once without resuming the team', async () => {
  const { root, db, projectId } = await openProject();
  const pack = await loadCrewPack(path.resolve('crews/self-media-studio'));
  const packHash = await hashPack(pack.dir);
  const inbox = await mkdtemp(path.join(root, 'inbox-'));
  await writeArtifacts(root, projectId);
  await writeImages(inbox);
  db.setProjectState(projectId, 'done', 'done');
  const mediaConfig = config({ renderEnabled: true, wechatPublishEnabled: false, hostInputsDir: inbox, ffmpegImage: image });
  await deliverSelfMediaProject({ db, project: db.getProject(projectId)!, repoRoot: root,
    config: mediaConfig, renderImpl: async () => { throw new Error('MEDIA_RENDER_FAILED'); } });
  let resumes = 0;
  let renders = 0;
  const sent: string[] = [];
  const connect = () => connectBusinessChannel({ appId: 'app', appSecret: 'secret', domain: 'feishu', db,
    lanes: new Lanes(), runner: { repoRoot: root, resume: async () => { resumes += 1; throw new Error('TEAM_MUST_NOT_RERUN'); } } as unknown as WorkflowRunner,
    ingress: { allowedGroupChats: new Set(['chat']), pack, packHash },
    channelFactory: (() => ({ on: () => () => {}, connect: async () => {}, disconnect: async () => {},
      send: async (_chat: string, input: { text: string }) => { sent.push(input.text); return { messageId: `bot-${sent.length}` }; },
    } as unknown as LarkChannel)) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel,
    selfMediaDelivery: (request) => deliverSelfMediaProject({ ...request, config: mediaConfig,
      renderImpl: async () => { renders += 1; return renderResult(root); } }),
  });
  try {
    const first = await connect();
    await first.drain();
    await first.disconnect();
    assert.equal(renders, 1);
    assert.equal(resumes, 0);
    assert.equal(sent.filter((text) => text.includes('自媒体投递回执')).length, 1);
    const second = await connect();
    await second.drain();
    await second.disconnect();
    assert.equal(renders, 1);
    assert.equal(sent.filter((text) => text.includes('自媒体投递回执')).length, 1);
    assert.equal((db.raw.prepare(`SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='self_media_delivery_auto_retry'`)
      .get(projectId) as { n: number }).n, 1);
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('startup delivery retries stop after two failed recovery attempts', async () => {
  const { root, db, projectId } = await openProject();
  const pack = await loadCrewPack(path.resolve('crews/self-media-studio'));
  const packHash = await hashPack(pack.dir);
  const inbox = await mkdtemp(path.join(root, 'inbox-'));
  await writeArtifacts(root, projectId);
  await writeImages(inbox);
  db.setProjectState(projectId, 'done', 'done');
  const mediaConfig = config({ renderEnabled: true, wechatPublishEnabled: false, hostInputsDir: inbox, ffmpegImage: image });
  let renders = 0;
  const failRender = async () => { renders += 1; throw new Error('MEDIA_RENDER_FAILED'); };
  await deliverSelfMediaProject({ db, project: db.getProject(projectId)!, repoRoot: root,
    config: mediaConfig, renderImpl: failRender });
  const connect = () => connectBusinessChannel({ appId: 'app', appSecret: 'secret', domain: 'feishu', db,
    lanes: new Lanes(), runner: { repoRoot: root, resume: async () => { throw new Error('TEAM_MUST_NOT_RERUN'); } } as unknown as WorkflowRunner,
    ingress: { allowedGroupChats: new Set(['chat']), pack, packHash },
    channelFactory: (() => ({ on: () => () => {}, connect: async () => {}, disconnect: async () => {},
      send: async () => ({ messageId: 'notice' }),
    } as unknown as LarkChannel)) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel,
    selfMediaDelivery: (request) => deliverSelfMediaProject({ ...request, config: mediaConfig, renderImpl: failRender }),
  });
  try {
    for (let index = 0; index < 3; index += 1) {
      const channel = await connect();
      await channel.drain();
      await channel.disconnect();
    }
    assert.equal(renders, 3); // initial attempt plus two startup retries
    assert.equal((db.raw.prepare(`SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='self_media_delivery_auto_retry'`)
      .get(projectId) as { n: number }).n, 2);
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('startup upgrades a legacy render-skipped delivery after media configuration is completed', async () => {
  const { root, db, projectId } = await openProject();
  const pack = await loadCrewPack(path.resolve('crews/self-media-studio'));
  const packHash = await hashPack(pack.dir);
  const inbox = await mkdtemp(path.join(root, 'inbox-'));
  await writeArtifacts(root, projectId);
  await writeImages(inbox);
  db.setProjectState(projectId, 'done', 'done');
  const skipped = await deliverSelfMediaProject({ db, project: db.getProject(projectId)!, repoRoot: root,
    config: config({ wechatPublishEnabled: false }) });
  assert.equal(skipped.render.status, 'skipped');
  let renders = 0;
  const mediaConfig = config({ renderEnabled: true, wechatPublishEnabled: false, hostInputsDir: inbox, ffmpegImage: image });
  const hook = Object.assign((request: Parameters<NonNullable<ReturnType<typeof createSelfMediaChannelHooks>['selfMediaDelivery']>>[0]) =>
    deliverSelfMediaProject({ ...request, config: mediaConfig,
      renderImpl: async () => { renders += 1; return renderResult(root); } }), { renderRequired: true });
  try {
    const channel = await connectBusinessChannel({ appId: 'app', appSecret: 'secret', domain: 'feishu', db,
      lanes: new Lanes(), runner: { repoRoot: root, resume: async () => { throw new Error('TEAM_MUST_NOT_RERUN'); } } as unknown as WorkflowRunner,
      ingress: { allowedGroupChats: new Set(['chat']), pack, packHash },
      channelFactory: (() => ({ on: () => () => {}, connect: async () => {}, disconnect: async () => {},
        send: async () => ({ messageId: 'notice' }),
      } as unknown as LarkChannel)) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel,
      selfMediaDelivery: hook,
    });
    await channel.drain();
    await channel.disconnect();
    assert.equal(renders, 1);
    assert.equal((db.raw.prepare(`SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='self_media_delivered'`)
      .get(projectId) as { n: number }).n, 2);
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('configuration rollback never resends an acknowledged compatible success receipt', async () => {
  const { root, db, projectId } = await openProject();
  const pack = await loadCrewPack(path.resolve('crews/self-media-studio'));
  const packHash = await hashPack(pack.dir);
  const inbox = await mkdtemp(path.join(root, 'inbox-'));
  await writeImages(inbox);
  let resumes = 0;
  let renders = 0;
  const sent: string[] = [];
  const renderImpl = async () => { renders += 1; return renderResult(root); };
  const connect = (wechatEnabled: boolean) => connectBusinessChannel({
    appId: 'app', appSecret: 'secret', domain: 'feishu', db, lanes: new Lanes(),
    runner: { repoRoot: root, resume: async (id: string) => {
      resumes += 1;
      await writeArtifacts(root, id);
      db.setProjectState(id, 'done', 'done');
      return db.getProject(id)!;
    } } as unknown as WorkflowRunner,
    ingress: { allowedGroupChats: new Set(['chat']), pack, packHash },
    channelFactory: (() => ({ on: () => () => {}, connect: async () => {}, disconnect: async () => {},
      send: async (_chat: string, input: { text: string }) => {
        sent.push(input.text); return { messageId: `bot-${sent.length}` };
      },
    } as unknown as LarkChannel)) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel,
    selfMediaDelivery: Object.assign((request: Parameters<NonNullable<ReturnType<typeof createSelfMediaChannelHooks>['selfMediaDelivery']>>[0]) =>
      deliverSelfMediaProject({ ...request, config: config({ renderEnabled: true, wechatPublishEnabled: wechatEnabled,
        hostInputsDir: inbox, ffmpegImage: image }), renderImpl,
        publishImpl: async () => { throw new Error('WECHAT_PUBLISH_FAILED'); },
      }), { renderRequired: true, wechatRequired: wechatEnabled }),
  });
  try {
    const first = await connect(false);
    await first.drain();
    await first.disconnect();
    assert.equal(resumes, 1);
    assert.equal(renders, 1);
    assert.equal(sent.filter((text) => text.includes('自媒体投递回执') && text.includes('成片渲染：成功')).length, 1);
    assert.equal((db.raw.prepare(`SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='self_media_receipt_sent'`)
      .get(projectId) as { n: number }).n, 1);

    const wechatFailed = await deliverSelfMediaProject({ db, project: db.getProject(projectId)!, repoRoot: root,
      config: config({ renderEnabled: true, wechatPublishEnabled: true, hostInputsDir: inbox, ffmpegImage: image }),
      renderImpl, publishImpl: async () => { throw new Error('WECHAT_PUBLISH_FAILED'); },
    });
    assert.equal(wechatFailed.wechat.status, 'failed');
    assert.equal(renders, 2);

    for (let restart = 0; restart < 2; restart += 1) {
      const channel = await connect(false);
      await channel.drain();
      await channel.disconnect();
    }
    assert.equal(resumes, 1);
    assert.equal(renders, 2);
    assert.equal(sent.filter((text) => text.includes('自媒体投递回执') && text.includes('成片渲染：成功')).length, 1);
    assert.equal((db.raw.prepare(`SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='self_media_receipt_sent'`)
      .get(projectId) as { n: number }).n, 1);
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});

test('thread retry recovers an unconfirmed success receipt without rendering again', async () => {
  const { root, db, projectId } = await openProject();
  const pack = await loadCrewPack(path.resolve('crews/self-media-studio'));
  const packHash = await hashPack(pack.dir);
  const inbox = await mkdtemp(path.join(root, 'inbox-'));
  await writeArtifacts(root, projectId);
  await writeImages(inbox);
  db.setProjectState(projectId, 'done', 'done');
  const mediaConfig = config({ renderEnabled: true, wechatPublishEnabled: false, hostInputsDir: inbox, ffmpegImage: image });
  let renders = 0;
  await deliverSelfMediaProject({ db, project: db.getProject(projectId)!, repoRoot: root,
    config: mediaConfig, renderImpl: async () => { renders += 1; return renderResult(root); } });
  db.emitEvent(projectId, 'self_media_delivery_auto_retry', { attempt: 1 });
  db.emitEvent(projectId, 'self_media_delivery_auto_retry', { attempt: 2 });
  const sent: string[] = [];
  let onMessage: ((message: NormalizedMessage) => Promise<void>) | undefined;
  const hook = Object.assign((request: Parameters<NonNullable<ReturnType<typeof createSelfMediaChannelHooks>['selfMediaDelivery']>>[0]) =>
    deliverSelfMediaProject({ ...request, config: mediaConfig,
      renderImpl: async () => { renders += 1; return renderResult(root); } }), { renderRequired: true });
  const channel = await connectBusinessChannel({ appId: 'app', appSecret: 'secret', domain: 'feishu', db,
    lanes: new Lanes(), runner: { repoRoot: root, resume: async () => { throw new Error('TEAM_MUST_NOT_RERUN'); } } as unknown as WorkflowRunner,
    ingress: { allowedGroupChats: new Set(['chat']), pack, packHash },
    channelFactory: (() => ({ on: (_name: string, handler: typeof onMessage) => { onMessage = handler; return () => {}; },
      connect: async () => {}, disconnect: async () => {},
      send: async (_chat: string, input: { text: string }) => { sent.push(input.text); return { messageId: `bot-${sent.length}` }; },
    } as unknown as LarkChannel)) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel,
    selfMediaDelivery: hook,
  });
  try {
    await onMessage!({ messageId: 'receipt-retry', chatId: 'chat', chatType: 'group', rootId: 'root',
      senderId: 'owner', content: '/retry', rawContentType: 'text', resources: [], mentions: [],
      mentionAll: false, mentionedBot: false, createTime: Date.now(),
      raw: { sender: { sender_id: { union_id: 'owner' } } },
    });
    await channel.drain();
    assert.equal(renders, 1);
    assert.equal(sent.filter((text) => text.includes('自媒体投递回执')).length, 1);
    assert.equal((db.raw.prepare(`SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='self_media_receipt_sent'`)
      .get(projectId) as { n: number }).n, 1);
  } finally { await channel.disconnect(); db.close(); await rm(root, { recursive: true, force: true }); }
});

test('an invalid inbox ref fails before the workflow resumes', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-feishu-inbox-'));
  const db = new CrewDb(path.join(root, 'crewos.sqlite'));
  const pack = await loadCrewPack(path.resolve('crews/self-media-studio'));
  const packHash = await hashPack(pack.dir);
  let resumed = 0;
  const sent: string[] = [];
  const runner = {
    repoRoot: root,
    resume: async (id: string) => {
      resumed += 1;
      return db.getProject(id)!;
    },
  } as unknown as WorkflowRunner;
  let onMessage: ((message: NormalizedMessage) => Promise<void>) | undefined;
  const fakeChannel = {
    on: (_name: string, handler: typeof onMessage) => { onMessage = handler; return () => {}; },
    connect: async () => {}, disconnect: async () => {},
    send: async (_chat: string, input: { text: string }) => {
      sent.push(input.text);
      return { messageId: `bot-${sent.length}` };
    },
  } as unknown as LarkChannel;
  const connection = await connectBusinessChannel({
    appId: 'app', appSecret: 'secret', domain: 'feishu', db, lanes: new Lanes(), runner,
    ingress: { allowedGroupChats: new Set(['chat']), pack, packHash },
    channelFactory: (() => fakeChannel) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel,
    selfMediaInbox: async () => { throw new Error(`MEDIA_INBOX_NOT_FOUND ${SECRET}`); },
  });
  try {
    await onMessage!({
      messageId: 'root-missing', chatId: 'chat', chatType: 'group', senderId: 'open-owner',
      content: '/new 剪 inbox:clips/missing.mp4', rawContentType: 'text', resources: [], mentions: [],
      mentionAll: false, mentionedBot: true, createTime: Date.now(),
      raw: { sender: { sender_id: { union_id: 'owner' } } },
    });
    await connection.drain();
    assert.equal(resumed, 0);
    const notice = sent.find((text) => text.includes('MEDIA_INBOX_NOT_FOUND'));
    assert.ok(notice);
    assert.equal(notice.includes(SECRET), false);
    assert.match(notice, /工作流未开始/);
    assert.equal(db.getProjectByThread('chat', 'root-missing')?.status, 'failed');
    assert.equal(db.getProjectByThread('chat', 'root-missing')?.error_message, 'MEDIA_INBOX_NOT_FOUND');
  } finally { await connection.disconnect(); db.close(); await rm(root, { recursive: true, force: true }); }
});
