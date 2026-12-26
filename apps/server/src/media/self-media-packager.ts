import { validateEditPlan, type EditPlan } from './edl-schema.js';
import { buildMediaSandboxDockerArgs, compileFfmpegArgs } from './render-edl.js';
import {
  WECHAT_THEMES,
  normalizeAssetPath,
  renderWechatArticle,
  validateWechatArticle,
  visibleText,
  type WechatTheme,
  type WechatValidation,
} from './wechat-renderer.js';

/** Word joiner. The renderer rejects an empty author, while draft payloads must keep author blank. */
const BLANK_AUTHOR_MARK = '\u2060';

const THEME_LABELS = [
  'gallery white',
  'mist report',
  'warm paper',
  'mono margin',
  'quiet tech',
  'dark editorial',
  '画廊白',
  '雾灰报告',
  '暖白纸本',
  '黑白边注',
  '静奢科技',
  '深色特刊',
] as const;

export interface WechatImageSlot {
  path: string;
  width: number;
  height: number;
  alt?: string;
}

export interface WechatPublishSpec {
  schemaVersion: 1;
  title: string;
  digest: string;
  theme: WechatTheme;
  author: '';
  coverImage: WechatImageSlot;
  bodyImages: WechatImageSlot[];
  replaceExistingByTitle: boolean;
}

export interface WechatDraftPayload {
  title: string;
  author: '';
  digest: string;
  content: string;
  replacePolicy: 'create_then_delete_old_same_title' | 'create_only';
}

export interface ValidateSelfMediaInput {
  editPlan: unknown;
  wechatMarkdown: string;
  publishSpec: unknown;
  assetsDir?: string;
}

export interface PackageSelfMediaInput extends ValidateSelfMediaInput {
  /** Host directory bind-mounted read-only at `/inputs`. */
  hostInputsDir: string;
  /** Host directory bind-mounted read-write at `/outputs`. */
  hostOutputsDir: string;
  /** Pinned `name@sha256:<64 hex>` image. This module never pulls it. */
  image: string;
}

export interface ValidatedSelfMedia {
  editPlan: EditPlan;
  wechatHtml: string;
  wechatValidation: WechatValidation;
  draftPayload: WechatDraftPayload;
}

export interface PackagedSelfMedia extends ValidatedSelfMedia {
  ffmpegArgv: string[];
  dockerArgv: string[];
}

function fail(code: string): never {
  throw new Error(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], code: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(code);
  }
}

function codePoints(value: string): number {
  return [...value].length;
}

function plainText(value: string, maxChars: number, code: string): string {
  const text = value.trim();
  if (text.length === 0 || codePoints(text) > maxChars || /[\u0000-\u001f\u007f]/.test(text)) fail(code);
  return text;
}

function isTheme(value: string): value is WechatTheme {
  return (WECHAT_THEMES as readonly string[]).includes(value);
}

function themeLeak(value: string): string | undefined {
  for (const theme of WECHAT_THEMES) {
    const pattern = new RegExp(`(?:^|[^a-z0-9])${theme}(?:$|[^a-z0-9])`, 'i');
    if (pattern.test(value)) return theme;
  }
  const folded = value.toLowerCase();
  for (const label of THEME_LABELS) {
    if (folded.includes(label)) return label;
  }
  return undefined;
}

function assertNoThemeLeak(value: string): void {
  const leaked = themeLeak(value);
  if (leaked) fail(`WECHAT_THEME_LEAKED:${leaked}`);
}

function imageSlot(value: unknown, width: number, height: number, code: string): WechatImageSlot {
  if (!isRecord(value)) fail(code);
  exactKeys(value, ['path', 'width', 'height', 'alt'], code);
  if (typeof value.path !== 'string' || value.width !== width || value.height !== height) fail(code);
  const slot: WechatImageSlot = { path: normalizeAssetPath(value.path), width, height };
  if (value.alt !== undefined) {
    if (typeof value.alt !== 'string') fail(code);
    slot.alt = plainText(value.alt, 80, code);
    assertNoThemeLeak(slot.alt);
  }
  return slot;
}

/** Fail closed. `author` must be exactly `""`, and omitted `replaceExistingByTitle` becomes true. */
export function parseWechatPublishSpec(raw: unknown): WechatPublishSpec {
  if (!isRecord(raw)) fail('WECHAT_SPEC_INVALID');
  exactKeys(raw, ['schemaVersion', 'title', 'digest', 'theme', 'author', 'coverImage', 'bodyImages', 'replaceExistingByTitle'], 'WECHAT_SPEC_FIELD');
  if (raw.schemaVersion !== 1) fail('WECHAT_SPEC_SCHEMA');
  if (typeof raw.title !== 'string') fail('WECHAT_SPEC_TITLE');
  const title = plainText(raw.title, 64, 'WECHAT_SPEC_TITLE');
  if (typeof raw.digest !== 'string') fail('WECHAT_SPEC_DIGEST');
  const digest = plainText(raw.digest, 120, 'WECHAT_SPEC_DIGEST');
  if (typeof raw.theme !== 'string' || !isTheme(raw.theme)) fail('WECHAT_SPEC_THEME');
  if (raw.author !== '') fail('WECHAT_SPEC_AUTHOR');
  const coverImage = imageSlot(raw.coverImage, 900, 383, 'WECHAT_SPEC_COVER');
  if (!Array.isArray(raw.bodyImages) || raw.bodyImages.length > 12) fail('WECHAT_SPEC_BODY_IMAGE');
  const bodyImages = raw.bodyImages.map((item) => imageSlot(item, 1200, 800, 'WECHAT_SPEC_BODY_IMAGE'));
  const seen = new Set<string>();
  for (const slot of [coverImage, ...bodyImages]) {
    if (seen.has(slot.path)) fail('WECHAT_SPEC_BODY_IMAGE');
    seen.add(slot.path);
  }
  if (raw.replaceExistingByTitle !== undefined && typeof raw.replaceExistingByTitle !== 'boolean') fail('WECHAT_SPEC_REPLACE');
  const replaceExistingByTitle = raw.replaceExistingByTitle !== false;
  assertNoThemeLeak(title);
  assertNoThemeLeak(digest);
  return {
    schemaVersion: 1,
    title,
    digest,
    theme: raw.theme,
    author: '',
    coverImage,
    bodyImages,
    replaceExistingByTitle,
  };
}

function articleSummary(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const quote: string[] = [];
  let seen = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === '') {
      if (seen) break;
      continue;
    }
    if (!line.startsWith('>')) fail('WECHAT_SUMMARY_MISSING');
    seen = true;
    quote.push(line.replace(/^>\s?/, '').trim());
  }
  if (!seen) fail('WECHAT_SUMMARY_MISSING');
  const matched = /^本文摘要[:：]([\s\S]*)$/.exec(quote.join(''));
  if (!matched?.[1]) fail('WECHAT_SUMMARY_MISSING');
  return matched[1].trim();
}

function assertDraftMarkdown(markdown: string, title: string): void {
  if (markdown.includes(BLANK_AUTHOR_MARK)) fail('WECHAT_AUTHOR_MARK_COLLISION');
  const summary = articleSummary(markdown);
  const summaryChars = codePoints(summary);
  if (summaryChars < 120 || summaryChars > 180) fail('WECHAT_SUMMARY_LENGTH');
  assertNoThemeLeak(summary);
  for (const rawLine of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    if (/^#(?!#)\s+\S/.test(rawLine.trim())) fail('WECHAT_DUPLICATE_H1');
  }
  const leaked = themeLeak(markdown);
  if (leaked) fail(`WECHAT_THEME_LEAKED:${leaked}`);
  if (title.length > 0 && markdown.includes(`# ${title}`)) fail('WECHAT_DUPLICATE_H1');
}

function h1Texts(html: string): string[] {
  const found: string[] = [];
  for (const match of html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)) {
    found.push(visibleText(match[1] ?? '').trim());
  }
  return found;
}

function assertRenderedArticle(html: string, title: string): void {
  assertNoThemeLeak(html);
  if (/<\s*style\b|rgba\s*\(|hsla?\s*\(|linear-gradient|radial-gradient|conic-gradient|box-shadow|text-shadow/i.test(html)) {
    fail('WECHAT_STYLE_NOT_WHITELISTED');
  }
  const titles = h1Texts(html);
  if (titles.length !== 1 || titles[0] !== title) fail('WECHAT_DUPLICATE_H1');
}

/** Validate declared data and compose article HTML in memory without constructing execution parameters. */
export function validateSelfMediaArtifacts(input: ValidateSelfMediaInput): ValidatedSelfMedia {
  if (!isRecord(input) || typeof input.wechatMarkdown !== 'string') fail('WECHAT_SPEC_INVALID');
  const editPlan = validateEditPlan(input.editPlan);
  const spec = parseWechatPublishSpec(input.publishSpec);
  assertDraftMarkdown(input.wechatMarkdown, spec.title);
  const assetsDir = input.assetsDir ?? '.';
  const availableAssets = [spec.coverImage.path, ...spec.bodyImages.map((slot) => slot.path)];
  const rendered = renderWechatArticle({
    markdown: input.wechatMarkdown,
    title: spec.title,
    author: BLANK_AUTHOR_MARK,
    theme: spec.theme,
    assetsDir,
    availableAssets,
  });
  if (!rendered.html.includes(BLANK_AUTHOR_MARK)) fail('WECHAT_AUTHOR_MARK_MISSING');
  const wechatHtml = rendered.html.replaceAll(BLANK_AUTHOR_MARK, '');
  if (wechatHtml.includes(BLANK_AUTHOR_MARK)) fail('WECHAT_AUTHOR_MARK_MISSING');
  assertRenderedArticle(wechatHtml, spec.title);
  const wechatValidation = validateWechatArticle({
    markdown: input.wechatMarkdown,
    html: wechatHtml,
    availableAssets,
    minChars: 200,
  });
  if (!wechatValidation.ok) fail(`WECHAT_ARTICLE_INVALID:${wechatValidation.issues.join(',')}`);
  return {
    editPlan,
    wechatHtml,
    wechatValidation,
    draftPayload: {
      title: spec.title,
      author: '',
      digest: spec.digest,
      content: wechatHtml,
      replacePolicy: spec.replaceExistingByTitle ? 'create_then_delete_old_same_title' : 'create_only',
    },
  };
}

/**
 * Assemble validated artifacts and execution parameters. No network, ffmpeg, or draft API calls.
 * ffmpeg sees `/inputs` and `/outputs`; docker mounts the host directories onto those paths.
 */
export function packageSelfMediaArtifacts(input: PackageSelfMediaInput): PackagedSelfMedia {
  const validated = validateSelfMediaArtifacts(input);
  const compiled = compileFfmpegArgs(validated.editPlan, { inputsDir: '/inputs', outputsDir: '/outputs' });
  const ffmpegArgv = ['ffmpeg', ...compiled.renderArgs];
  const dockerArgv = buildMediaSandboxDockerArgs({
    image: input.image,
    inputsDir: input.hostInputsDir,
    outputsDir: input.hostOutputsDir,
    commandArgs: ffmpegArgv,
  });
  return { ...validated, ffmpegArgv, dockerArgv };
}
