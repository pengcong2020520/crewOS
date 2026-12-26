import path from 'node:path';

/** Internal capsule ids. They are parameters only and must never be written into article HTML. */
export const WECHAT_THEMES = ['gallery-white', 'mist-report', 'warm-paper', 'mono-margin', 'quiet-tech', 'dark-editorial'] as const;
export type WechatTheme = typeof WECHAT_THEMES[number];
export const WECHAT_DEFAULT_THEME: WechatTheme = 'quiet-tech';

export interface WechatRenderInput {
  markdown: string;
  title: string;
  author: string;
  theme?: WechatTheme;
  assetsDir: string;
  availableAssets: readonly string[];
}
export interface WechatArticle {
  html: string;
  plainTextChars: number;
  referencedAssets: string[];
  headings: string[];
}
export interface WechatValidationInput {
  markdown: string;
  html: string;
  availableAssets: readonly string[];
  minChars?: number;
  requireImage?: boolean;
}
export interface WechatValidation { ok: boolean; issues: string[] }

interface ThemeStyle {
  section: string;
  h1: string;
  h2: string;
  h3: string;
  byline: string;
  p: string;
  blockquote: string;
  ul: string;
  ol: string;
  li: string;
  liP: string;
  pre: string;
  code: string;
  strong: string;
  em: string;
  a: string;
  table: string;
  th: string;
  td: string;
  figure: string;
  img: string;
  figcaption: string;
  chrome: string;
  preCode: string;
}

interface Capsule {
  page: string;
  surface: string;
  text: string;
  muted: string;
  accent: string;
  accentSoft: string;
  line: string;
  h2Width: '3px' | '4px' | '5px';
  strongColor: string;
  strongWeight: '700' | '800';
  strongRule: string;
  quoteBg: string;
  quoteColor: string;
  thBg: string;
  thLine: string;
}

const SANS = "-apple-system,BlinkMacSystemFont,'PingFang SC','Noto Sans SC',sans-serif";
const MONO = 'ui-monospace,SFMono-Regular,Menlo,Consolas,monospace';

function capsuleTheme(c: Capsule): ThemeStyle {
  return {
    section: `margin:0 auto;max-width:677px;padding:12px 2px 32px;background-color:${c.page};color:${c.text};border-top:1px solid ${c.accentSoft};font-family:${SANS};font-size:16px;line-height:1.8;`,
    h1: `margin:0 0 12px;font-size:28px;line-height:1.35;font-weight:700;color:${c.text};`,
    h2: `margin:28px 0 12px;padding-left:12px;border-left:${c.h2Width} solid ${c.accent};font-size:22px;line-height:1.4;font-weight:700;color:${c.text};`,
    h3: `margin:22px 0 8px;font-size:18px;line-height:1.45;font-weight:700;color:${c.accent};`,
    byline: `margin:0 0 22px;font-size:13px;line-height:1.6;color:${c.muted};`,
    p: `margin:0 0 16px;font-size:16px;line-height:1.8;color:${c.text};`,
    blockquote: `margin:0 0 16px;padding:12px 14px;background-color:${c.quoteBg};border-left:3px solid ${c.accent};color:${c.quoteColor};`,
    ul: `margin:0 0 16px;padding-left:1.3em;color:${c.text};`,
    ol: `margin:0 0 16px;padding-left:1.4em;color:${c.text};`,
    li: `margin:0 0 6px;line-height:1.75;color:${c.text};`,
    liP: `margin:0;font-size:16px;line-height:1.75;color:${c.text};`,
    pre: `margin:0 0 16px;padding:14px 16px;background-color:${c.surface};color:${c.text};border:1px solid ${c.line};font-family:${MONO};font-size:13px;line-height:1.6;`,
    code: `padding:0 4px;background-color:${c.thBg};color:${c.strongColor};font-family:${MONO};font-size:14px;`,
    strong: `display:inline;color:${c.strongColor};font-weight:${c.strongWeight};border-bottom:${c.strongRule};`,
    em: `font-style:italic;color:${c.text};`,
    a: `color:${c.accent};text-decoration:underline;`,
    table: `width:100%;margin:0 0 16px;border-collapse:collapse;background-color:${c.surface};color:${c.text};border:1px solid ${c.line};font-size:14px;`,
    th: `padding:8px 10px;background-color:${c.thBg};color:${c.text};border-bottom:1px solid ${c.thLine};text-align:left;font-weight:700;`,
    td: `padding:8px 10px;border:1px solid ${c.line};background-color:${c.surface};color:${c.text};vertical-align:top;`,
    figure: `margin:0 0 18px;background-color:${c.surface};border:1px solid ${c.line};`,
    img: 'display:block;width:100%;height:auto;',
    figcaption: `margin:8px 0 0;font-size:13px;line-height:1.5;color:${c.muted};text-align:center;`,
    chrome: `background-color:${c.surface};color:${c.text};`,
    preCode: `font-family:${MONO};font-size:13px;line-height:1.6;background-color:${c.surface};color:${c.text};`,
  };
}

const THEMES: Record<WechatTheme, ThemeStyle> = {
  'gallery-white': capsuleTheme({
    page: '#fbfbf8', surface: '#fffffc', text: '#1f1f1f', muted: '#6f6f68', accent: '#1f1f1f', accentSoft: '#9a8f7a', line: '#e4e1d8',
    h2Width: '3px', strongColor: '#111111', strongWeight: '700', strongRule: '1px solid #9a8f7a',
    quoteBg: '#f4f2ea', quoteColor: '#3d3d38', thBg: '#f0eee7', thLine: '#d8d3c8',
  }),
  'mist-report': capsuleTheme({
    page: '#f4f6f5', surface: '#ffffff', text: '#25313a', muted: '#68737d', accent: '#4f6f73', accentSoft: '#8a969b', line: '#dbe1df',
    h2Width: '4px', strongColor: '#25313a', strongWeight: '700', strongRule: '2px solid #aab6b5',
    quoteBg: '#edf1f0', quoteColor: '#46525a', thBg: '#e7ecea', thLine: '#cbd5d2',
  }),
  'warm-paper': capsuleTheme({
    page: '#fbf7ef', surface: '#fffdf8', text: '#2f2923', muted: '#766b60', accent: '#8a6a48', accentSoft: '#c8b89c', line: '#e5dac8',
    h2Width: '4px', strongColor: '#5f452c', strongWeight: '700', strongRule: '2px solid #d9c6a8',
    quoteBg: '#f5efe4', quoteColor: '#574b3f', thBg: '#efe6d7', thLine: '#d8c8ae',
  }),
  'mono-margin': capsuleTheme({
    page: '#ffffff', surface: '#ffffff', text: '#111111', muted: '#666666', accent: '#111111', accentSoft: '#b7b7b7', line: '#d9d9d9',
    h2Width: '5px', strongColor: '#111111', strongWeight: '800', strongRule: '2px solid #111111',
    quoteBg: '#f5f5f5', quoteColor: '#333333', thBg: '#eeeeee', thLine: '#cfcfcf',
  }),
  'quiet-tech': capsuleTheme({
    page: '#f7f9fb', surface: '#ffffff', text: '#152033', muted: '#647181', accent: '#2f6f8f', accentSoft: '#aeb8c2', line: '#dfe6ec',
    h2Width: '4px', strongColor: '#1f536b', strongWeight: '700', strongRule: '2px solid #b8c9d2',
    quoteBg: '#eef4f6', quoteColor: '#334453', thBg: '#e9eff3', thLine: '#ccd7df',
  }),
  'dark-editorial': capsuleTheme({
    page: '#111315', surface: '#171a1d', text: '#f4f1ea', muted: '#b9b6ad', accent: '#b8a36a', accentSoft: '#6f7f8f', line: '#2b3034',
    h2Width: '4px', strongColor: '#f4f1ea', strongWeight: '800', strongRule: '2px solid #b8a36a',
    quoteBg: '#1e2226', quoteColor: '#ddd6c8', thBg: '#20252a', thLine: '#3a4148',
  }),
};

const KEY_TAGS = ['section', 'h1', 'h2', 'h3', 'p', 'blockquote', 'ul', 'ol', 'li', 'pre', 'code', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'figure', 'img', 'figcaption', 'a', 'strong', 'em'];

type Block =
  | { kind: 'h'; level: 1 | 2 | 3; text: string }
  | { kind: 'p'; text: string }
  | { kind: 'quote'; lines: string[] }
  | { kind: 'ul' | 'ol'; items: string[] }
  | { kind: 'code'; text: string }
  | { kind: 'table'; header: string[]; rows: string[][] }
  | { kind: 'figure'; alt: string; src: string; caption: string };

function fail(code: string): never {
  throw new Error(code);
}

function isTheme(value: string): value is WechatTheme {
  return (WECHAT_THEMES as readonly string[]).includes(value);
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function plainChars(value: string): number {
  return [...value.replace(/\s+/g, '')].length;
}

function displayText(value: unknown, maxChars: number, code: string): string {
  if (typeof value !== 'string') fail(code);
  const text = value.trim();
  if (text.length === 0 || [...text].length > maxChars || /[\u0000-\u001f\u007f]/.test(text)) fail(code);
  return text;
}

/** Safe relative path. `.` alone is the article asset root; every other segment is a plain filename token. */
export function normalizeAssetPath(value: string): string {
  if (typeof value !== 'string') fail('WECHAT_INVALID_ASSET_PATH');
  const trimmed = value.trim().replace(/^\.\//, '');
  if (trimmed === '.') return '.';
  if (trimmed.length === 0 || trimmed.length > 180 || trimmed.includes('\0') || trimmed.includes('\\')) fail('WECHAT_INVALID_ASSET_PATH');
  if (trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) fail('WECHAT_INVALID_ASSET_PATH');
  let decoded = trimmed;
  try { decoded = decodeURIComponent(trimmed); } catch { fail('WECHAT_INVALID_ASSET_PATH'); }
  const parts = decoded.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) fail('WECHAT_INVALID_ASSET_PATH');
  if (parts.some((part) => !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part))) fail('WECHAT_INVALID_ASSET_PATH');
  return parts.join('/');
}

function assetRoot(assetsDir: string): string {
  const root = normalizeAssetPath(assetsDir);
  return root === '.' ? '' : root;
}

function resolveLocalAsset(assetsDir: string, src: string): string {
  const root = assetRoot(assetsDir);
  const relative = normalizeAssetPath(src);
  if (relative === '.') fail('WECHAT_INVALID_ASSET_PATH');
  const combined = root ? `${root}/${relative}` : relative;
  const normalized = path.posix.normalize(combined);
  if (normalized.startsWith('..') || path.posix.isAbsolute(normalized)) fail('WECHAT_INVALID_ASSET_PATH');
  if (root && normalized !== root && !normalized.startsWith(`${root}/`)) fail('WECHAT_INVALID_ASSET_PATH');
  return relative;
}

function safeHttpUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    if (url.username || url.password) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

function classifyImage(assetsDir: string, src: string): { kind: 'external'; url: string } | { kind: 'local'; path: string } | { kind: 'drop' } {
  const trimmed = src.trim();
  if (/^(?:javascript|data|vbscript|file):/i.test(trimmed)) return { kind: 'drop' };
  if (/^https?:\/\//i.test(trimmed)) {
    const url = safeHttpUrl(trimmed);
    return url ? { kind: 'external', url } : { kind: 'drop' };
  }
  return { kind: 'local', path: resolveLocalAsset(assetsDir, trimmed) };
}

function renderInline(input: string, theme: ThemeStyle): string {
  let html = '';
  let index = 0;
  while (index < input.length) {
    if (input.startsWith('`', index)) {
      const end = input.indexOf('`', index + 1);
      if (end > index) {
        html += `<code style="${theme.code}">${escapeHtml(input.slice(index + 1, end))}</code>`;
        index = end + 1;
        continue;
      }
    }
    if (input.startsWith('**', index)) {
      const end = input.indexOf('**', index + 2);
      if (end > index + 1) {
        html += `<strong style="${theme.strong}">${renderInline(input.slice(index + 2, end), theme)}</strong>`;
        index = end + 2;
        continue;
      }
    }
    const link = /^\[([^\]]+)\]\(([^)\s]+)\)/.exec(input.slice(index));
    if (link) {
      const label = link[1] ?? '';
      const href = link[2] ?? '';
      const safe = /^(?:javascript|data|vbscript|file):/i.test(href) ? undefined : safeHttpUrl(href);
      html += safe
        ? `<a href="${escapeHtml(safe)}" style="${theme.a}">${renderInline(label, theme)}</a>`
        : renderInline(label, theme);
      index += link[0].length;
      continue;
    }
    if (input.startsWith('*', index)) {
      const end = input.indexOf('*', index + 1);
      if (end > index + 1 && !input.slice(index + 1, end).includes('\n')) {
        html += `<em style="${theme.em}">${renderInline(input.slice(index + 1, end), theme)}</em>`;
        index = end + 1;
        continue;
      }
    }
    const nextMark = ['`', '*', '['].reduce((at, mark) => {
      const found = input.indexOf(mark, index + (input[index] === mark ? 1 : 0));
      return found >= 0 && found < at ? found : at;
    }, input.length);
    html += escapeHtml(input.slice(index, Math.max(nextMark, index + 1)));
    index = Math.max(nextMark, index + 1);
  }
  return html;
}

function splitRow(line: string): string[] {
  let text = line.trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.endsWith('|')) text = text.slice(0, -1);
  return text.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
}

function startsBlock(line: string, next: string): boolean {
  return line.startsWith('```') || /^(#{1,3})\s+\S/.test(line) || line.startsWith('>')
    || /^[-*]\s+\S/.test(line) || /^\d+\.\s+\S/.test(line)
    || /^!\[[^\]]*\]\([^)\s]+/.test(line)
    || (line.includes('|') && isTableSeparator(next));
}

function parseBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  if (lines.length > 4_000) fail('WECHAT_INVALID_MARKDOWN');
  const blocks: Block[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? '';
    if (line.trim() === '') { index += 1; continue; }
    if (line.startsWith('```')) {
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !(lines[index] ?? '').startsWith('```')) {
        body.push(lines[index] ?? '');
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push({ kind: 'code', text: body.join('\n') });
      continue;
    }
    const heading = /^(#{1,3})\s+(\S.*)$/.exec(line);
    if (heading?.[1] && heading[2]) {
      const level = heading[1].length;
      if (level === 1 || level === 2 || level === 3) blocks.push({ kind: 'h', level, text: heading[2].trim() });
      index += 1;
      continue;
    }
    if (line.startsWith('>')) {
      const quote: string[] = [];
      while (index < lines.length && (lines[index] ?? '').startsWith('>')) {
        quote.push((lines[index] ?? '').replace(/^>\s?/, ''));
        index += 1;
      }
      blocks.push({ kind: 'quote', lines: quote });
      continue;
    }
    if (/^[-*]\s+\S/.test(line)) {
      const items: string[] = [];
      while (index < lines.length && /^[-*]\s+\S/.test(lines[index] ?? '')) {
        items.push((lines[index] ?? '').replace(/^[-*]\s+/, ''));
        index += 1;
      }
      blocks.push({ kind: 'ul', items });
      continue;
    }
    if (/^\d+\.\s+\S/.test(line)) {
      const items: string[] = [];
      while (index < lines.length && /^\d+\.\s+\S/.test(lines[index] ?? '')) {
        items.push((lines[index] ?? '').replace(/^\d+\.\s+/, ''));
        index += 1;
      }
      blocks.push({ kind: 'ol', items });
      continue;
    }
    if (line.includes('|') && isTableSeparator(lines[index + 1] ?? '')) {
      const header = splitRow(line);
      index += 2;
      const rows: string[][] = [];
      while (index < lines.length && (lines[index] ?? '').includes('|') && (lines[index] ?? '').trim() !== '') {
        rows.push(splitRow(lines[index] ?? ''));
        index += 1;
      }
      blocks.push({ kind: 'table', header, rows });
      continue;
    }
    const image = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)\s*$/.exec(line);
    if (image) {
      blocks.push({ kind: 'figure', alt: image[1] ?? '', src: image[2] ?? '', caption: image[3] || image[1] || '图片' });
      index += 1;
      continue;
    }
    const paragraph = [line];
    index += 1;
    while (index < lines.length && (lines[index] ?? '').trim() !== '' && !startsBlock(lines[index] ?? '', lines[index + 1] ?? '')) {
      paragraph.push(lines[index] ?? '');
      index += 1;
    }
    blocks.push({ kind: 'p', text: paragraph.join('\n') });
    if (blocks.length > 2_000) fail('WECHAT_INVALID_MARKDOWN');
  }
  return blocks;
}

function renderBlocks(blocks: readonly Block[], theme: ThemeStyle, assetsDir: string, referenced: string[]): string {
  const seen = new Set<string>();
  const remember = (asset: string) => {
    if (!seen.has(asset)) {
      seen.add(asset);
      referenced.push(asset);
    }
  };
  return blocks.map((block) => {
    if (block.kind === 'h') {
      const tag = `h${block.level}`;
      const style = block.level === 1 ? theme.h1 : block.level === 2 ? theme.h2 : theme.h3;
      return `<${tag} style="${style}">${renderInline(block.text, theme)}</${tag}>`;
    }
    if (block.kind === 'p') {
      return `<p style="${theme.p}">${block.text.split('\n').map((line) => renderInline(line, theme)).join('<br>')}</p>`;
    }
    if (block.kind === 'quote') {
      const inner = block.lines.map((line) => `<p style="${theme.p}">${renderInline(line, theme)}</p>`).join('');
      return `<blockquote style="${theme.blockquote}">${inner}</blockquote>`;
    }
    if (block.kind === 'ul' || block.kind === 'ol') {
      const tag = block.kind;
      const items = block.items
        .map((item) => `<li style="${theme.li}"><p style="${theme.liP}">${renderInline(item, theme)}</p></li>`)
        .join('');
      return `<${tag} style="${theme[tag]}">${items}</${tag}>`;
    }
    if (block.kind === 'code') {
      return `<pre style="${theme.pre}"><code style="${theme.preCode}">${escapeHtml(block.text)}</code></pre>`;
    }
    if (block.kind === 'table') {
      const head = block.header.map((cell) => `<th style="${theme.th}">${renderInline(cell, theme)}</th>`).join('');
      const body = block.rows.map((row) => {
        const cells = row.map((cell) => `<td style="${theme.td}">${renderInline(cell, theme)}</td>`).join('');
        return `<tr style="${theme.chrome}">${cells}</tr>`;
      }).join('');
      return `<table style="${theme.table}"><thead style="${theme.chrome}"><tr style="${theme.chrome}">${head}</tr></thead><tbody style="${theme.chrome}">${body}</tbody></table>`;
    }
    if (block.kind !== 'figure') fail('WECHAT_INVALID_MARKDOWN');
    const image = classifyImage(assetsDir, block.src);
    if (image.kind === 'drop') return `<p style="${theme.p}">${escapeHtml(block.alt || block.caption)}</p>`;
    if (image.kind === 'local') remember(image.path);
    const src = image.kind === 'local' ? image.path : image.url;
    const caption = block.caption || block.alt || '图片';
    return `<figure style="${theme.figure}"><img src="${escapeHtml(src)}" alt="${escapeHtml(block.alt)}" style="${theme.img}"><figcaption style="${theme.figcaption}">${escapeHtml(caption)}</figcaption></figure>`;
  }).join('');
}

export function renderWechatArticle(input: WechatRenderInput): WechatArticle {
  const themeName = input.theme ?? WECHAT_DEFAULT_THEME;
  if (!isTheme(themeName)) fail('WECHAT_INVALID_THEME');
  const theme = THEMES[themeName];
  const title = displayText(input.title, 120, 'WECHAT_INVALID_TITLE');
  const author = displayText(input.author, 40, 'WECHAT_INVALID_AUTHOR');
  if (typeof input.markdown !== 'string' || input.markdown.length > 80_000) fail('WECHAT_INVALID_MARKDOWN');
  if (!Array.isArray(input.availableAssets)) fail('WECHAT_INVALID_ASSET_PATH');
  for (const asset of input.availableAssets) normalizeAssetPath(asset);
  assetRoot(input.assetsDir);
  const referencedAssets: string[] = [];
  const blocks = parseBlocks(input.markdown);
  const body = renderBlocks(blocks, theme, input.assetsDir, referencedAssets);
  const headings = [title, ...blocks.flatMap((block) => block.kind === 'h' ? [block.text] : [])];
  const html = `<section style="${theme.section}"><h1 style="${theme.h1}">${escapeHtml(title)}</h1><p style="${theme.byline}">${escapeHtml(author)}</p>${body}</section>`;
  return { html, plainTextChars: plainChars(visibleText(html)), referencedAssets, headings };
}

export function visibleText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function markdownLocalImages(markdown: string): string[] {
  const found: string[] = [];
  const pattern = /!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  for (const match of markdown.matchAll(pattern)) {
    const src = match[1] ?? '';
    if (/^(?:https?:)?\/\//i.test(src) || /^(?:javascript|data|vbscript|file):/i.test(src)) continue;
    found.push(src.trim());
  }
  return found;
}

function htmlLocalImages(html: string): string[] {
  const found: string[] = [];
  const pattern = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  for (const match of html.matchAll(pattern)) {
    const src = (match[1] ?? match[2] ?? '').trim();
    if (/^https?:\/\//i.test(src)) continue;
    found.push(src);
  }
  return found;
}

function forbiddenStyle(style: string): boolean {
  if (/rgba\s*\(|hsla?\s*\(|rgb\s*\(|linear-gradient|radial-gradient|conic-gradient|box-shadow|text-shadow|\bposition\s*:|url\s*\(|expression\s*\(/i.test(style)) return true;
  if (/::|:(?:before|after|hover|focus|active)\b/i.test(style)) return true;
  if (/(^|;)\s*background\s*:/i.test(style)) return true;
  if (/#[0-9a-f]{8}\b|#[0-9a-f]{4}\b/i.test(style)) return true;
  if (/\b(?:transparent|currentcolor|white|black|red|blue|green|gray|grey|inherit)\b/i.test(style)) return true;
  return false;
}

function styleNotWhitelisted(html: string): boolean {
  if (/<\s*style\b/i.test(html)) return true;
  for (const match of html.matchAll(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    if (forbiddenStyle(match[1] ?? match[2] ?? '')) return true;
  }
  return false;
}

function unsafeMarkup(html: string): boolean {
  if (/<\s*script\b/i.test(html) || /<\/\s*script/i.test(html)) return true;
  for (const match of html.matchAll(/<([A-Za-z][^>\s]*)\b([^>]*)>/g)) {
    const attrs = match[2] ?? '';
    if (/\son[a-z]+\s*=/i.test(` ${attrs}`)) return true;
    if (/\b(?:href|src)\s*=\s*['"]?\s*(?:javascript|data|vbscript):/i.test(attrs)) return true;
  }
  return false;
}

function missingInlineStyles(html: string): string[] {
  const missing: string[] = [];
  const pattern = /<([A-Za-z][A-Za-z0-9]*)\b([^>]*)>/g;
  for (const match of html.matchAll(pattern)) {
    const tag = (match[1] ?? '').toLowerCase();
    if (!KEY_TAGS.includes(tag)) continue;
    const attrs = match[2] ?? '';
    if (!/\bstyle\s*=\s*(?:"[^"]+"|'[^']+')/i.test(attrs)) missing.push(tag);
  }
  return missing;
}

function headingText(html: string, tag: 'h1' | 'h2' | 'h3'): string[] {
  const found: string[] = [];
  const pattern = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'gi');
  for (const match of html.matchAll(pattern)) found.push(visibleText(match[1] ?? '').trim());
  return found;
}

/** `wechat_article_valid`: paste-ready inline HTML, local assets, and a closed XSS check. */
export function validateWechatArticle(input: WechatValidationInput): WechatValidation {
  const issues: string[] = [];
  const markdown = typeof input.markdown === 'string' ? input.markdown : '';
  const html = typeof input.html === 'string' ? input.html : '';
  const minChars = input.minChars ?? 200;
  if (typeof input.markdown !== 'string' || typeof input.html !== 'string') issues.push('WECHAT_INVALID_INPUT');
  const titles = headingText(html, 'h1').filter((text) => text.length > 0);
  if (titles.length === 0) issues.push('WECHAT_MISSING_TITLE');
  const headings = [...headingText(html, 'h1'), ...headingText(html, 'h2'), ...headingText(html, 'h3')]
    .filter((text) => text.length > 0);
  if (headings.length === 0) issues.push('WECHAT_MISSING_HEADING');
  if (plainChars(visibleText(html)) < minChars) issues.push('WECHAT_TOO_SHORT');
  const allowed = new Set<string>();
  for (const asset of input.availableAssets ?? []) {
    try { allowed.add(normalizeAssetPath(asset)); }
    catch { issues.push('WECHAT_UNSAFE_ASSET'); }
  }
  const referenced = [...markdownLocalImages(markdown), ...htmlLocalImages(html)];
  for (const src of referenced) {
    try {
      const normalized = normalizeAssetPath(src);
      if (!allowed.has(normalized)) issues.push(`WECHAT_BROKEN_ASSET:${normalized}`);
    } catch {
      issues.push(`WECHAT_UNSAFE_ASSET:${src.slice(0, 80)}`);
    }
  }
  if (input.requireImage && !/<img\b/i.test(html)) issues.push('WECHAT_MISSING_IMAGE');
  if (unsafeMarkup(html)) issues.push('WECHAT_UNSAFE_MARKUP');
  if (styleNotWhitelisted(html)) issues.push('WECHAT_STYLE_NOT_WHITELISTED');
  for (const tag of missingInlineStyles(html)) issues.push(`WECHAT_MISSING_INLINE_STYLE:${tag}`);
  return { ok: issues.length === 0, issues: [...new Set(issues)] };
}
