import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EDL_MAX_CLIPS, editPlanDurationSec, generateSrt, validateEditPlan } from '../apps/server/src/media/edl-schema.js';
import { MEDIA_FFMPEG_FONT, MEDIA_OUTPUT, buildMediaSandboxDockerArgs, compileFfmpegArgs, validateMediaProbe } from '../apps/server/src/media/render-edl.js';
import { WECHAT_DEFAULT_THEME, WECHAT_THEMES, renderWechatArticle, validateWechatArticle, type WechatTheme } from '../apps/server/src/media/wechat-renderer.js';

const IMAGE = `media-ffmpeg@sha256:${'a'.repeat(64)}`;

function rejects(run: () => unknown, code: string): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, code);
    return true;
  });
}

function plan(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    aspectRatio: '16:9',
    clips: [{ source: 'clips/a.mp4', startSec: 0, endSec: 4 }],
    ...overrides,
  };
}

test('validateEditPlan accepts a canonical plan and fills defaults', () => {
  const raw = plan({ aspectRatio: '9:16', clips: [{ source: './clips/a.mp4', startSec: 0, endSec: 2.5, transition: 'cut' }] });
  const parsed = validateEditPlan(raw);
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(parsed.aspectRatio, '9:16');
  assert.equal(parsed.fps, 30);
  assert.deepEqual(parsed.resolution, { width: 1080, height: 1920 });
  assert.equal(parsed.clips[0]?.source, 'clips/a.mp4');
  assert.equal(editPlanDurationSec(parsed), 2.5);
  parsed.clips[0]!.source = 'tampered.mp4';
  assert.equal((raw.clips as Array<{ source: string }>)[0]?.source, './clips/a.mp4');

  const square = validateEditPlan(plan({ aspectRatio: '1:1' }));
  assert.deepEqual(square.resolution, { width: 1080, height: 1080 });
  const wide = validateEditPlan(plan({ fps: 60, resolution: { width: 1280, height: 720 } }));
  assert.equal(wide.fps, 60);
  assert.deepEqual(wide.resolution, { width: 1280, height: 720 });
});

test('validateEditPlan rejects traversal, shell tokens, reversed time, and overlong plans', () => {
  rejects(() => validateEditPlan(null), 'EDL_INVALID_PLAN');
  rejects(() => validateEditPlan(plan({ schemaVersion: 2 })), 'EDL_INVALID_SCHEMA_VERSION');
  rejects(() => validateEditPlan(plan({ aspectRatio: '4:3' })), 'EDL_INVALID_ASPECT_RATIO');
  rejects(() => validateEditPlan(plan({ fps: 29.97 })), 'EDL_INVALID_FPS');
  rejects(() => validateEditPlan(plan({ resolution: { width: 1920, height: 1920 } })), 'EDL_INVALID_RESOLUTION');
  rejects(() => validateEditPlan(plan({ notes: 'extra' })), 'EDL_INVALID_FIELD');
  rejects(() => validateEditPlan(plan({ clips: [] })), 'EDL_INVALID_CLIPS');
  rejects(() => validateEditPlan(plan({
    clips: Array.from({ length: EDL_MAX_CLIPS + 1 }, () => ({ source: 'clips/a.mp4', startSec: 0, endSec: 1 })),
  })), 'EDL_INVALID_CLIPS');
  rejects(() => validateEditPlan(plan({ clips: [{ source: 'clips/a.mp4', startSec: 4, endSec: 1 }] })), 'EDL_INVALID_TIMING');
  rejects(() => validateEditPlan(plan({ clips: [{ source: 'clips/a.mp4', startSec: 0, endSec: 3600 }], titleCard: { text: '片头', durationSec: 0.5 } })), 'EDL_INVALID_DURATION');
  const boundary = validateEditPlan(plan({
    clips: Array.from({ length: EDL_MAX_CLIPS }, () => ({ source: 'clips/a.mp4', startSec: 0, endSec: 36 })),
  }));
  assert.equal(boundary.clips.length, 100);
  assert.equal(editPlanDurationSec(boundary), 3600);

  for (const source of [
    '../etc/passwd', '/etc/passwd', 'foo/../../etc/passwd', 'C:/windows/a.mp4', 'clips/a.mp4;rm -rf /',
    'clips/a.mp4 && whoami', '$(id).mp4', '`id`.mp4', 'clips/a.mp4\n-i', 'clip 1.mp4', 'clips/*.mp4',
    'clips/a.mp4\0.jpg',
  ]) {
    rejects(() => validateEditPlan(plan({ clips: [{ source, startSec: 0, endSec: 1 }] })), 'EDL_INVALID_PATH');
  }
  rejects(() => validateEditPlan(plan({ bgm: { source: '../bed.mp3', volumeRatio: 0.2 } })), 'EDL_INVALID_PATH');
  rejects(() => validateEditPlan(plan({ bgm: { source: 'audio/bed.mp3', volumeRatio: 1.2 } })), 'EDL_INVALID_BGM');
  const bgm = validateEditPlan(plan({ bgm: { source: 'audio/bed.mp3', volumeRatio: 0 } }));
  assert.equal(bgm.bgm?.volumeRatio, 0);
  rejects(() => validateEditPlan(plan({ subtitles: [{ startSec: 2, endSec: 1, text: '倒序' }] })), 'EDL_INVALID_SUBTITLES');
  rejects(() => validateEditPlan(plan({ subtitles: [
    { startSec: 0, endSec: 2, text: '一' },
    { startSec: 1, endSec: 3, text: '重叠' },
  ] })), 'EDL_INVALID_SUBTITLES');
  rejects(() => validateEditPlan(plan({ subtitles: [{ startSec: 0, endSec: 2, text: '啊'.repeat(181) }] })), 'EDL_INVALID_SUBTITLES');
  rejects(() => validateEditPlan(plan({ coverFrameSec: 4 })), 'EDL_INVALID_COVER');
  rejects(() => validateEditPlan(plan({ titleCard: { text: '', durationSec: 1 } })), 'EDL_INVALID_TITLE_CARD');
});

test('generateSrt writes comma milliseconds and keeps cues monotonic', () => {
  const srt = generateSrt([
    { startSec: 1.5, endSec: 4, text: '你好' },
    { startSec: 4, endSec: 6.25, text: '第二行' },
  ]);
  assert.equal(srt, [
    '1',
    '00:00:01,500 --> 00:00:04,000',
    '你好',
    '',
    '2',
    '00:00:04,000 --> 00:00:06,250',
    '第二行',
  ].join('\n') + '\n');
  const hour = generateSrt([{ startSec: 3599, endSec: 3600, text: '结尾' }]);
  assert.match(hour, /00:59:59,000 --> 01:00:00,000/);
  rejects(() => generateSrt([
    { startSec: 0, endSec: 2, text: '一' },
    { startSec: 1, endSec: 3, text: '重叠' },
  ]), 'EDL_INVALID_SUBTITLES');
});

test('compileFfmpegArgs stays in argv form and targets the sandbox mount paths', () => {
  const compiled = compileFfmpegArgs(validateEditPlan(plan({
    fps: 30,
    clips: [
      { source: 'clips/a.mp4', startSec: 1, endSec: 4, transition: 'fade', trimSilence: true },
      { source: './clips/b.mp4', startSec: 0, endSec: 3, transition: 'cut' },
    ],
    subtitles: [{ startSec: 0, endSec: 2, text: '你好' }],
    titleCard: { text: '上集;下集', subtitle: '$(reboot)', durationSec: 2 },
    bgm: { source: 'audio/bed.mp3', volumeRatio: 0.25 },
    coverFrameSec: 1.5,
  })), { inputsDir: '/inputs', outputsDir: '/outputs' });

  const render = compiled.renderArgs;
  assert.equal(render[0], '-y');
  assert.equal(render.includes('sh'), false);
  assert.equal(render.includes('-c'), false);
  assert.equal(render.filter((arg) => arg === '-filter_complex').length, 1);
  const filter = render[render.indexOf('-filter_complex') + 1] ?? '';
  assert.equal(render.at(-1), '/outputs/final-video.mp4');
  assert.ok(render.includes('/inputs/clips/a.mp4'));
  assert.ok(render.includes('/inputs/clips/b.mp4'));
  assert.ok(render.includes('/inputs/audio/bed.mp3'));
  assert.equal(render[render.indexOf('-c:v') + 1], 'libx264');
  assert.equal(render[render.indexOf('-c:a') + 1], 'aac');
  assert.equal(render[render.indexOf('-movflags') + 1], '+faststart');
  assert.match(filter, /scale=1920:1080:force_original_aspect_ratio=decrease/);
  assert.match(filter, /pad=1920:1080:/);
  assert.match(filter, /concat=n=3:v=1:a=1/);
  assert.match(filter, /silenceremove=/);
  assert.match(filter, /fade=t=in:st=0:d=0\.4/);
  assert.match(filter, /volume=0\.25/);
  assert.match(filter, /subtitles=filename='\/outputs\/captions\.srt'/);
  assert.match(filter, new RegExp(MEDIA_FFMPEG_FONT.replaceAll('/', '\\/')));
  assert.match(filter, /上集\\;下集/);
  assert.match(filter, /\$\(reboot\)/);
  assert.equal(render.some((arg) => arg.includes('rm ') || arg === '$(reboot)'), false);

  const sheet = compiled.contactSheetArgs.join('\n');
  assert.match(sheet, /tile=3x3/);
  assert.match(sheet, new RegExp(MEDIA_OUTPUT.contactSheet));
  assert.ok(compiled.contactSheetArgs.includes('/outputs/final-video.mp4'));
  assert.deepEqual(compiled.coverArgs?.slice(0, 6), ['-y', '-hide_banner', '-nostdin', '-an', '-ss', '1.5']);
  assert.equal(compiled.coverArgs?.at(-1), '/outputs/cover.jpg');
  rejects(() => compileFfmpegArgs(validateEditPlan(plan()), { inputsDir: 'relative', outputsDir: '/outputs' }), 'MEDIA_PATH_INVALID');
});

test('buildMediaSandboxDockerArgs pins the digest and drops host privileges', () => {
  const command = ['ffmpeg', '-version'];
  const args = buildMediaSandboxDockerArgs({
    image: IMAGE,
    inputsDir: '/tmp/crewos-media-inputs',
    outputsDir: '/tmp/crewos-media-outputs',
    commandArgs: command,
  });
  for (const flag of ['--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges:true',
    '--user=65534:65534', '--memory=2g', '--cpus=2', '--pull=never']) {
    assert.ok(args.includes(flag), flag);
  }
  const mounts = args.filter((arg) => arg.startsWith('type=bind,'));
  assert.equal(mounts.length, 2);
  assert.match(mounts[0] ?? '', /target=\/inputs,readonly$/);
  assert.match(mounts[1] ?? '', /target=\/outputs$/);
  assert.equal((mounts[1] ?? '').includes('readonly'), false);
  assert.equal(args.includes('--privileged'), false);
  assert.equal(args.includes('--network=host'), false);
  assert.equal(args.at(args.indexOf(IMAGE) + 1), 'ffmpeg');
  assert.ok(args.indexOf(IMAGE) < args.indexOf('-version'));

  rejects(() => buildMediaSandboxDockerArgs({
    image: 'media-ffmpeg:latest', inputsDir: '/tmp/crewos-media-inputs', outputsDir: '/tmp/crewos-media-outputs', commandArgs: command,
  }), 'MEDIA_IMAGE_NOT_PINNED');
  rejects(() => buildMediaSandboxDockerArgs({
    image: `media-ffmpeg@sha256:${'a'.repeat(63)}`, inputsDir: '/tmp/crewos-media-inputs', outputsDir: '/tmp/crewos-media-outputs', commandArgs: command,
  }), 'MEDIA_IMAGE_NOT_PINNED');
  rejects(() => buildMediaSandboxDockerArgs({
    image: IMAGE, inputsDir: '/tmp/foo/../../etc', outputsDir: '/tmp/crewos-media-outputs', commandArgs: command,
  }), 'MEDIA_SANDBOX_PATH_INVALID');
  rejects(() => buildMediaSandboxDockerArgs({
    image: IMAGE, inputsDir: '/tmp/crewos-media-inputs', outputsDir: '/tmp/crewos-media-outputs', commandArgs: ['sh', '-c', 'ffmpeg'],
  }), 'MEDIA_SANDBOX_COMMAND_INVALID');
  rejects(() => buildMediaSandboxDockerArgs({
    image: IMAGE, inputsDir: '/tmp/crewos-media-inputs', outputsDir: '/tmp/crewos-media-outputs', commandArgs: command, memoryLimit: '8g',
  }), 'MEDIA_SANDBOX_LIMIT_INVALID');
});

test('validateMediaProbe accepts H.264 AAC and fails closed on corrupt media', () => {
  const valid = {
    format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '12.5', size: '204800' },
    streams: [
      { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080 },
      { codec_type: 'audio', codec_name: 'aac' },
    ],
  };
  const passed = validateMediaProbe(JSON.stringify(valid), {
    requireAudio: true, minWidth: 1280, minHeight: 720, minDurationSec: 1, maxDurationSec: 30,
  });
  assert.equal(passed.ok, true);
  assert.deepEqual(passed.issues, []);
  assert.deepEqual(passed.summary, {
    durationSec: 12.5, width: 1920, height: 1080, hasAudio: true, videoCodec: 'h264', audioCodec: 'aac',
  });

  const silent = validateMediaProbe({
    format: { format_name: 'mp4', duration: '4', size: '100' },
    streams: [{ codec_type: 'video', codec_name: 'h264', width: 1080, height: 1920 }],
  }, { requireAudio: true });
  assert.equal(silent.ok, false);
  assert.ok(silent.issues.includes('PROBE_MISSING_AUDIO'));
  const videoOnly = validateMediaProbe({
    format: { format_name: 'mp4', duration: '4', size: '100' },
    streams: [{ codec_type: 'video', codec_name: 'h264', width: 1080, height: 1920 }],
  });
  assert.equal(videoOnly.ok, true);
  assert.equal(videoOnly.summary?.hasAudio, false);
  assert.equal(videoOnly.summary?.audioCodec, undefined);

  assert.deepEqual(validateMediaProbe('{', {}).issues, ['PROBE_INVALID_JSON']);
  assert.deepEqual(validateMediaProbe(null, {}).issues, ['PROBE_INVALID_JSON']);
  const empty = validateMediaProbe({ format: { format_name: 'mp4', duration: '0', size: '0' }, streams: [] });
  assert.equal(empty.ok, false);
  assert.ok(empty.issues.includes('PROBE_ZERO_DURATION'));
  assert.ok(empty.issues.includes('PROBE_ZERO_BYTES'));
  assert.ok(empty.issues.includes('PROBE_MISSING_VIDEO'));
  const ranged = validateMediaProbe(valid, { maxDurationSec: 1 });
  assert.ok(ranged.issues.includes('PROBE_DURATION_OUT_OF_RANGE'));
  const tiny = validateMediaProbe(valid, { minWidth: 3840 });
  assert.ok(tiny.issues.includes('PROBE_RESOLUTION_TOO_SMALL'));
});

const BODY = '这一段用于确认公众号正文的有效字数、标题和本地图片都经过校验。'.repeat(8);
const ARTICLE = [
  '## 结构',
  '',
  BODY,
  '',
  '正文里有 **重点**、*强调* 和 `code`，链接是 [示例](https://example.com/demo)。',
  '',
  '> 引用一句判断。',
  '',
  '- 第一项',
  '- 第二项',
  '',
  '1. 有序',
  '2. 继续',
  '',
  '| 项 | 值 |',
  '| --- | --- |',
  '| 比例 | 16:9 |',
  '',
  '```ts',
  'const answer = 1;',
  '```',
  '',
  '![封面](cover.jpg "封面说明")',
].join('\n');

function renderTheme(theme: WechatTheme) {
  return renderWechatArticle({
    markdown: ARTICLE,
    title: '媒体原语',
    author: '测试作者',
    theme,
    assetsDir: 'media',
    availableAssets: ['cover.jpg'],
  });
}

test('renderWechatArticle keeps six pure-hex capsules and strips active content', () => {
  const rendered = WECHAT_THEMES.map((theme) => renderTheme(theme));
  assert.equal(rendered.length, 6);
  assert.equal(new Set(rendered.map((article) => article.html)).size, 6);
  const marks: Record<WechatTheme, RegExp> = {
    'gallery-white': /background-color:#fbfbf8/,
    'mist-report': /#4f6f73/,
    'warm-paper': /#8a6a48/,
    'mono-margin': /border-left:5px solid #111111/,
    'quiet-tech': /#2f6f8f/,
    'dark-editorial': /background-color:#111315/,
  };
  const implicit = renderWechatArticle({
    markdown: ARTICLE, title: '媒体原语', author: '测试作者', assetsDir: 'media', availableAssets: ['cover.jpg'],
  });
  assert.equal(implicit.html, renderTheme(WECHAT_DEFAULT_THEME).html);
  for (const [index, theme] of WECHAT_THEMES.entries()) {
    const article = rendered[index];
    assert.ok(article);
    assert.match(article.html, marks[theme]);
    assert.equal(article.html.includes(theme), false);
    assert.equal(/rgba\s*\(|linear-gradient|box-shadow|border-radius|\bposition\s*:/i.test(article.html), false);
    assert.equal(article.html.includes('<script'), false);
    assert.equal(article.html.includes('<style'), false);
    assert.equal(article.html.includes('<link'), false);
    assert.equal(article.html.includes('class='), false);
    assert.equal(article.html.includes('javascript:'), false);
    assert.match(article.html, /<h1 style="/);
    assert.match(article.html, /<h2 style="/);
    assert.match(article.html, /<blockquote style="/);
    assert.match(article.html, /<pre style="/);
    assert.match(article.html, /<table style="/);
    assert.match(article.html, /<figure style="[^"]+"><img src="cover\.jpg" alt="封面" style="[^"]+"><figcaption style="[^"]+">封面说明<\/figcaption><\/figure>/);
    assert.deepEqual(article.referencedAssets, ['cover.jpg']);
    assert.ok(article.headings.includes('媒体原语'));
    assert.ok(article.headings.includes('结构'));
    assert.ok(article.plainTextChars >= 200);
    const gate = validateWechatArticle({
      markdown: ARTICLE, html: article.html, availableAssets: ['cover.jpg'], requireImage: true,
    });
    assert.deepEqual(gate.issues, []);
    assert.equal(gate.ok, true);
  }

  const hostile = renderWechatArticle({
    markdown: `${BODY}\n\n你好 <script>alert(1)</script> [点我](javascript:alert(1))\n\n<img src=x onerror="alert(1)">\n\n![丢弃](javascript:alert(1))`,
    title: '安全',
    author: '测试作者',
    assetsDir: 'media',
    availableAssets: [],
  });
  assert.equal(hostile.html.includes('<script'), false);
  assert.equal(hostile.html.includes('javascript:'), false);
  assert.equal(hostile.html.includes('href='), false);
  assert.equal(/<[^>]*\son[a-z]+\s*=/i.test(hostile.html), false);
  assert.match(hostile.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(hostile.html, /点我/);
  const safeGate = validateWechatArticle({
    markdown: `${BODY}\n\n普通段落。`, html: hostile.html, availableAssets: [], minChars: 200,
  });
  assert.equal(safeGate.ok, true);

  rejects(() => renderWechatArticle({
    markdown: '![秘密](../secret.jpg)', title: '标题', author: '作者', assetsDir: 'media', availableAssets: [],
  }), 'WECHAT_INVALID_ASSET_PATH');
  rejects(() => renderWechatArticle({
    markdown: '![坏](cover.jpg;rm)', title: '标题', author: '作者', assetsDir: 'media', availableAssets: ['cover.jpg'],
  }), 'WECHAT_INVALID_ASSET_PATH');
  rejects(() => renderWechatArticle({
    markdown: BODY, title: '标题', author: '作者', theme: 'neon' as WechatTheme, assetsDir: 'media', availableAssets: [],
  }), 'WECHAT_INVALID_THEME');
  rejects(() => renderWechatArticle({
    markdown: BODY, title: '标题', author: '作者', theme: 'minimal-tech' as WechatTheme, assetsDir: 'media', availableAssets: [],
  }), 'WECHAT_INVALID_THEME');
});

test('validateWechatArticle reports broken images, short copy, and unsafe html', () => {
  const article = renderTheme('quiet-tech');
  const broken = validateWechatArticle({
    markdown: ARTICLE, html: article.html, availableAssets: [], minChars: 20,
  });
  assert.equal(broken.ok, false);
  assert.ok(broken.issues.includes('WECHAT_BROKEN_ASSET:cover.jpg'));

  const short = renderWechatArticle({
    markdown: '## 小标题\n\n太短。', title: '短文', author: '作者', assetsDir: 'media', availableAssets: [],
  });
  const shortGate = validateWechatArticle({
    markdown: '## 小标题\n\n太短。', html: short.html, availableAssets: [],
  });
  assert.equal(shortGate.ok, false);
  assert.ok(shortGate.issues.includes('WECHAT_TOO_SHORT'));

  const unsafePath = validateWechatArticle({
    markdown: `![x](../secret.jpg)\n\n${BODY}`, html: article.html, availableAssets: ['cover.jpg'], minChars: 20,
  });
  assert.ok(unsafePath.issues.some((issue) => issue.startsWith('WECHAT_UNSAFE_ASSET')));

  const naked = `<section style="color:#111;"><h1 style="color:#111;">标题</h1><p>${'字'.repeat(220)}</p></section>`;
  const unstyled = validateWechatArticle({ markdown: BODY, html: naked, availableAssets: [], minChars: 20 });
  assert.ok(unstyled.issues.includes('WECHAT_MISSING_INLINE_STYLE:p'));

  const scripted = `<section style="color:#111;"><h1 style="color:#111;">标题</h1><script>alert(1)</script><p style="color:#111;">${'字'.repeat(220)}</p></section>`;
  const scriptGate = validateWechatArticle({ markdown: BODY, html: scripted, availableAssets: [], minChars: 20 });
  assert.ok(scriptGate.issues.includes('WECHAT_UNSAFE_MARKUP'));

  const linked = `<section style="color:#111;"><h1 style="color:#111;">标题</h1><p style="color:#111;"><a href="javascript:alert(1)" style="color:#111;">点</a>${'字'.repeat(220)}</p></section>`;
  const linkGate = validateWechatArticle({ markdown: BODY, html: linked, availableAssets: [], minChars: 20 });
  assert.ok(linkGate.issues.includes('WECHAT_UNSAFE_MARKUP'));
  const gradient = `<section style="background-color:#f7f9fb;color:#152033;"><h1 style="color:#152033;">标题</h1><p style="color:#152033;background:linear-gradient(#ffffff,#000000);">${'字'.repeat(220)}</p></section>`;
  assert.ok(validateWechatArticle({ markdown: BODY, html: gradient, availableAssets: [], minChars: 20 }).issues.includes('WECHAT_STYLE_NOT_WHITELISTED'));
  const rgba = `<section style="background-color:#f7f9fb;color:rgba(21,32,51,1);"><h1 style="color:#152033;">标题</h1><p style="color:#152033;">${'字'.repeat(220)}</p></section>`;
  assert.ok(validateWechatArticle({ markdown: BODY, html: rgba, availableAssets: [], minChars: 20 }).issues.includes('WECHAT_STYLE_NOT_WHITELISTED'));
  const shadow = `<section style="background-color:#f7f9fb;color:#152033;box-shadow:0 1px 2px #111111;"><h1 style="color:#152033;">标题</h1><p style="color:#152033;">${'字'.repeat(220)}</p></section>`;
  assert.ok(validateWechatArticle({ markdown: BODY, html: shadow, availableAssets: [], minChars: 20 }).issues.includes('WECHAT_STYLE_NOT_WHITELISTED'));
  assert.deepEqual(validateWechatArticle({ markdown: '', html: '<p>无标题</p>', availableAssets: [] }).issues
    .filter((issue) => issue === 'WECHAT_MISSING_TITLE' || issue === 'WECHAT_MISSING_HEADING').sort(),
  ['WECHAT_MISSING_HEADING', 'WECHAT_MISSING_TITLE']);
});

test('renderWechatArticle wraps list items in inline paragraphs so bold labels stay inline before colons', () => {
  const markdown = [
    '## 关键检验维度',
    '',
    BODY,
    '',
    '1. **无根容器视频渲染**：在断网、只读根文件系统下完成剪辑与字幕烧录。',
    '2. **输出探测与规格核验**：确认成片字节数大于零且分辨率符合目标画幅。',
    '',
    '- **图文打包**：验证正文图片上传改写与作者留空。',
  ].join('\n');
  for (const theme of WECHAT_THEMES) {
    const rendered = renderWechatArticle({
      markdown,
      title: '列表行内校验',
      author: '测试作者',
      theme,
      assetsDir: '.',
      availableAssets: [],
    });
    assert.match(
      rendered.html,
      /<ol style="[^"]+"><li style="[^"]+"><p style="margin:0;[^"]+"><strong style="display:inline;[^"]+">无根容器视频渲染<\/strong>：在断网、只读根文件系统下完成剪辑与字幕烧录。<\/p><\/li><li style="[^"]+"><p style="margin:0;[^"]+"><strong style="display:inline;[^"]+">输出探测与规格核验<\/strong>：确认成片字节数大于零且分辨率符合目标画幅。<\/p><\/li><\/ol>/,
    );
    assert.match(
      rendered.html,
      /<ul style="[^"]+"><li style="[^"]+"><p style="margin:0;[^"]+"><strong style="display:inline;[^"]+">图文打包<\/strong>：验证正文图片上传改写与作者留空。<\/p><\/li><\/ul>/,
    );
    assert.equal(/<\/strong>\s*(?:<\/p>|<section|<br)/i.test(rendered.html), false);
    const gate = validateWechatArticle({ markdown, html: rendered.html, availableAssets: [] });
    assert.deepEqual(gate.issues, []);
    assert.equal(gate.ok, true);
  }
});
