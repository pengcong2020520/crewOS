import path from 'node:path';
import { unzipSync } from 'fflate';
import type { AttachmentKind } from './types.js';
import { IntakeError } from './types.js';

export interface ValidatedAttachment {
  kind: AttachmentKind;
  mimeType: string;
  bytes: Buffer;
}

const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_INFLATED_BYTES = 64 * 1024 * 1024;
const MIME: Record<AttachmentKind, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  png: 'image/png',
  jpeg: 'image/jpeg',
};
const EXT: Record<string, AttachmentKind> = {
  '.pdf': 'pdf', '.docx': 'docx', '.xlsx': 'xlsx', '.png': 'png', '.jpg': 'jpeg', '.jpeg': 'jpeg',
};

function zipEntries(bytes: Buffer): Set<string> {
  let end = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 65557); at--) {
    if (bytes.readUInt32LE(at) === 0x06054b50) { end = at; break; }
  }
  if (end < 0) throw new IntakeError('INTAKE_CORRUPT_ZIP');
  const count = bytes.readUInt16LE(end + 10);
  const size = bytes.readUInt32LE(end + 12);
  let offset = bytes.readUInt32LE(end + 16);
  if (bytes.readUInt16LE(end + 4) !== 0 || bytes.readUInt16LE(end + 6) !== 0) throw new IntakeError('INTAKE_UNSUPPORTED_ZIP');
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff || count > 1000) throw new IntakeError('INTAKE_ZIP_LIMIT');
  if (offset + size > end) throw new IntakeError('INTAKE_CORRUPT_ZIP');
  const names = new Set<string>();
  let inflated = 0;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > bytes.length || bytes.readUInt32LE(offset) !== 0x02014b50) throw new IntakeError('INTAKE_CORRUPT_ZIP');
    const flags = bytes.readUInt16LE(offset + 8);
    const method = bytes.readUInt16LE(offset + 10);
    const compressed = bytes.readUInt32LE(offset + 20);
    const uncompressed = bytes.readUInt32LE(offset + 24);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const next = offset + 46 + nameLength + extraLength + commentLength;
    if (next > bytes.length) throw new IntakeError('INTAKE_CORRUPT_ZIP');
    if ((flags & 1) || ![0, 8].includes(method)) throw new IntakeError('INTAKE_UNSUPPORTED_ZIP');
    if (uncompressed === 0xffffffff || compressed === 0xffffffff || uncompressed > MAX_DOCUMENT_BYTES ||
      (compressed === 0 && uncompressed > 0) || (compressed > 0 && uncompressed / compressed > 100)) {
      throw new IntakeError('INTAKE_ZIP_LIMIT');
    }
    inflated += uncompressed;
    if (inflated > MAX_INFLATED_BYTES) throw new IntakeError('INTAKE_ZIP_LIMIT');
    const name = bytes.subarray(offset + 46, offset + 46 + nameLength).toString('utf8').replaceAll('\\', '/');
    if (!name || name.startsWith('/') || name.split('/').includes('..') || /^[a-z]:/i.test(name)) throw new IntakeError('INTAKE_ZIP_PATH');
    if (/vbaProject\.bin|(^|\/)externalLinks\/|(^|\/)embeddings\//i.test(name)) throw new IntakeError('INTAKE_ACTIVE_CONTENT');
    names.add(name);
    offset = next;
  }
  if (offset !== bytes.readUInt32LE(end + 16) + size) throw new IntakeError('INTAKE_CORRUPT_ZIP');
  return names;
}

// Called only inside the parser child after the central-directory limits above.
export function scanOfficeXml(bytes: Buffer): void {
  try {
    const parts = unzipSync(new Uint8Array(bytes));
    for (const [name, part] of Object.entries(parts)) {
      if (!/\.(?:xml|rels)$/i.test(name)) continue;
      const content = Buffer.from(part).toString('utf8');
      if (/<!\s*(?:DOCTYPE|ENTITY)/i.test(content) ||
        (/\.rels$/i.test(name) && /TargetMode\s*=\s*["']External["']/i.test(content))) {
        throw new IntakeError('INTAKE_ACTIVE_CONTENT');
      }
    }
  } catch (error) {
    if (error instanceof IntakeError) throw error;
    throw new IntakeError('INTAKE_CORRUPT_ZIP');
  }
}

function jpegDimensions(bytes: Buffer): [number, number] {
  if (bytes.length < 6 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) throw new IntakeError('INTAKE_CORRUPT_IMAGE');
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) throw new IntakeError('INTAKE_CORRUPT_IMAGE');
    const marker = bytes[at + 1]!;
    at += 2;
    if (marker === 0xd9 || marker === 0xda) break;
    if (at + 2 > bytes.length) break;
    const length = bytes.readUInt16BE(at);
    if (length < 2 || at + length > bytes.length) throw new IntakeError('INTAKE_CORRUPT_IMAGE');
    if ([0xc0, 0xc1, 0xc2, 0xc3].includes(marker) && length >= 7) {
      return [bytes.readUInt16BE(at + 5), bytes.readUInt16BE(at + 3)];
    }
    at += length;
  }
  throw new IntakeError('INTAKE_CORRUPT_IMAGE');
}

export function validateAttachment(input: { fileName: string; declaredMimeType?: string; bytes: Buffer;
  allowNamelessImage?: boolean; allowNamelessFile?: boolean }): ValidatedAttachment {
  const { bytes } = input;
  const extension = path.extname(input.fileName).toLowerCase();
  const expected = EXT[extension];
  const namelessImage = !extension && input.allowNamelessImage;
  const namelessFile = !extension && input.allowNamelessFile;
  if (!expected && !namelessImage && !namelessFile) {
    throw new IntakeError(['.doc', '.xls', '.docm', '.xlsm'].includes(extension) ? 'INTAKE_LEGACY_OR_MACRO' : 'INTAKE_UNSUPPORTED_TYPE');
  }
  if (!bytes.length || bytes.length > (expected === 'png' || expected === 'jpeg' || input.allowNamelessImage ? MAX_IMAGE_BYTES : MAX_DOCUMENT_BYTES)) {
    throw new IntakeError('INTAKE_SIZE_LIMIT');
  }
  const allowedMimeTypes = expected ? [MIME[expected]] : namelessFile
    ? [MIME.pdf, MIME.docx, MIME.xlsx] : [MIME.png, MIME.jpeg];
  if (input.declaredMimeType && !['application/octet-stream', ...allowedMimeTypes].includes(input.declaredMimeType.toLowerCase())) {
    throw new IntakeError('INTAKE_MIME_MISMATCH');
  }
  let kind: AttachmentKind;
  if (bytes.subarray(0, 5).toString('ascii') === '%PDF-') kind = 'pdf';
  else if (bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    const entries = zipEntries(bytes);
    if (!entries.has('[Content_Types].xml')) throw new IntakeError('INTAKE_CORRUPT_ZIP');
    if (entries.has('word/document.xml')) kind = 'docx';
    else if (entries.has('xl/workbook.xml')) kind = 'xlsx';
    else throw new IntakeError('INTAKE_UNSUPPORTED_TYPE');
  } else if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    if (bytes.length < 33 || bytes.subarray(12, 16).toString('ascii') !== 'IHDR') throw new IntakeError('INTAKE_CORRUPT_IMAGE');
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    if (!width || !height || width * height > 50_000_000) throw new IntakeError('INTAKE_IMAGE_LIMIT');
    kind = 'png';
  } else if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    const [width, height] = jpegDimensions(bytes);
    if (!width || !height || width * height > 50_000_000) throw new IntakeError('INTAKE_IMAGE_LIMIT');
    kind = 'jpeg';
  } else throw new IntakeError('INTAKE_UNSUPPORTED_TYPE');
  if (kind !== expected && !(namelessImage && (kind === 'png' || kind === 'jpeg'))
    && !(namelessFile && (kind === 'pdf' || kind === 'docx' || kind === 'xlsx'))) {
    throw new IntakeError('INTAKE_MIME_MISMATCH');
  }
  if (input.declaredMimeType && input.declaredMimeType.toLowerCase() !== 'application/octet-stream'
    && input.declaredMimeType.toLowerCase() !== MIME[kind]) throw new IntakeError('INTAKE_MIME_MISMATCH');
  return { kind, mimeType: MIME[kind], bytes };
}
