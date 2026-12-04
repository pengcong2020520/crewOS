import { createHash } from 'node:crypto';
import type { CrewPack } from '../../../../packages/protocol/src/crew.js';
import { hashPack } from '../../../../packages/protocol/src/hash.js';
import { loadRoleProfile, type RoleProfile } from '../agents/role-profile.js';
import YAML from 'yaml';

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const byteLength = (value: string) => Buffer.byteLength(value, 'utf8');
const MAX_PAGES = 64;
const MAX_TOTAL_BYTES = 512_000;
const MAX_CHUNKS = 256;
const CHUNK_BYTES = 4_000;
const MAX_QUERY_BYTES = 256;
const MAX_HITS = 5;
const MAX_EXCERPT_BYTES = 1_200;
const MAX_DIAGNOSTICS = 512;
const humanStart = '<!-- openclaw:human:start -->';
const humanEnd = '<!-- openclaw:human:end -->';
const sourceTuple = (source: RoleWikiSource) => [source.packId, source.version, source.packHash];
const validDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value)
  && !Number.isNaN(Date.parse(`${value}T00:00:00Z`))
  && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

export interface RoleWikiSource {
  packId: string;
  version: string;
  packHash: string;
}
export interface WikiProvenance extends RoleWikiSource {
  roleId: string;
  path: string;
  lineStart: number;
  lineEnd: number;
  pageSha256: string;
  chunkSha256: string;
  refId: string;
}
export interface WikiChunk extends WikiProvenance { title: string; content: string }
export interface WikiHumanBlock {
  path: string;
  startByte: number;
  endByte: number;
  sha256: string;
  /** Includes both exact marker comments. These bytes are never rewritten. */
  bytes: Buffer;
}
export interface WikiDiagnostic {
  code: 'unresolved_link' | 'stale_review' | 'claim_id_conflict' | 'claim_without_evidence' | 'unverified_confidence' | 'metadata_invalid';
  path: string;
  line: number;
  subject: string;
  related?: { path: string; line: number };
}
export interface CompiledRoleWiki extends RoleWikiSource {
  roleId: string;
  indexDigest: string;
  pages: Array<{ path: string; content: string; sha256: string; bytes: number }>;
  chunks: WikiChunk[];
  humanBlocks: WikiHumanBlock[];
  diagnostics: WikiDiagnostic[];
}
export interface WikiSearchResult {
  found: boolean;
  indexDigest: string;
  hits: Array<WikiProvenance & { title: string; excerpt: string; score: number; trust: 'unverified_pack_reference' }>;
}

function bounded(value: string, maxBytes: number): string {
  if (byteLength(value) <= maxBytes) return value;
  let result = '';
  for (const character of value) {
    if (byteLength(result) + byteLength(character) > maxBytes) break;
    result += character;
  }
  return result;
}

function lineAt(content: string, offset: number): number {
  return 1 + (content.slice(0, offset).match(/\n/g)?.length ?? 0);
}

function humanBlocks(path: string, content: string): WikiHumanBlock[] {
  const blocks: WikiHumanBlock[] = [];
  let opening: number | undefined;
  for (const match of content.matchAll(/openclaw:human:/g)) {
    const begin = content.lastIndexOf('<!--', match.index);
    const end = content.indexOf('-->', match.index);
    if (begin < 0 || end < 0 || content.slice(begin, end + 3).includes('\n')) throw new Error(`WIKI_HUMAN_MARKER_INVALID: ${path}`);
    const marker = content.slice(begin, end + 3);
    if (marker === humanStart) {
      if (opening !== undefined) throw new Error(`WIKI_HUMAN_MARKER_NESTED: ${path}`);
      opening = begin;
    } else if (marker === humanEnd) {
      if (opening === undefined) throw new Error(`WIKI_HUMAN_MARKER_ORDER: ${path}`);
      const bytes = Buffer.from(content.slice(opening, end + 3), 'utf8');
      blocks.push({ path, startByte: byteLength(content.slice(0, opening)), endByte: byteLength(content.slice(0, end + 3)),
        sha256: sha(bytes), bytes });
      opening = undefined;
    } else throw new Error(`WIKI_HUMAN_MARKER_INVALID: ${path}`);
  }
  if (opening !== undefined) throw new Error(`WIKI_HUMAN_MARKER_UNCLOSED: ${path}`);
  return blocks;
}

function sections(content: string): Array<{ title: string; start: number; end: number }> {
  const headings = [...content.matchAll(/^#{1,6}\s+(.+)$/gm)].map(item => ({ start: item.index!, title: item[1]!.trim() }));
  if (!headings.length) return [{ title: '', start: 0, end: content.length }];
  const result: Array<{ title: string; start: number; end: number }> = [];
  if (headings[0]!.start > 0) result.push({ title: '', start: 0, end: headings[0]!.start });
  headings.forEach((heading, index) => result.push({ ...heading, end: headings[index + 1]?.start ?? content.length }));
  return result;
}

function chunksForPage(source: RoleWikiSource, roleId: string, page: { path: string; content: string; sha256: string }): WikiChunk[] {
  const chunks: WikiChunk[] = [];
  for (const section of sections(page.content)) {
    let cursor = section.start;
    while (cursor < section.end) {
      let end = cursor;
      let bytes = 0;
      for (const character of page.content.slice(cursor, section.end)) {
        const size = byteLength(character);
        if (bytes + size > CHUNK_BYTES) break;
        end += character.length;
        bytes += size;
      }
      if (end === cursor) throw new Error('WIKI_CHUNK_INVALID');
      // Prefer a line boundary without changing the deterministic byte cap.
      if (end < section.end) {
        const boundary = page.content.lastIndexOf('\n', end - 1);
        if (boundary > cursor + 500) end = boundary + 1;
      }
      const text = page.content.slice(cursor, end);
      const lineStart = lineAt(page.content, cursor);
      const lineEnd = lineAt(page.content, Math.max(cursor, end - 1));
      const chunkSha256 = sha(text);
      const refId = `wiki:${sha(JSON.stringify([sourceTuple(source), roleId, page.path, lineStart, lineEnd, chunkSha256]))}`;
      chunks.push({ ...source, roleId, path: page.path, lineStart, lineEnd, pageSha256: page.sha256,
        chunkSha256, refId, title: section.title, content: text });
      cursor = end;
    }
  }
  return chunks;
}

interface Claim { id: string; text: string; path: string; line: number }
function metadata(path: string, content: string, asOfDate: string, diagnostics: WikiDiagnostic[], claims: Claim[]): void {
  if (!content.startsWith('---\n')) return;
  const end = content.indexOf('\n---\n', 4);
  if (end < 0 || end > 8_000) { diagnostics.push({ code: 'metadata_invalid', path, line: 1, subject: 'frontmatter' }); return; }
  let wiki: Record<string, unknown>;
  try {
    const value = YAML.parse(content.slice(4, end));
    wiki = value && typeof value === 'object' && !Array.isArray(value)
      && value.wiki && typeof value.wiki === 'object' && !Array.isArray(value.wiki) ? value.wiki : {};
  } catch { diagnostics.push({ code: 'metadata_invalid', path, line: 1, subject: 'frontmatter' }); return; }
  const reviewBy = wiki.reviewBy;
  if (reviewBy !== undefined) {
    if (typeof reviewBy !== 'string' || !validDate(reviewBy)) {
      diagnostics.push({ code: 'metadata_invalid', path, line: 1, subject: 'wiki.reviewBy' });
    } else if (reviewBy < asOfDate) diagnostics.push({ code: 'stale_review', path, line: 1, subject: reviewBy });
  }
  if (wiki.claims === undefined) return;
  if (!Array.isArray(wiki.claims) || wiki.claims.length > 64) {
    diagnostics.push({ code: 'metadata_invalid', path, line: 1, subject: 'wiki.claims' }); return;
  }
  for (const raw of wiki.claims) {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(raw.id)
      || typeof raw.text !== 'string' || !raw.text.trim() || byteLength(raw.text) > 2_000) {
      diagnostics.push({ code: 'metadata_invalid', path, line: 1, subject: 'wiki.claims[]' }); continue;
    }
    const line = 1 + content.slice(0, end).split('\n').findIndex(item => item.includes(`id: ${raw.id}`));
    const claimLine = Math.max(1, line);
    claims.push({ id: raw.id, text: raw.text.trim(), path, line: claimLine });
    if (!Array.isArray(raw.evidence) || !raw.evidence.length || !raw.evidence.every((item: unknown) => typeof item === 'string' && item.length <= 256)) {
      diagnostics.push({ code: 'claim_without_evidence', path, line: claimLine, subject: raw.id });
    }
  }
}

/** Pure compilation of one authenticated role profile; no filesystem or network writes. */
export function compileRoleWiki(profile: RoleProfile, source: RoleWikiSource, options: { asOfDate?: string } = {}): CompiledRoleWiki {
  if (!source.packId || !source.version || !/^[a-f0-9]{64}$/.test(source.packHash)
    || !/^[a-z][a-z0-9-]*$/.test(profile.role.id)) throw new Error('WIKI_SOURCE_INVALID');
  const asOfDate = options.asOfDate ?? new Date().toISOString().slice(0, 10);
  if (!validDate(asOfDate)) throw new Error('WIKI_DATE_INVALID');
  if (profile.wiki.length > MAX_PAGES) throw new Error('WIKI_PAGE_LIMIT');
  const seen = new Set<string>();
  let total = 0;
  const pages = profile.wiki.map(page => {
    if (!/^wiki\/(?:[a-zA-Z0-9._-]+\/)*[a-zA-Z0-9._-]+\.md$/.test(page.path)
      || page.path.split('/').includes('..') || seen.has(page.path)) throw new Error('WIKI_PATH_INVALID');
    seen.add(page.path);
    const bytes = byteLength(page.content);
    if (bytes > 60_000 || (total += bytes) > MAX_TOTAL_BYTES) throw new Error('WIKI_BYTE_LIMIT');
    return { path: page.path, content: page.content, sha256: sha(page.content), bytes };
  }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const human: WikiHumanBlock[] = [];
  const chunks: WikiChunk[] = [];
  const diagnostics: WikiDiagnostic[] = [];
  const claims: Claim[] = [];
  for (const page of pages) {
    human.push(...humanBlocks(page.path, page.content));
    chunks.push(...chunksForPage(source, profile.role.id, page));
    if (chunks.length > MAX_CHUNKS) throw new Error('WIKI_CHUNK_LIMIT');
    metadata(page.path, page.content, asOfDate, diagnostics, claims);
    for (const match of page.content.matchAll(/\[\[([^\]\n]{1,120})\]\]/g)) {
      const target = match[1]!.trim();
      const relative = target.startsWith('wiki/') ? target : `wiki/${target}`;
      const candidate = [relative.endsWith('.md') ? relative : `${relative}.md`,
        target.endsWith('.md') ? `wiki/concepts/${target}` : `wiki/concepts/${target}.md`];
      if (!candidate.some(item => seen.has(item)) && !profile.wiki.some(item => candidate.includes(item.path))) {
        diagnostics.push({ code: 'unresolved_link', path: page.path, line: lineAt(page.content, match.index!), subject: target });
      }
    }
    for (const match of page.content.matchAll(/\(confidence:\s*([0-9.]+)\)/gi)) {
      diagnostics.push({ code: 'unverified_confidence', path: page.path, line: lineAt(page.content, match.index!), subject: match[1]! });
    }
    if (diagnostics.length > MAX_DIAGNOSTICS) throw new Error('WIKI_DIAGNOSTIC_LIMIT');
  }
  const firstClaim = new Map<string, Claim>();
  for (const claim of claims) {
    const prior = firstClaim.get(claim.id);
    if (prior && prior.text !== claim.text) diagnostics.push({ code: 'claim_id_conflict', path: claim.path,
      line: claim.line, subject: claim.id, related: { path: prior.path, line: prior.line } });
    else if (!prior) firstClaim.set(claim.id, claim);
  }
  if (diagnostics.length > MAX_DIAGNOSTICS) throw new Error('WIKI_DIAGNOSTIC_LIMIT');
  const indexDigest = sha(JSON.stringify([sourceTuple(source), profile.role.id, pages.map(page => [page.path, page.sha256]),
    chunks.map(chunk => [chunk.path, chunk.lineStart, chunk.lineEnd, chunk.chunkSha256])]));
  return { ...source, roleId: profile.role.id, indexDigest, pages, chunks, humanBlocks: human, diagnostics };
}

/** Verify the entire immutable pack before and after loading the role's files. */
export async function compileRoleWikiFromPack(pack: CrewPack, roleId: string, expectedPackHash: string): Promise<CompiledRoleWiki> {
  const before = await hashPack(pack.dir);
  if (before !== expectedPackHash) throw new Error('WIKI_PACK_PIN_MISMATCH');
  const profile = await loadRoleProfile(pack, roleId);
  const after = await hashPack(pack.dir);
  if (after !== before) throw new Error('WIKI_PACK_CHANGED');
  return compileRoleWiki(profile, { packId: pack.manifest.id, version: pack.manifest.version, packHash: before });
}

function terms(value: string): string[] {
  const normalized = value.toLocaleLowerCase('en-US').normalize('NFKC');
  const latin = normalized.match(/[a-z0-9][a-z0-9_-]*/g) ?? [];
  const hanRuns = normalized.match(/\p{Script=Han}+/gu) ?? [];
  return [...new Set([...latin, ...hanRuns.flatMap(run => run.length < 2 ? [run] :
    Array.from({ length: run.length - 1 }, (_, index) => run.slice(index, index + 2)))])];
}

/** Literal local search. Hits are bounded and cite pack, role, page, lines and byte hashes. */
export function searchRoleWiki(index: CompiledRoleWiki, query: string, limit = MAX_HITS): WikiSearchResult {
  if (typeof query !== 'string' || !query.trim() || byteLength(query) > MAX_QUERY_BYTES || /[\u0000-\u001f\u007f]/.test(query)
    || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_HITS) throw new Error('WIKI_QUERY_INVALID');
  const queryTerms = terms(query);
  if (!queryTerms.length) return { found: false, indexDigest: index.indexDigest, hits: [] };
  const ranked = index.chunks.flatMap((chunk) => {
    const title = chunk.title.toLocaleLowerCase('en-US').normalize('NFKC');
    const body = chunk.content.toLocaleLowerCase('en-US').normalize('NFKC');
    const matched = queryTerms.filter(term => title.includes(term) || body.includes(term));
    if (!matched.length) return [];
    const score = matched.length * 10 + (title.includes(query.trim().toLocaleLowerCase('en-US')) ? 8 : 0)
      + (body.includes(query.trim().toLocaleLowerCase('en-US')) ? 5 : 0);
    return [{ chunk, score }];
  }).sort((a, b) => b.score - a.score || (a.chunk.path < b.chunk.path ? -1 : a.chunk.path > b.chunk.path ? 1 : 0)
    || a.chunk.lineStart - b.chunk.lineStart);
  const hits = ranked.slice(0, limit).map(({ chunk, score }) => {
    const { content: _content, ...provenance } = chunk;
    return { ...provenance, excerpt: bounded(chunk.content, MAX_EXCERPT_BYTES), score, trust: 'unverified_pack_reference' as const };
  });
  return { found: hits.length > 0, indexDigest: index.indexDigest, hits };
}
