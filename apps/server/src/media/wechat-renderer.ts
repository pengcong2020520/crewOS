import path from 'node:path';

export const WECHAT_THEMES = ['minimal-tech', 'deep-blue', 'magazine'] as const;
export type WechatTheme = typeof WECHAT_THEMES[number];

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
}

const SANS = "-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Noto Sans SC',sans-serif";
const MONO = "ui-monospace,SFMono-Regular,Menlo,Consolas,monospace";
const SERIF = "Georgia,'Iowan Old Style','Songti SC','Noto Serif SC',serif";

const THEMES: Record<WechatTheme, ThemeStyle> = {
  'minimal-tech': {
    section: `margin:0 auto;max-width:677px;padding:8px 4px 28px;background:#ffffff;color:#1f2937;font-family:${SANS};font-size:16px;line-height:1.75;word-break:break-word;`,
    h1: 'margin:0 0 8px;font-size:28px;line-height:1.35;font-weight:700;letter-spacing:-0.02em;color:#111827;',
    h2: 'margin:28px 0 12px;padding-bottom:6px;border-bottom:1px solid #e5e7eb;font-size:22px;line-height:1.4;font-weight:700;color:#111827;',
    h3: 'margin:22px 0 8px;font-size:18px;line-height:1.45;font-weight:650;color:#374151;',
    byline: 'margin:0 0 22px;font-size:13px;letter-spacing:0.04em;color:#6b7280;',
    p: 'margin:0 0 16px;font-size:16px;line-height:1.8;color:#1f2937;',
    blockquote: 'margin:0 0 16px;padding:10px 14px;border-left:3px solid #111827;background:#f9fafb;color:#4b5563;',
    ul: 'margin:0 0 16px;padding-left:1.3em;',
    ol: 'margin:0 0 16px;padding-left:1.4em;',
    li: 'margin:0 0 6px;line-height:1.75;',
    pre: `margin:0 0 16px;padding:14px 16px;overflow-x:auto;border-radius:8px;background:#111827;color:#f9fafb;font-family:${MONO};font-size:13px;line-height:1.6;`,
    code: `padding:0.1em 0.35em;border-radius:4px;background:#f3f4f6;color:#111827;font-family:${MONO};font-size:0.92em;`,
    strong: 'font-weight:700;color:#111827;',
    em: 'font-style:italic;',
    a: 'color:#111827;text-decoration:underline;',
    table: 'width:100%;margin:0 0 16px;border-collapse:collapse;font-size:14px;',
    th: 'padding:8px 10px;border:1px solid #e5e7eb;background:#f3f4f6;text-align:left;font-weight:650;',
    td: 'padding:8px 10px;border:1px solid #e5e7eb;vertical-align:top;',
    figure: 'margin:0 0 18px;',
    img: 'display:block;width:100%;height:auto;border-radius:8px;',
    figcaption: 'margin-top:6px;font-size:13px;line-height:1.5;color:#6b7280;text-align:center;',
  },
  'deep-blue': {
    section: `margin:0 auto;max-width:677px;padding:12px 6px 32px;background:#f4f7fb;color:#0f2744;font-family:${SANS};font-size:16px;line-height:1.75;word-break:break-word;`,
    h1: 'margin:0 0 8px;font-size:28px;line-height:1.35;font-weight:700;color:#0b1f44;',
    h2: 'margin:28px 0 12px;padding-left:10px;border-left:4px solid #1d4ed8;font-size:22px;line-height:1.4;font-weight:700;color:#0b1f44;',
    h3: 'margin:22px 0 8px;font-size:18px;line-height:1.45;font-weight:650;color:#1e3a8a;',
    byline: 'margin:0 0 22px;font-size:13px;letter-spacing:0.04em;color:#1d4ed8;',
    p: 'margin:0 0 16px;font-size:16px;line-height:1.8;color:#0f2744;',
    blockquote: 'margin:0 0 16px;padding:12px 14px;border-left:3px solid #1d4ed8;background:#e8eef8;color:#1e3a8a;',
    ul: 'margin:0 0 16px;padding-left:1.3em;color:#0f2744;',
    ol: 'margin:0 0 16px;padding-left:1.4em;color:#0f2744;',
    li: 'margin:0 0 6px;line-height:1.75;',
    pre: `margin:0 0 16px;padding:14px 16px;overflow-x:auto;border-radius:8px;background:#0b1f44;color:#e0e7ff;font-family:${MONO};font-size:13px;line-height:1.6;`,
    code: `padding:0.1em 0.35em;border-radius:4px;background:#dbe4f3;color:#0b1f44;font-family:${MONO};font-size:0.92em;`,
    strong: 'font-weight:700;color:#0b1f44;',
    em: 'font-style:italic;color:#1e3a8a;',
    a: 'color:#1d4ed8;text-decoration:underline;',
    table: 'width:100%;margin:0 0 16px;border-collapse:collapse;font-size:14px;background:#ffffff;',
    th: 'padding:8px 10px;border:1px solid #c7d5ee;background:#dbe4f3;text-align:left;color:#0b1f44;',
    td: 'padding:8px 10px;border:1px solid #c7d5ee;vertical-align:top;',
    figure: 'margin:0 0 18px;padding:8px;background:#ffffff;border-radius:12px;',
    img: 'display:block;width:100%;height:auto;border-radius:8px;',
    figcaption: 'margin-top:6px;font-size:13px;line-height:1.5;color:#1d4ed8;text-align:center;',
  },
  magazine: {
    section: `margin:0 auto;max-width:677px;padding:16px 8px 36px;background:#faf7f2;color:#2c2420;font-family:${SERIF};font-size:17px;line-height:1.85;word-break:break-word;`,
    h1: 'margin:0 0 10px;font-size:32px;line-height:1.3;font-weight:700;letter-spacing:0.04em;color:#2c2420;',
    h2: 'margin:32px 0 12px;font-size:24px;line-height:1.35;font-weight:700;letter-spacing:0.03em;color:#9a3412;',
    h3: 'margin:22px 0 8px;font-size:18px;line-height:1.45;font-weight:650;font-style:italic;color:#7c2d12;',
    byline: 'margin:0 0 24px;font-size:13px;letter-spacing:0.14em;text-transform:uppercase;color:#9a3412;',
    p: 'margin:0 0 16px;font-size:17px;line-height:1.9;color:#2c2420;',
    blockquote: 'margin:0 0 18px;padding:4px 0 4px 16px;border-left:2px solid #9a3412;color:#7c2d12;font-style:italic;',
    ul: 'margin:0 0 16px;padding-left:1.2em;',
    ol: 'margin:0 0 16px;padding-left:1.4em;',
    li: 'margin:0 0 8px;line-height:1.8;',
    pre: `margin:0 0 16px;padding:14px 16px;overflow-x:auto;background:#2c2420;color:#faf7f2;font-family:${MONO};font-size:13px;line-height:1.6;`,
    code: `padding:0.1em 0.35em;background:#f0e6d8;color:#7c2d12;font-family:${MONO};font-size:0.9em;`,
    strong: 'font-weight:700;color:#9a3412;',
    em: 'font-style:italic;',
    a: 'color:#9a3412;text-decoration:underline;',
    table: 'width:100%;margin:0 0 18px;border-collapse:collapse;font-size:15px;',
    th: 'padding:8px 10px;border-bottom:2px solid #9a3412;text-align:left;color:#9a3412;font-weight:700;',
    td: 'padding:8px 10px;border-bottom:1px solid #e7d7c6;vertical-align:top;',
    figure: 'margin:0 0 20px;',
    img: 'display:block;width:100%;height:auto;',
    figcaption: 'margin-top:8px;font-size:13px;letter-spacing:0.04em;color:#9a3412;text-align:center;font-style:italic;',
  },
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
      const items = block.items.map((item) => `<li style="${theme.li}">${renderInline(item, theme)}</li>`).join('');
      return `<${tag} style="${theme[tag]}">${items}</${tag}>`;
    }
    if (block.kind === 'code') {
      const fence = `font-family:${MONO};font-size:13px;line-height:1.6;color:inherit;background:transparent;`;
      return `<pre style="${theme.pre}"><code style="${fence}">${escapeHtml(block.text)}</code></pre>`;
    }
    if (block.kind === 'table') {
      const head = block.header.map((cell) => `<th style="${theme.th}">${renderInline(cell, theme)}</th>`).join('');
      const body = block.rows.map((row) => {
        const cells = row.map((cell) => `<td style="${theme.td}">${renderInline(cell, theme)}</td>`).join('');
        return `<tr style="${theme.td}">${cells}</tr>`;
      }).join('');
      return `<table style="${theme.table}"><thead style="border:0;"><tr style="${theme.th}">${head}</tr></thead><tbody style="border:0;">${body}</tbody></table>`;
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
  const themeName = input.theme ?? 'minimal-tech';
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
  for (const tag of missingInlineStyles(html)) issues.push(`WECHAT_MISSING_INLINE_STYLE:${tag}`);
  return { ok: issues.length === 0, issues: [...new Set(issues)] };
}
