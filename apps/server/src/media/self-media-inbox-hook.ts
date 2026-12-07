import { chmod, lstat, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import type { CrewDb, ProjectRow } from '../store/db.js';
import { resolveInboxMediaFile, type ResolvedInboxMedia } from './media-inbox.js';
import {
  preprocessMediaAsset,
  redactHostPaths,
  type ExtractedKeyframe,
  type MediaProbeSnapshot,
  type VisionFrameSummarizer,
} from './media-preprocessor.js';
import type { AsrTranscriber } from './asr-client.js';

const MAX_INBOX_REFS = 4;
const PATH_CHAR = /[^A-Za-z0-9_./-]/;

export interface SelfMediaInboxRequest {
  db: CrewDb;
  project: ProjectRow;
  repoRoot: string;
  demandText: string;
  probeFn?: (filePath: string) => Promise<MediaProbeSnapshot>;
  asr?: AsrTranscriber;
  vision?: VisionFrameSummarizer;
  extractKeyframesFn?: (filePath: string) => Promise<ExtractedKeyframe[]>;
}

export interface IngestInboxMediaInput extends SelfMediaInboxRequest {
  inboxDir: string;
  probeFn: (filePath: string) => Promise<MediaProbeSnapshot>;
}

export interface IngestedInboxMedia {
  index: number;
  relativePath: string;
  sha256: string;
  kind: 'video' | 'audio' | 'image';
  briefRelPath: string;
}

export interface IngestInboxMediaResult {
  items: IngestedInboxMedia[];
}

export type SelfMediaInboxHook = (input: SelfMediaInboxRequest) => Promise<IngestInboxMediaResult>;

function fail(code: string): never {
  throw new Error(code);
}

function normalizeInboxRef(raw: string): string {
  const cut = raw.search(PATH_CHAR);
  let text = (cut === -1 ? raw : raw.slice(0, cut)).replace(/[.,;:!?]+$/g, '');
  while (text.endsWith('/')) text = text.slice(0, -1);
  return text;
}

/** Every explicit `inbox:<relativePath>` token, in order, without duplicates. */
export function collectInboxMediaRefs(demandText: string): string[] {
  if (typeof demandText !== 'string' || demandText.length === 0 || demandText.length > 20_000) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  for (const match of demandText.matchAll(/(?:^|[^A-Za-z0-9_])inbox:([^\s]+)/g)) {
    const ref = normalizeInboxRef(match[1] ?? '');
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    found.push(ref);
  }
  return found;
}

/** At most four `inbox:` refs. Extra tokens stay visible to ingest, which rejects the demand. */
export function extractInboxMediaRefs(demandText: string): string[] {
  return collectInboxMediaRefs(demandText).slice(0, MAX_INBOX_REFS);
}

async function writeReadOnlyBrief(repoReal: string, projectId: string, index: number, markdown: string): Promise<string> {
  const inputsRoot = path.join(repoReal, 'workspace', projectId, 'inputs');
  await mkdir(inputsRoot, { recursive: true, mode: 0o700 });
  let dest: string;
  try {
    dest = await assertSafePath(inputsRoot, `media-brief-${index}.md`);
  } catch {
    fail('MEDIA_INBOX_PATH');
  }
  const tmp = path.join(inputsRoot, `.media-brief-${index}.${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, markdown.endsWith('\n') ? markdown : `${markdown}\n`, { mode: 0o444, flag: 'wx' });
    await chmod(tmp, 0o444);
    await rename(tmp, dest);
    await chmod(dest, 0o444);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
  return dest;
}

/**
 * Resolve each `inbox:` ref inside the controlled directory, cache a probe brief by SHA-256,
 * and write a read-only Markdown file that contains no host path.
 */
export async function ingestInboxMediaForProject(input: IngestInboxMediaInput): Promise<IngestInboxMediaResult> {
  if (!input.project?.id || !input.repoRoot) fail('MEDIA_INBOX_PROJECT');
  const refs = collectInboxMediaRefs(input.demandText);
  if (refs.length > MAX_INBOX_REFS) fail('MEDIA_INBOX_LIMIT');
  if (refs.length === 0) return { items: [] };
  let repoReal: string;
  try {
    if ((await lstat(input.repoRoot)).isSymbolicLink()) fail('MEDIA_INBOX_ROOT');
    repoReal = await realpath(input.repoRoot);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('MEDIA_')) throw error;
    fail('MEDIA_INBOX_ROOT');
  }
  const resolved: ResolvedInboxMedia[] = [];
  for (const ref of refs) {
    resolved.push(await resolveInboxMediaFile(input.inboxDir, ref));
  }
  const cacheDir = path.join(repoReal, 'data', 'media-cache');
  const items: IngestedInboxMedia[] = [];
  for (const [offset, media] of resolved.entries()) {
    const brief = await preprocessMediaAsset({
      filePath: media.absolutePath,
      sha256: media.sha256,
      cacheDir,
      probeFn: input.probeFn,
      ...(input.asr ? { asr: input.asr } : {}),
      ...(input.vision ? { vision: input.vision } : {}),
      ...(input.extractKeyframesFn ? { extractKeyframesFn: input.extractKeyframesFn } : {}),
    });
    const secrets = [input.inboxDir, input.repoRoot, repoReal, media.absolutePath, path.dirname(media.absolutePath), cacheDir];
    const markdown = redactHostPaths(brief.markdownSummary, secrets);
    if (secrets.some((secret) => secret.length > 1 && markdown.includes(secret))) fail('MEDIA_INBOX_PATH_LEAK');
    const index = offset + 1;
    await writeReadOnlyBrief(repoReal, input.project.id, index, markdown);
    const briefRelPath = ['workspace', input.project.id, 'inputs', `media-brief-${index}.md`].join('/');
    items.push({
      index,
      relativePath: media.relativePath,
      sha256: media.sha256,
      kind: brief.kind,
      briefRelPath,
    });
  }
  input.db.emitEvent(input.project.id, 'self_media_inbox_prepared', {
    schemaVersion: 1,
    items,
  }, `self-media-inbox:${input.project.id}`);
  return { items };
}
