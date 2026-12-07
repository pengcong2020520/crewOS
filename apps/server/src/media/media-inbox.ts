import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

/** Default cap for one inbox object. 2 GiB stays addressable without buffering the file. */
export const MEDIA_INBOX_MAX_BYTES = 2 * 1024 * 1024 * 1024;

/** Extensions the controlled inbox accepts. Gateway intake stays on small documents and images. */
export const MEDIA_INBOX_EXTENSIONS: ReadonlySet<string> = new Set([
  '.mp4', '.mov', '.mkv', '.webm', '.m4v',
  '.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg',
  '.png', '.jpg', '.jpeg', '.webp',
  '.srt', '.vtt', '.ass',
]);

const MEDIA_INBOX_MIME: Readonly<Record<string, string>> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.m4v': 'video/x-m4v',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.srt': 'application/x-subrip',
  '.vtt': 'text/vtt',
  '.ass': 'text/x-ssa',
};

export interface ResolvedInboxMedia {
  absolutePath: string;
  relativePath: string;
  sha256: string;
  sizeBytes: number;
  extension: string;
  mimeType: string;
}

export interface ResolveInboxOptions {
  maxBytes?: number;
  allowedExts?: ReadonlySet<string>;
}

function fail(code: string): never {
  throw new Error(code);
}

/** Lowercase extension including the dot, or undefined when the inbox does not allow it. */
export function mimeTypeForInboxExtension(extension: string): string | undefined {
  const key = extension.toLowerCase();
  return MEDIA_INBOX_MIME[key];
}

function errnoCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code : undefined;
}

function assertRelativeRef(relativeRef: string): string {
  if (typeof relativeRef !== 'string' || relativeRef.length === 0 || relativeRef.length > 512) fail('MEDIA_INBOX_INVALID_REF');
  if (relativeRef.includes('\0')) fail('MEDIA_INBOX_NUL');
  if (/[\u0000-\u001f\u007f]/.test(relativeRef)) fail('MEDIA_INBOX_INVALID_REF');
  if (relativeRef.startsWith('/') || relativeRef.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(relativeRef)) {
    fail('MEDIA_INBOX_ABSOLUTE');
  }
  let text = relativeRef.replaceAll('\\', '/');
  while (text.startsWith('./')) text = text.slice(2);
  const parts = text.split('/');
  if (parts.length === 0 || parts.some((part) => part === '' || part === '.' || part === '..')) fail('MEDIA_INBOX_TRAVERSAL');
  return parts.join('/');
}

function contained(rootReal: string, candidate: string): boolean {
  const relative = path.relative(rootReal, candidate);
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

async function streamSha256(filePath: string, maxBytes: number): Promise<{ sha256: string; sizeBytes: number }> {
  const hash = createHash('sha256');
  let size = 0;
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      stream.destroy();
      if (error) reject(error);
      else resolve();
    };
    stream.on('data', (chunk: Buffer | string) => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      if (size + bytes.length > maxBytes) {
        finish(new Error('MEDIA_INBOX_SIZE'));
        return;
      }
      size += bytes.length;
      hash.update(bytes);
    });
    stream.on('end', () => finish());
    stream.on('error', (error: Error) => finish(error));
  });
  return { sha256: hash.digest('hex'), sizeBytes: size };
}

/**
 * Resolve one audio, video, image, or subtitle object inside `inboxRoot`.
 * `lstat` rejects every symlink before `realpath` checks containment.
 * The SHA-256 is hashed from a read stream so a 2 GiB file is never loaded whole.
 */
export async function resolveInboxMediaFile(
  inboxRoot: string,
  relativeRef: string,
  opts: ResolveInboxOptions = {},
): Promise<ResolvedInboxMedia> {
  const relativePath = assertRelativeRef(relativeRef);
  const extension = path.posix.extname(relativePath).toLowerCase();
  const allowed = opts.allowedExts ?? MEDIA_INBOX_EXTENSIONS;
  if (!extension || !allowed.has(extension)) fail('MEDIA_INBOX_EXTENSION');
  const mimeType = mimeTypeForInboxExtension(extension);
  if (!mimeType) fail('MEDIA_INBOX_EXTENSION');
  const maxBytes = opts.maxBytes ?? MEDIA_INBOX_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) fail('MEDIA_INBOX_SIZE');

  let rootStat;
  try {
    rootStat = await lstat(inboxRoot);
  } catch {
    fail('MEDIA_INBOX_ROOT');
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) fail('MEDIA_INBOX_ROOT');
  const rootReal = await realpath(inboxRoot);

  const parts = relativePath.split('/');
  let cursor = rootReal;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (!part) fail('MEDIA_INBOX_TRAVERSAL');
    cursor = path.join(cursor, part);
    let stat;
    try {
      stat = await lstat(cursor);
    } catch (error) {
      const code = errnoCode(error);
      if (code === 'ENOENT') fail('MEDIA_INBOX_NOT_FOUND');
      if (code === 'EACCES' || code === 'EPERM') fail('MEDIA_INBOX_UNREADABLE');
      throw error;
    }
    if (stat.isSymbolicLink()) fail('MEDIA_INBOX_SYMLINK');
    const last = index === parts.length - 1;
    if (last) {
      if (!stat.isFile()) fail('MEDIA_INBOX_NOT_FILE');
      if (stat.size > maxBytes) fail('MEDIA_INBOX_SIZE');
    } else if (!stat.isDirectory()) {
      fail('MEDIA_INBOX_NOT_FOUND');
    }
  }

  let fileReal: string;
  try {
    fileReal = await realpath(cursor);
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT') fail('MEDIA_INBOX_NOT_FOUND');
    if (code === 'EACCES' || code === 'EPERM') fail('MEDIA_INBOX_UNREADABLE');
    throw error;
  }
  if (!contained(rootReal, fileReal)) fail('MEDIA_INBOX_ESCAPE');
  const finalStat = await lstat(fileReal);
  if (finalStat.isSymbolicLink()) fail('MEDIA_INBOX_SYMLINK');
  if (!finalStat.isFile()) fail('MEDIA_INBOX_NOT_FILE');
  if (finalStat.size > maxBytes) fail('MEDIA_INBOX_SIZE');

  const hashed = await streamSha256(fileReal, maxBytes);
  return {
    absolutePath: fileReal,
    relativePath,
    sha256: hashed.sha256,
    sizeBytes: hashed.sizeBytes,
    extension,
    mimeType,
  };
}
