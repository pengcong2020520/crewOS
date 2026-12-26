import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CrewDb } from '../apps/server/src/store/db.js';
import { WorkflowRunner, type RoleExecutor } from '../apps/server/src/engine/workflow.js';
import { packageSelfMediaArtifacts, parseWechatPublishSpec, validateSelfMediaArtifacts,
  type PackageSelfMediaInput } from '../apps/server/src/media/self-media-packager.js';
import { validateWechatArticle } from '../apps/server/src/media/wechat-renderer.js';
import { skillContentIssues, doctorCheckExecution, validatePackAssets } from '../packages/cli/src/doctor.js';
import { allowedPackFile, collectPackFiles } from '../packages/cli/src/pack.js';
import { assertOntologyOnlyMutation } from '../packages/core-guard/src/ontology-fence.js';
import { loadCrewPack, validateCrewDefinition } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';
import { durablePiMockExecutor } from './helpers/offline-pi.js';
import { listSkillReferences, loadRoleProfile } from '../apps/server/src/agents/role-profile.js';

const packDir = path.resolve('crews/self-media-studio');
const referenceNames = [
  'style-guide.md',
  'personal-logic-model.md',
  'deep-research-protocol.md',
  'themes.md',
  'publishing-pipeline.md',
];
const image = `crewos/media-ffmpeg@sha256:${'ab'.repeat(32)}`;

function summaryBody(mark: string): string {
  const seed = `${mark}先把素材收成可核对的判断，再写清主张、反例和删去的旁支。`;
  const filler = '证据只保留能改变判断的事实，反例写在旁边，参数不进入正文。';
  let body = seed;
  while ([...body].length < 150) body += filler;
  return [...body].slice(0, 150).join('');
}

function draftMarkdown(mark: string): string {
  const summary = summaryBody(mark);
  assert.equal([...summary].length, 150);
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
    '1. **判断先于镜头**：先收束反证，再定剪辑节奏。',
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

function packageInput(patch: Partial<PackageSelfMediaInput> & { hostInputsDir: string; hostOutputsDir: string }): PackageSelfMediaInput {
  return {
    editPlan,
    wechatMarkdown: draftMarkdown('成稿'),
    publishSpec,
    image,
    ...patch,
  };
}

test('self-media-studio pack loads, hashes stably, and passes the pi doctor', async () => {
  const pack = await loadCrewPack(packDir);
  assert.equal(pack.manifest.id, 'self-media-studio');
  assert.equal(pack.manifest.version, '0.1.1');
  assert.equal(pack.manifest.executionMode, 'active');
  assert.equal(pack.manifest.roles.every((role) => role.runtime === 'pi'), true);
  const [first, second] = await Promise.all([hashPack(pack.dir), hashPack(pack.dir)]);
  assert.equal(first, second);
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.deepEqual(doctorCheckExecution(pack, new Set(['pi'])), { ok: true, issues: [] });
  assert.deepEqual(await validatePackAssets(pack), { ok: true, issues: [] });

  const skillDir = path.join(pack.dir, 'roles/wechat-writer/skills/wechat-article-publisher');
  const writerProfile = await loadRoleProfile(pack, 'wechat-writer');
  assert.deepEqual(await listSkillReferences(pack, 'wechat-writer', 'wechat-article-publisher'), [...referenceNames].sort());
  assert.equal(writerProfile.skills[0]?.content.includes('四层同时成立'), true);
  const skill = await readFile(path.join(skillDir, 'SKILL.md'), 'utf8');
  assert.deepEqual(skillContentIssues(skill, 'roles/wechat-writer/skills/wechat-article-publisher/SKILL.md'), []);
  assert.match(skill, /四层同时成立/);
  assert.match(skill, /Deep Research/);
  assert.match(skill, /作者留空/);
  assert.match(skill, /先创后删/);
  assert.match(skill, /author` 为 `""`|`author` 为 `""`|author 为 ""/);
  for (const name of referenceNames) {
    const body = await readFile(path.join(skillDir, 'references', name), 'utf8');
    assert.ok(body.trim().length > 500, name);
    const rel = `roles/wechat-writer/skills/wechat-article-publisher/references/${name}`;
    assert.equal(allowedPackFile(rel), true);
  }
  assert.match(await readFile(path.join(skillDir, 'references/themes.md'), 'utf8'), /#fbfbf8/);
  assert.match(await readFile(path.join(skillDir, 'references/publishing-pipeline.md'), 'utf8'), /空字符串/);
  assert.match(await readFile(path.join(skillDir, 'references/deep-research-protocol.md'), 'utf8'), /反证/);
  const packed = (await collectPackFiles(pack.dir)).map((file) => file.path);
  for (const name of referenceNames) {
    assert.ok(packed.includes(`roles/wechat-writer/skills/wechat-article-publisher/references/${name}`));
  }
  assert.equal(allowedPackFile('roles/wechat-writer/skills/wechat-article-publisher/scripts/upload_body_images.py'), false);
  const allowed = await assertOntologyOnlyMutation(process.cwd(), 'self-media-studio',
    'roles/wechat-writer/skills/wechat-article-publisher/references/themes.md');
  assert.equal(allowed.endsWith('references/themes.md'), true);
  await assert.rejects(assertOntologyOnlyMutation(process.cwd(), 'self-media-studio',
    'roles/wechat-writer/skills/wechat-article-publisher/scripts/upload_body_images.py'), /ONTOLOGY_FENCE_DENIED/);
});

test('article validator binds published plan input and staged article outputs', async () => {
  const pack = await loadCrewPack(packDir);
  const missingPlan = structuredClone(pack.workflow);
  const articleWithoutPlan = missingPlan.nodes.find((node) => node.id === 'draft_wechat_article')!;
  articleWithoutPlan.dependsOnArtifacts = articleWithoutPlan.dependsOnArtifacts?.filter((id) => id !== 'video_edl');
  assert.throws(() => validateCrewDefinition(pack.manifest, missingPlan), /requires a published edit plan dependency/);

  const missingStagedSpec = structuredClone(pack.workflow);
  const articleWithoutSpec = missingStagedSpec.nodes.find((node) => node.id === 'draft_wechat_article')!;
  articleWithoutSpec.outputs = articleWithoutSpec.outputs?.filter((id) => id !== 'wechat_publish_spec');
  articleWithoutSpec.dependsOnArtifacts?.push('wechat_publish_spec');
  const permissiveManifest = structuredClone(pack.manifest);
  permissiveManifest.roles.find((role) => role.id === 'wechat-writer')!.readDirs.push('article');
  assert.throws(() => validateCrewDefinition(permissiveManifest, missingStagedSpec), /requires a published edit plan dependency/);
});

test('offline workflow reaches done after one outline rejection and one audit block', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-self-media-'));
  const pack = await loadCrewPack(packDir);
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  try {
    const project = db.createProject({
      title: '自媒体样例', demand: '把这段素材剪成竖屏，并写成公众号', chatId: 'self-media-chat',
      rootId: 'self-media-root', ownerId: 'owner', packId: pack.manifest.id, packVersion: pack.manifest.version,
      packHash: await hashPack(pack.dir), entryNodeId: pack.workflow.entry, budgetLimitUsd: 2.5, stepLimitUsd: .45,
    });
    const calls: string[] = [];
    let outlines = 0;
    let drafts = 0;
    let audits = 0;
    const executor: RoleExecutor = durablePiMockExecutor(db, async ({ node }) => {
      calls.push(node.id);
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
      return { artifacts, costUsd: .001 };
    });
    const runner = new WorkflowRunner(db, root, pack, executor);
    assert.equal((await runner.resume(project.id)).current_node_id, 'gate_outline_confirm');
    runner.submitGate(project.id, 'owner', 'reject');
    assert.equal((await runner.resume(project.id)).current_node_id, 'gate_outline_confirm');
    const revisedOutline = await readFile(path.join(root, 'workspace', project.id, 'artifacts/brief/media-outline.md'), 'utf8');
    assert.match(revisedOutline, /修订稿/);
    runner.submitGate(project.id, 'owner', 'approve', { aspect: 'A' });
    assert.equal((await runner.resume(project.id)).current_node_id, 'gate_publish_confirm');
    assert.deepEqual(calls, [
      'decompose_and_outline', 'decompose_and_outline', 'author_video_edl',
      'draft_wechat_article', 'audit_media_package', 'draft_wechat_article', 'audit_media_package',
    ]);
    runner.submitGate(project.id, 'owner', 'approve');
    assert.equal((await runner.resume(project.id)).status, 'done');

    const artifacts = path.join(root, 'workspace', project.id, 'artifacts');
    const publishedPlan = JSON.parse(await readFile(path.join(artifacts, 'video/edit-plan.json'), 'utf8')) as unknown;
    const publishedMarkdown = await readFile(path.join(artifacts, 'article/wechat-draft.md'), 'utf8');
    const publishedSpec = JSON.parse(await readFile(path.join(artifacts, 'article/publish-spec.json'), 'utf8')) as unknown;
    assert.match(publishedMarkdown, /修订稿/);
    const hostInputsDir = await mkdtemp(path.join(root, 'inputs-'));
    const hostOutputsDir = await mkdtemp(path.join(root, 'outputs-'));
    const packaged = packageSelfMediaArtifacts({
      editPlan: publishedPlan, wechatMarkdown: publishedMarkdown, publishSpec: publishedSpec,
      hostInputsDir, hostOutputsDir, image,
    });
    assert.equal(packaged.ffmpegArgv[0], 'ffmpeg');
    assert.ok(packaged.ffmpegArgv.includes('libx264'));
    assert.ok(packaged.ffmpegArgv.some((arg) => arg.endsWith(`${path.sep}inputs${path.sep}clips${path.sep}hook.mp4`) || arg.endsWith('/inputs/clips/hook.mp4')));
    assert.equal(packaged.ffmpegArgv.some((arg) => arg.includes('sh -c')), false);
    assert.ok(packaged.dockerArgv.includes('--network=none'));
    assert.ok(packaged.dockerArgv.includes('--user=65534:65534'));
    assert.ok(packaged.dockerArgv.includes('--read-only'));
    assert.ok(packaged.dockerArgv.includes('--cap-drop=ALL'));
    assert.ok(packaged.dockerArgv.includes('--security-opt=no-new-privileges:true'));
    assert.equal(packaged.wechatValidation.ok, true);
    assert.deepEqual(packaged.wechatValidation.issues, []);
    assert.equal(/<\s*style\b|rgba\s*\(|linear-gradient|box-shadow|text-shadow/i.test(packaged.wechatHtml), false);
    assert.equal(packaged.wechatHtml.includes('quiet-tech'), false);
    assert.equal(packaged.draftPayload.author, '');
    assert.equal(packaged.draftPayload.replacePolicy, 'create_then_delete_old_same_title');
    assert.equal(packaged.draftPayload.content, packaged.wechatHtml);
    assert.match(packaged.wechatHtml, /<li style="[^"]+"><p style="margin:0;[^"]+"><strong style="display:inline;[^"]+">判断先于镜头<\/strong>：先收束反证，再定剪辑节奏。<\/p><\/li>/);
    const again = validateWechatArticle({
      markdown: publishedMarkdown, html: packaged.wechatHtml,
      availableAssets: ['images/cover.jpg', 'images/body-01.jpg'],
    });
    assert.equal(again.ok, true);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('workflow rejects malformed media artifacts before publishing them', async () => {
  const pack = await loadCrewPack(packDir);
  for (const invalid of ['video', 'article'] as const) {
    const root = await mkdtemp(path.join(tmpdir(), `crewos-self-media-${invalid}-`));
    const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
    try {
      const project = db.createProject({
        title: '合成产物校验', demand: '使用合成片段', chatId: 'media-check', rootId: `media-${invalid}`,
        ownerId: 'owner', packId: pack.manifest.id, packVersion: pack.manifest.version,
        packHash: await hashPack(pack.dir), entryNodeId: pack.workflow.entry,
        budgetLimitUsd: 2.5, stepLimitUsd: .45,
      });
      const executor: RoleExecutor = durablePiMockExecutor(db, async ({ node }) => {
        const artifacts: Record<string, string> = {};
        if (node.id === 'decompose_and_outline') Object.assign(artifacts,
          { media_outline: '# 合成大纲\n\n先说判断，再看证据。\n', clarify_questions: '[]' });
        else if (node.id === 'author_video_edl') Object.assign(artifacts,
          { video_edl: JSON.stringify(invalid === 'video'
            ? { ...editPlan, clips: [{ source: '../outside.mp4', startSec: 0, endSec: 2 }] }
            : editPlan), video_script: '# 分镜\n\n第一镜建立问题。\n' });
        else if (node.id === 'draft_wechat_article') Object.assign(artifacts,
          { wechat_draft_md: draftMarkdown('合成'),
            wechat_publish_spec: JSON.stringify({ ...publishSpec, author: '不应发布' }) });
        else throw new Error(`UNEXPECTED_NODE: ${node.id}`);
        return { artifacts, costUsd: .001 };
      });
      const runner = new WorkflowRunner(db, root, pack, executor);
      assert.equal((await runner.resume(project.id)).current_node_id, 'gate_outline_confirm');
      runner.submitGate(project.id, 'owner', 'approve');
      await assert.rejects(runner.resume(project.id), invalid === 'video' ? /EDL_INVALID_PATH/ : /WECHAT_SPEC_AUTHOR/);
      assert.equal(db.getProject(project.id)?.status, 'failed');
      const relative = invalid === 'video' ? 'video/edit-plan.json' : 'article/publish-spec.json';
      await assert.rejects(readFile(path.join(root, 'workspace', project.id, 'artifacts', relative)), /ENOENT/);
    } finally {
      db.close();
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('packager rejects invalid author, theme, leaked names, duplicate H1 and invalid EDL', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-self-media-reject-'));
  try {
    const hostInputsDir = await mkdtemp(path.join(root, 'inputs-'));
    const hostOutputsDir = await mkdtemp(path.join(root, 'outputs-'));
    const base = packageInput({ hostInputsDir, hostOutputsDir });
    const packaged = packageSelfMediaArtifacts(base);
    const validated = validateSelfMediaArtifacts({ editPlan, wechatMarkdown: base.wechatMarkdown, publishSpec });
    assert.deepEqual(validated, {
      editPlan: packaged.editPlan, wechatHtml: packaged.wechatHtml,
      wechatValidation: packaged.wechatValidation, draftPayload: packaged.draftPayload,
    });
    assert.equal('ffmpegArgv' in validated || 'dockerArgv' in validated, false);
    assert.throws(() => packageSelfMediaArtifacts({ ...base, image: 'unlocked-image' }), /MEDIA_IMAGE_NOT_PINNED/);
    assert.equal(packaged.draftPayload.author, '');
    const omitted = { ...publishSpec } as Record<string, unknown>;
    delete omitted.replaceExistingByTitle;
    assert.equal(parseWechatPublishSpec(omitted).replaceExistingByTitle, true);

    assert.throws(() => packageSelfMediaArtifacts({
      ...base, publishSpec: { ...publishSpec, author: '编辑部' },
    }), /WECHAT_SPEC_AUTHOR/);
    assert.throws(() => packageSelfMediaArtifacts({
      ...base, publishSpec: { ...publishSpec, theme: 'neon' },
    }), /WECHAT_SPEC_THEME/);
    assert.throws(() => packageSelfMediaArtifacts({
      ...base, publishSpec: { ...publishSpec, theme: 'minimal-tech' },
    }), /WECHAT_SPEC_THEME/);
    const leaked = draftMarkdown('成稿').replace('没有来源的数字', '没有来源的 quiet-tech 数字');
    assert.throws(() => packageSelfMediaArtifacts({ ...base, wechatMarkdown: leaked }), /WECHAT_THEME_LEAKED:quiet-tech/);
    const duplicate = `${draftMarkdown('成稿')}\n# 素材先变成判断\n`;
    assert.throws(() => packageSelfMediaArtifacts({ ...base, wechatMarkdown: duplicate }), /WECHAT_DUPLICATE_H1/);
    assert.throws(() => packageSelfMediaArtifacts({
      ...base, editPlan: { ...editPlan, clips: [{ source: '../secret.mp4', startSec: 0, endSec: 2 }] },
    }), /EDL_INVALID_PATH/);
    assert.throws(() => packageSelfMediaArtifacts({
      ...base, publishSpec: { ...publishSpec, coverImage: { path: 'images/cover.jpg', width: 800, height: 383 } },
    }), /WECHAT_SPEC_COVER/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
