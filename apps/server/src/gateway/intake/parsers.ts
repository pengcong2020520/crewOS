import path from 'node:path';
import { unzipSync } from 'fflate';
import { DOMParser, type Element as XmlElement } from '@xmldom/xmldom';
import * as mammoth from 'mammoth';
import { HTMLElement, parse as parseHtml } from 'node-html-parser';
import type { AttachmentKind, ParsedAttachment, ParsedBlock } from './types.js';
import { IntakeError } from './types.js';
import { scanOfficeXml } from './validate.js';

const MAX_TEXT = 500_000;
const MAX_BLOCKS = 10_000;
const collapse = (value: string): string => value.replace(/\s+/g, ' ').trim();
const markdownCell = (value: string): string => collapse(value).replaceAll('|', '\\|');

function finish(kind: AttachmentKind, mimeType: string, blocks: ParsedBlock[], warnings: string[], metadata?: Record<string, string | number>): ParsedAttachment {
  if (blocks.length > MAX_BLOCKS) throw new IntakeError('INTAKE_CONTENT_LIMIT');
  const markdown = blocks.map((block) => block.text).join('\n\n');
  if (markdown.length > MAX_TEXT) throw new IntakeError('INTAKE_CONTENT_LIMIT');
  return { kind, mimeType, blocks, markdown, warnings, ...(metadata ? { metadata } : {}) };
}

async function parsePdf(bytes: Buffer): Promise<ParsedAttachment> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  let task: ReturnType<typeof pdfjs.getDocument> | undefined;
  try {
    task = pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, disableFontFace: true });
    const document = await task.promise;
    if (document.numPages > 200) throw new IntakeError('INTAKE_PAGE_LIMIT');
    const blocks: ParsedBlock[] = [];
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent();
      let line = '';
      const lines: string[] = [];
      for (const item of content.items) {
        if (!('str' in item)) continue;
        line += item.str;
        if (item.hasEOL) { lines.push(collapse(line)); line = ''; }
      }
      if (line) lines.push(collapse(line));
      blocks.push({ kind: 'page', locator: { page: pageNumber }, text: `### 第 ${pageNumber} 页\n${lines.filter(Boolean).join('\n')}` });
      page.cleanup();
    }
    await document.cleanup();
    return finish('pdf', 'application/pdf', blocks, [], { pages: blocks.length });
  } catch (error) {
    if (error instanceof IntakeError) throw error;
    const name = error instanceof Error ? error.name : '';
    throw new IntakeError(/password/i.test(name) ? 'INTAKE_ENCRYPTED' : 'INTAKE_CORRUPT_PDF');
  } finally { task?.destroy(); }
}

function htmlChildren(element: HTMLElement): HTMLElement[] {
  return element.childNodes.filter((node): node is HTMLElement => node instanceof HTMLElement);
}

function parseWordHtml(html: string): ParsedAttachment {
  const root = parseHtml(html);
  const blocks: ParsedBlock[] = [];
  const warnings: string[] = [];
  const headings: Array<{ level: number; title: string }> = [];
  const headingPath = (): string[] => headings.map((heading) => heading.title);
  let tableNumber = 0;
  const walk = (element: HTMLElement): void => {
    for (const child of htmlChildren(element)) {
      const tag = child.tagName.toLowerCase();
      if (/^h[1-6]$/.test(tag)) {
        const level = Number(tag[1]);
        const title = collapse(child.textContent);
        if (title) {
          while (headings.at(-1) && headings.at(-1)!.level >= level) headings.pop();
          headings.push({ level, title });
          blocks.push({ kind: 'heading', locator: { headingPath: headingPath() }, text: `${'#'.repeat(level)} ${title}` });
        }
      } else if (tag === 'table') {
        tableNumber++;
        const rows = child.querySelectorAll('tr').map((row) => row.querySelectorAll('th,td').map((cell) => markdownCell(cell.textContent)));
        const width = Math.max(0, ...rows.map((row) => row.length));
        if (width > 100 || rows.length > 5000) throw new IntakeError('INTAKE_CONTENT_LIMIT');
        const rendered = rows.map((row) => `| ${Array.from({ length: width }, (_, index) => row[index] ?? '').join(' | ')} |`);
        if (rows.length) rendered.splice(1, 0, `| ${Array.from({ length: width }, () => '---').join(' | ')} |`);
        blocks.push({ kind: 'table', locator: { headingPath: headingPath(), table: tableNumber }, text: `表 ${tableNumber}\n${rendered.join('\n')}` });
      } else if (tag === 'p' || tag === 'li') {
        const value = collapse(child.textContent);
        if (value) blocks.push({ kind: 'paragraph', locator: { headingPath: headingPath() }, text: tag === 'li' ? `- ${value}` : value });
      } else if (tag === 'img') {
        warnings.push('EMBEDDED_IMAGE_NOT_DESCRIBED');
      } else walk(child);
      if (blocks.length > MAX_BLOCKS) throw new IntakeError('INTAKE_CONTENT_LIMIT');
    }
  };
  walk(root);
  return finish('docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', blocks, warnings,
    { headings: blocks.filter((block) => block.kind === 'heading').length, tables: tableNumber });
}

async function parseDocx(bytes: Buffer): Promise<ParsedAttachment> {
  try {
    const converted = await mammoth.convertToHtml({ buffer: bytes }, { convertImage: mammoth.images.imgElement(async () => ({ src: '' })) });
    const result = parseWordHtml(converted.value);
    result.warnings.push(...converted.messages.map((message) => `MAMMOTH_${message.type.toUpperCase()}`));
    return result;
  } catch (error) {
    if (error instanceof IntakeError) throw error;
    throw new IntakeError('INTAKE_CORRUPT_DOCX');
  }
}

function xmlPart(parts: Record<string, Uint8Array>, name: string): XmlElement {
  const bytes = parts[name];
  if (!bytes) throw new IntakeError('INTAKE_CORRUPT_XLSX');
  const xml = Buffer.from(bytes).toString('utf8');
  if (/<!\s*(?:DOCTYPE|ENTITY)/i.test(xml)) throw new IntakeError('INTAKE_ACTIVE_CONTENT');
  const document = new DOMParser({ onError: () => { throw new IntakeError('INTAKE_CORRUPT_XML'); } }).parseFromString(xml, 'application/xml');
  if (!document.documentElement) throw new IntakeError('INTAKE_CORRUPT_XML');
  return document.documentElement;
}

function descendants(element: XmlElement, name: string): XmlElement[] {
  return Array.from(element.getElementsByTagName('*')).filter((candidate) => candidate.localName === name);
}

function first(element: XmlElement, name: string): XmlElement | undefined {
  return descendants(element, name)[0];
}

function sheetColumn(address: string): string {
  return address.match(/^[A-Z]+/)?.[0] ?? '';
}

function parseXlsx(bytes: Buffer): ParsedAttachment {
  let parts: Record<string, Uint8Array>;
  try { parts = unzipSync(new Uint8Array(bytes)); }
  catch { throw new IntakeError('INTAKE_CORRUPT_XLSX'); }
  const workbook = xmlPart(parts, 'xl/workbook.xml');
  const relationships = xmlPart(parts, 'xl/_rels/workbook.xml.rels');
  const relationMap = new Map(descendants(relationships, 'Relationship').map((relation) => [
    relation.getAttribute('Id') ?? '',
    { target: relation.getAttribute('Target') ?? '', mode: relation.getAttribute('TargetMode') ?? '' },
  ]));
  const shared = parts['xl/sharedStrings.xml']
    ? descendants(xmlPart(parts, 'xl/sharedStrings.xml'), 'si').map((item) => descendants(item, 't').map((text) => text.textContent ?? '').join(''))
    : [];
  const sheets = descendants(workbook, 'sheet');
  if (!sheets.length || sheets.length > 50) throw new IntakeError('INTAKE_SHEET_LIMIT');
  const blocks: ParsedBlock[] = [];
  const warnings: string[] = [];
  for (const sheet of sheets) {
    const name = sheet.getAttribute('name') ?? '';
    const id = sheet.getAttribute('r:id') ?? sheet.getAttribute('id') ?? '';
    const relation = relationMap.get(id);
    if (!name || !relation || relation.mode.toLowerCase() === 'external' || !relation.target) throw new IntakeError('INTAKE_ACTIVE_CONTENT');
    const target = relation.target.startsWith('/') ? relation.target.slice(1) : path.posix.join('xl', relation.target);
    if (!target.startsWith('xl/worksheets/') || target.split('/').includes('..')) throw new IntakeError('INTAKE_ACTIVE_CONTENT');
    const worksheet = xmlPart(parts, target);
    const rows = descendants(worksheet, 'row');
    if (rows.length > 5000) throw new IntakeError('INTAKE_CONTENT_LIMIT');
    blocks.push({ kind: 'heading', locator: { sheet: name }, text: `## 工作表：${name}` });
    let headers: Record<string, string> = {};
    let usedCells = 0;
    for (const row of rows) {
      const rowNumber = Number(row.getAttribute('r'));
      if (!Number.isInteger(rowNumber) || rowNumber < 1) throw new IntakeError('INTAKE_CORRUPT_XLSX');
      const cells: Array<[string, string]> = [];
      for (const cell of descendants(row, 'c')) {
        const column = sheetColumn(cell.getAttribute('r') ?? '');
        if (!column) throw new IntakeError('INTAKE_CORRUPT_XLSX');
        const type = cell.getAttribute('t');
        const raw = first(cell, 'v')?.textContent ?? '';
        let value = type === 's' ? shared[Number(raw)] : type === 'inlineStr'
          ? descendants(first(cell, 'is') ?? cell, 't').map((text) => text.textContent ?? '').join('') : raw;
        if (value === undefined) throw new IntakeError('INTAKE_CORRUPT_XLSX');
        if (first(cell, 'f') && !raw) { value = '[公式无缓存结果]'; warnings.push('FORMULA_RESULT_MISSING'); }
        cells.push([column, markdownCell(value)]);
        usedCells++;
        if (usedCells > 100_000 || cells.length > 100) throw new IntakeError('INTAKE_CONTENT_LIMIT');
      }
      if (!cells.length) continue;
      if (!Object.keys(headers).length) {
        headers = Object.fromEntries(cells);
        blocks.push({ kind: 'table', locator: { sheet: name, row: rowNumber, columns: cells.map(([column]) => column) },
          text: `表头（第 ${rowNumber} 行）：${cells.map(([column, value]) => `${column}=${value}`).join('；')}` });
      } else {
        blocks.push({ kind: 'row', locator: { sheet: name, row: rowNumber, columns: cells.map(([column]) => column) },
          text: `第 ${rowNumber} 行：${cells.map(([column, value]) => `${column}(${headers[column] ?? '未命名'})=${value}`).join('；')}` });
      }
    }
  }
  return finish('xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', blocks, [...new Set(warnings)], { sheets: sheets.length });
}

export async function parseDocument(kind: AttachmentKind, bytes: Buffer): Promise<ParsedAttachment> {
  if (kind === 'pdf') return parsePdf(bytes);
  if (kind === 'docx' || kind === 'xlsx') scanOfficeXml(bytes);
  if (kind === 'docx') return parseDocx(bytes);
  if (kind === 'xlsx') return parseXlsx(bytes);
  throw new IntakeError('INTAKE_VISION_REQUIRED');
}
