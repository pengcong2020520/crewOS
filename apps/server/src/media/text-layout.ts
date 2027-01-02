/** Fixed layout rules for the Noto Sans CJK SC face in media-ffmpeg. */

import { NOTO_CJK_COVERAGE } from './noto-cjk-coverage.js';

export type EdlTextStyle = 'subtitle-white' | 'subtitle-yellow' | 'hook-white' | 'hook-yellow';
export interface EdlTextBox {
  text: string;
  style: EdlTextStyle;
  box: { x: number; y: number; w: number; h: number };
  fontSize: number;
}

const CLOSE_PUNCTUATION = /^[，。！？；：、）》」』】,.!?;:)}\]]$/u;
const COVERAGE = NOTO_CJK_COVERAGE.split(' ').map((token): readonly [number, number] => {
  const [from, to] = token.split('-');
  return [Number.parseInt(from!, 16), Number.parseInt(to ?? from!, 16)];
});

function fail(code: string): never { throw new Error(code); }

export function notoHasGlyph(character: string): boolean {
  const codePoint = character.codePointAt(0);
  if (codePoint === undefined) return false;
  let low = 0;
  let high = COVERAGE.length - 1;
  while (low <= high) {
    const middle = (low + high) >>> 1;
    const range = COVERAGE[middle]!;
    if (codePoint < range[0]) high = middle - 1;
    else if (codePoint > range[1]) low = middle + 1;
    else return true;
  }
  return false;
}

function textWidth(text: string, size: number): number {
  // Every covered glyph in this face advances by at most one em. This conservative
  // upper bound also covers Latin and punctuation without host font metrics.
  return [...text].length * size;
}

/** Returns a normalized box with explicit, at-most-two-line text. */
export function layoutEdlText(raw: unknown, kind: 'subtitle' | 'hook'): EdlTextBox {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail('EDL_V2_TEXT_INVALID');
  const value = raw as Record<string, unknown>;
  if (typeof value.text !== 'string') fail('EDL_V2_TEXT_INVALID');
  const original = value.text.replace(/\r\n?/g, '\n').trim();
  if (!original || [...original].length > (kind === 'subtitle' ? 120 : 80)
    || /[\u0000-\u0009\u000b-\u001f\u007f]/u.test(original)) fail('EDL_V2_TEXT_INVALID');
  for (const character of original) {
    if (character !== '\n' && !notoHasGlyph(character)) fail('EDL_V2_TEXT_MISSING_GLYPH');
  }
  const styles: EdlTextStyle[] = kind === 'subtitle'
    ? ['subtitle-white', 'subtitle-yellow'] : ['hook-white', 'hook-yellow'];
  if (!styles.includes(value.style as EdlTextStyle)) fail('EDL_V2_TEXT_STYLE_INVALID');
  const fontSize = value.fontSize;
  if (typeof fontSize !== 'number' || !Number.isInteger(fontSize)
    || fontSize < (kind === 'subtitle' ? 36 : 48)
    || fontSize > (kind === 'subtitle' ? 72 : 112)) fail('EDL_V2_TEXT_SIZE_INVALID');
  const box = value.box;
  if (typeof box !== 'object' || box === null || Array.isArray(box)) fail('EDL_V2_TEXT_BOX_INVALID');
  const rect = box as Record<string, unknown>;
  if (Object.keys(rect).some((key) => !['x', 'y', 'w', 'h'].includes(key))) fail('EDL_V2_TEXT_BOX_INVALID');
  const { x, y, w, h } = rect;
  if ([x, y, w, h].some((part) => typeof part !== 'number' || !Number.isInteger(part))) fail('EDL_V2_TEXT_BOX_INVALID');
  const safe = { x: x as number, y: y as number, w: w as number, h: h as number };
  if (safe.x < 87 || safe.y < 231 || safe.w < fontSize + 8 || safe.h < fontSize
    || safe.x + safe.w > 993 || safe.y + safe.h > 1440
    || (kind === 'subtitle' && safe.y < 1080)) fail('EDL_V2_TEXT_BOX_UNSAFE');
  const lines: string[] = [];
  for (const explicitLine of original.split('\n')) {
    if (!explicitLine.trim()) fail('EDL_V2_TEXT_LINES_INVALID');
    let line = '';
    for (const character of explicitLine) {
      if (textWidth(line + character, fontSize) > safe.w - 8) {
        if (!line) fail('EDL_V2_TEXT_LINES_INVALID');
        lines.push(line.trimEnd());
        line = character;
      } else line += character;
    }
    if (line) lines.push(line.trim());
  }
  if (lines.length < 1 || lines.length > 2 || lines.some((line) => !line)) fail('EDL_V2_TEXT_LINES_INVALID');
  if (lines.length === 2 && CLOSE_PUNCTUATION.test([...lines[1]!][0] ?? '')) {
    const prior = [...lines[0]!];
    const last = prior.pop();
    if (!last || prior.length === 0) fail('EDL_V2_TEXT_LINES_INVALID');
    const next = last + lines[1]!;
    if (textWidth(next, fontSize) > safe.w - 8) fail('EDL_V2_TEXT_LINES_INVALID');
    lines[0] = prior.join('');
    lines[1] = next;
  }
  const lineHeight = Math.ceil(fontSize * 1.25);
  if (safe.h < lineHeight * lines.length + 8) fail('EDL_V2_TEXT_BOX_UNSAFE');
  return { text: lines.join('\n'), style: value.style as EdlTextStyle, box: safe, fontSize };
}
