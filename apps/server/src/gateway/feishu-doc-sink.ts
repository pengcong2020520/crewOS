import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client, Domain } from '@larksuiteoapi/node-sdk';
import type { DeliveryDocSink } from '../engine/workflow.js';
import type { CrewDb, ProjectRow } from '../store/db.js';
import { MmdcRenderer, type MermaidRenderer } from './mermaid-renderer.js';

interface BindingRow { feishu_doc_id: string; last_doc_rev_id: number; last_synced_ver: number; section_map_json: string }
interface DiagramInput { sha256: string; code: string }
interface DiagramMap { sha256: string; blockId: string }
interface SectionInput { anchorKey: string; sha256: string; raw: string; diagrams: DiagramInput[] }
interface SectionMap { anchorKey: string; sha256: string; blockIds: string[]; diagrams?: DiagramMap[] }
interface BlockSignature { type: number; text: string }
interface InitialPending { kind: 'initial'; targetHash: string; baseRevision: number; token: string; preexistingIds: string[]; sections: Array<Pick<SectionInput, 'anchorKey' | 'sha256'>>; expectedRoots?: BlockSignature[]; sectionSizes?: number[] }
interface InsertPending { kind: 'insert'; targetHash: string; baseRevision: number; token: string; section: Pick<SectionInput, 'anchorKey' | 'sha256'>; index: number; oldBlockIds: string[]; expectedRoots?: BlockSignature[] }
interface DeletePending { kind: 'delete'; targetHash: string; baseRevision: number; token: string; anchorKey: string; oldBlockIds: string[]; newSection?: SectionMap; index: number }
interface MarkerCleanupPending { kind: 'marker_cleanup'; targetHash: string; baseRevision: number; token: string; anchorKey: string; markerId: string; index: number; expectedText: string }
interface ImageCreatePending { kind: 'image_create'; targetHash: string; baseRevision: number; token: string; anchorKey: string; diagramIndex: number; diagramHash: string; index: number }
interface ImageUploadPending { kind: 'image_upload'; targetHash: string; baseRevision: number; anchorKey: string; diagramIndex: number; diagramHash: string; blockId: string }
interface ImagePatchPending { kind: 'image_patch'; targetHash: string; baseRevision: number; token: string; anchorKey: string; diagramIndex: number; diagramHash: string; blockId: string; fileToken: string }
type Pending = InitialPending | InsertPending | DeletePending | MarkerCleanupPending | ImageCreatePending | ImageUploadPending | ImagePatchPending;
interface BindingState { version: 2; shared: boolean; lastHash?: string; visualRequired?: boolean; mermaidImageOnly?: boolean; markerless?: boolean; legacySyncMarker?: boolean; cleanedMarkers?: string[]; sections: SectionMap[]; pending?: Pending }
interface LegacyState { shared?: boolean; lastHash?: string }
interface RootBlock { id: string; type: number; text: string; imageToken?: string }

type DescendantData = NonNullable<Parameters<Client['docx']['v1']['documentBlockDescendant']['create']>[0]>['data'];

async function safeCall<T extends { code?: number; msg?: string }>(operation: string, call: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    signal?.throwIfAborted();
    const result = await call();
    if (result.code !== 0) throw new Error(`FEISHU_DOC_${operation}_${result.code ?? 'UNKNOWN'}`);
    return result;
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    if (error instanceof Error && error.message.startsWith('FEISHU_DOC_')) throw error;
    const response = error && typeof error === 'object' && 'response' in error ? error.response : undefined;
    const status = response && typeof response === 'object' && 'status' in response ? response.status : undefined;
    // A concurrent edit can invalidate document_revision_id between the GET
    // and the conditional request. Do not lose that signal in an SDK error.
    if ((status === 409 || status === 412) && ['LIST_BLOCKS', 'INSERT', 'DELETE', 'IMAGE_CREATE', 'IMAGE_PATCH'].includes(operation)) {
      throw new Error('FEISHU_DOC_REVISION_CONFLICT');
    }
    const body = response && typeof response === 'object' && 'data' in response ? response.data : undefined;
    const code = body && typeof body === 'object' && 'code' in body ? body.code : 'UNKNOWN';
    throw new Error(`FEISHU_DOC_${operation}_${typeof code === 'number' ? code : 'UNKNOWN'}`);
  }
}
function imageUploadError(error: unknown): Error {
  if (!error || typeof error !== 'object') return new Error('FEISHU_DOC_IMAGE_UPLOAD_UNKNOWN');
  const failure = error as { response?: unknown; code?: unknown };
  const response = failure.response && typeof failure.response === 'object'
    ? failure.response as { status?: unknown; data?: unknown } : undefined;
  let responseBody = response?.data;
  if (typeof responseBody === 'string' && responseBody.length <= 8192) {
    try { responseBody = JSON.parse(responseBody) as unknown; } catch { responseBody = undefined; }
  }
  const body = responseBody && typeof responseBody === 'object' ? responseBody as { code?: unknown } : undefined;
  const code = body?.code ?? failure.code;
  const apiCode = typeof code === 'number' && Number.isSafeInteger(code) && code >= 0 ? code : undefined;
  const status = typeof response?.status === 'number' && Number.isInteger(response.status) &&
    response.status >= 100 && response.status <= 599 ? response.status : undefined;
  if (status !== undefined) return new Error(`FEISHU_DOC_IMAGE_UPLOAD_HTTP_${status}${apiCode === undefined ? '' : `_CODE_${apiCode}`}`);
  if (apiCode !== undefined) return new Error(`FEISHU_DOC_IMAGE_UPLOAD_CODE_${apiCode}`);
  const transportCode = failure.code;
  if (typeof transportCode === 'string' && /^(?:ERR_[A-Z_]{1,28}|E[A-Z]{2,28})$/.test(transportCode)) {
    return new Error(`FEISHU_DOC_IMAGE_UPLOAD_TRANSPORT_${transportCode}`);
  }
  return new Error('FEISHU_DOC_IMAGE_UPLOAD_UNKNOWN');
}
function imageRevisionConflict(operation: 'CREATE' | 'PATCH', base: unknown, response: unknown, remote: unknown): Error {
  const label = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? String(value) : 'UNAVAILABLE';
  return new Error(`FEISHU_DOC_REVISION_CONFLICT_IMAGE_${operation}_BASE_${label(base)}_RESPONSE_${label(response)}_REMOTE_${label(remote)}`);
}
function hash(value: string): string { return createHash('sha256').update(value).digest('hex'); }
function stableToken(...parts: string[]): string {
  const bytes = createHash('sha256').update(parts.join(':')).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function splitSections(markdown: string, mermaidImageOnly = false): SectionInput[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const chunks: Array<{ title: string; lines: string[] }> = [];
  let fence: { char: string; width: number } | undefined;
  for (const line of lines) {
    const fenceLine = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceLine) {
      const chars = fenceLine[1]!;
      if (!fence) fence = { char: chars[0]!, width: chars.length };
      else if (chars[0] === fence.char && chars.length >= fence.width && line.slice(fenceLine[0].length).trim() === '') fence = undefined;
    }
    const heading = !fence && !fenceLine ? /^ {0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line) : null;
    if (heading) chunks.push({ title: heading[1]!.trim(), lines: [line] });
    else {
      if (!chunks.length) chunks.push({ title: '__preamble__', lines: [] });
      chunks[chunks.length - 1]!.lines.push(line);
    }
  }
  const counts = new Map<string, number>();
  return chunks.filter((chunk) => chunk.lines.join('\n').trim()).map((chunk) => {
    const count = (counts.get(chunk.title) ?? 0) + 1;
    counts.set(chunk.title, count);
    const anchorKey = `${hash(chunk.title).slice(0, 16)}-${count}`;
    const raw = chunk.lines.join('\n').trimEnd();
    return { anchorKey, sha256: hash(raw), raw, diagrams: mermaidImageOnly ? imageMermaidSource(raw).diagrams : extractMermaid(raw) };
  });
}
function imageMermaidSource(markdown: string): { markdown: string; diagrams: DiagramInput[] } {
  const visible: string[] = [], diagrams: DiagramInput[] = [];
  let fence: { char: string; width: number; mermaid: boolean; code: string[] } | undefined;
  for (const line of markdown.split('\n')) {
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.width) {
        if (fence.mermaid) {
          const code = fence.code.join('\n').trim();
          if (!code || code.length > 30_000) throw new Error('FEISHU_DOC_MERMAID_INPUT_INVALID');
          diagrams.push({ sha256: hash(code), code });
          if (diagrams.length > 10) throw new Error('FEISHU_DOC_MERMAID_LIMIT');
        } else visible.push(line);
        fence = undefined;
      } else if (fence.mermaid) fence.code.push(line);
      else visible.push(line);
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open) {
      fence = { char: open[1]![0]!, width: open[1]!.length,
        mermaid: /^[ \t]*mermaid[ \t]*$/i.test(open[2]!), code: [] };
      if (!fence.mermaid) visible.push(line);
    } else visible.push(line);
  }
  if (fence?.mermaid) throw new Error('FEISHU_DOC_MERMAID_INPUT_INVALID');
  return { markdown: visible.join('\n'), diagrams };
}
function newDocumentTitle(projectTitle: string, sections: SectionInput[]): string {
  const clean = (value: string) => value
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/gu, ' ').trim();
  const shorten = (value: string, limit: number) => {
    const characters = Array.from(value);
    return characters.length <= limit ? value : `${characters.slice(0, limit - 1).join('')}…`;
  };
  // Only section starts are considered: splitSections has already excluded
  // headings inside backtick/tilde code fences, including Mermaid source.
  const heading = sections.map(section => /^ {0,3}#[ \t]+(.+)$/.exec(section.raw.split('\n')[0]!))
    .find(match => match !== null)?.[1]?.replace(/[ \t]+#+[ \t]*$/, '');
  const project = clean(projectTitle) || '项目';
  const document = clean(heading ?? '') || '交付文档';
  if (project === document) return shorten(project, 120);
  return `${shorten(project, 48)} · ${shorten(document, 69)}`;
}
function extractMermaid(markdown: string): DiagramInput[] {
  const found: DiagramInput[] = [];
  const lines = markdown.split('\n');
  let fence: { char: string; width: number; code: string[] } | undefined;
  for (const line of lines) {
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.width) {
        const code = fence.code.join('\n').trim();
        if (!code || code.length > 30_000) throw new Error('FEISHU_DOC_MERMAID_INPUT_INVALID');
        found.push({ sha256: hash(code), code });
        fence = undefined;
      } else fence.code.push(line);
    } else {
      const open = /^ {0,3}(`{3,}|~{3,})[ \t]*mermaid[ \t]*$/i.exec(line);
      if (open) fence = { char: open[1]![0]!, width: open[1]!.length, code: [] };
    }
    if (found.length > 10) throw new Error('FEISHU_DOC_MERMAID_LIMIT');
  }
  if (fence) throw new Error('FEISHU_DOC_MERMAID_INPUT_INVALID');
  return found;
}
function marker(projectId: string, artifactId: string, section: Pick<SectionInput, 'anchorKey' | 'sha256'>): string {
  return `CrewOS-Section:${projectId}:${artifactId}:${section.anchorKey}:${section.sha256}`;
}
function textOfBlock(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const block = value as Record<string, unknown>;
  for (const property of Object.values(block)) {
    if (!property || typeof property !== 'object') continue;
    const elements = (property as { elements?: unknown }).elements;
    if (!Array.isArray(elements)) continue;
    return elements.map((element) => {
      if (!element || typeof element !== 'object') return '';
      const run = (element as { text_run?: { content?: string } }).text_run;
      return typeof run?.content === 'string' ? run.content : '';
    }).join('');
  }
  return '';
}
function isHeadingBlock(value: unknown): boolean {
  return !!value && typeof value === 'object' && Object.keys(value).some((key) => /^heading[1-9]$/.test(key));
}
function sameIds(actual: string[], expected: string[]): boolean {
  return actual.length === expected.length && actual.every((id, index) => id === expected[index]);
}
function flatIds(sections: SectionMap[]): string[] { return sections.flatMap((section) => section.blockIds); }
function sameSignatures(actual: BlockSignature[], expected: BlockSignature[]): boolean {
  return actual.length === expected.length && actual.every((block, index) =>
    block.type === expected[index]?.type && block.text === expected[index]?.text);
}
function isV2(value: LegacyState | BindingState): value is BindingState {
  return !!value && typeof value === 'object' && (value as BindingState).version === 2 && Array.isArray((value as BindingState).sections);
}
function assertSectionMap(state: BindingState): void {
  if (state.mermaidImageOnly !== undefined && typeof state.mermaidImageOnly !== 'boolean') throw new Error('FEISHU_DOC_SECTION_MAP_INVALID');
  if (state.sections.some((section) => typeof section.anchorKey !== 'string' || !/^[0-9a-f]{16}-[1-9]\d*$/.test(section.anchorKey) ||
    typeof section.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(section.sha256) ||
    !Array.isArray(section.blockIds) || !section.blockIds.length || section.blockIds.some((id) => typeof id !== 'string' || !id))) {
    throw new Error('FEISHU_DOC_SECTION_MAP_INVALID');
  }
  const ids = flatIds(state.sections);
  if (new Set(ids).size !== ids.length) throw new Error('FEISHU_DOC_SECTION_MAP_INVALID');
  if (new Set(state.sections.map((section) => section.anchorKey)).size !== state.sections.length) throw new Error('FEISHU_DOC_SECTION_MAP_INVALID');
  if (state.sections.some((section) => section.diagrams?.some((diagram) =>
    !/^[0-9a-f]{64}$/.test(diagram.sha256) || !section.blockIds.includes(diagram.blockId)))) throw new Error('FEISHU_DOC_SECTION_MAP_INVALID');
}

export class FeishuDocSink implements DeliveryDocSink {
  readonly client: Client;
  private readonly locks = new Map<string, Promise<unknown>>();
  private nextReadAt = 0;
  private nextEditAt = 0;
  private readonly throttleEnabled: boolean;
  private readonly renderer?: MermaidRenderer;
  private readonly diagramCache = new Map<string, Buffer>();
  constructor(readonly db: CrewDb, appId: string, appSecret: string, domain: 'feishu' | 'lark' = 'feishu', client?: Client, renderer?: MermaidRenderer) {
    const quiet = { error() {}, warn() {}, info() {}, debug() {}, trace() {} };
    this.client = client ?? new Client({ appId, appSecret, domain: domain === 'feishu' ? Domain.Feishu : Domain.Lark, logger: quiet });
    this.throttleEnabled = !client;
    this.renderer = renderer ?? (process.env.CREWOS_MERMAID_CLI_PATH ? new MmdcRenderer(process.env.CREWOS_MERMAID_CLI_PATH) : undefined);
  }

  private async reserveSlot(kind: 'read' | 'edit', signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!this.throttleEnabled) return;
    const now = Date.now();
    const scheduled = kind === 'read' ? this.nextReadAt : this.nextEditAt;
    const start = Math.max(now, scheduled);
    if (kind === 'read') this.nextReadAt = start + 220;
    else this.nextEditAt = start + 370;
    if (start > now) await sleep(start - now, undefined, { signal });
  }
  private async renderDiagram(diagram: DiagramInput, signal?: AbortSignal): Promise<Buffer> {
    signal?.throwIfAborted();
    if (!this.renderer) throw new Error('FEISHU_DOC_MERMAID_RENDERER_UNAVAILABLE');
    let png = this.diagramCache.get(diagram.sha256);
    if (!png) {
      png = await this.renderer.render(diagram.code, signal);
      if (!Buffer.isBuffer(png) || png.length < 9 || png.length > 20_000_000 ||
        !png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error('FEISHU_DOC_MERMAID_PNG_INVALID');
      this.diagramCache.set(diagram.sha256, png);
      if (this.diagramCache.size > 12) this.diagramCache.delete(this.diagramCache.keys().next().value!);
    }
    return png;
  }

  async sync(project: ProjectRow, artifactId: string, markdown: string, contentHash: string, signal?: AbortSignal): Promise<{ docId: string; url: string; revision: number }> {
    signal?.throwIfAborted();
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(artifactId) || !markdown.trim() || markdown.length > 60_000 ||
      markdown.includes('CrewOS-Section:') || hash(markdown) !== contentHash) {
      throw new Error('FEISHU_DOC_INPUT_INVALID');
    }
    const key = `${project.id}:${artifactId}`;
    const prior = this.locks.get(key) ?? Promise.resolve();
    const current = prior.catch(() => {}).then(() => this.syncUnlocked(project, artifactId, markdown, contentHash, signal));
    this.locks.set(key, current);
    try { return await current; }
    finally { if (this.locks.get(key) === current) this.locks.delete(key); }
  }

  private load(projectId: string, artifactId: string): BindingRow | undefined {
    return this.db.raw.prepare('SELECT feishu_doc_id,last_doc_rev_id,last_synced_ver,section_map_json FROM feishu_doc_bindings WHERE project_id=? AND artifact_id=?')
      .get(projectId, artifactId) as unknown as BindingRow | undefined;
  }
  private save(projectId: string, artifactId: string, row: BindingRow, state: BindingState | LegacyState, revision = row.last_doc_rev_id, completed = false): BindingRow {
    const json = JSON.stringify(state);
    const changed = this.db.raw.prepare(`UPDATE feishu_doc_bindings SET last_doc_rev_id=?,section_map_json=?,last_synced_ver=last_synced_ver+?
      WHERE project_id=? AND artifact_id=? AND last_doc_rev_id=? AND section_map_json=?`)
      .run(revision, json, completed ? 1 : 0, projectId, artifactId, row.last_doc_rev_id, row.section_map_json).changes;
    if (changed !== 1) throw new Error('FEISHU_DOC_LOCAL_CONFLICT');
    return { ...row, last_doc_rev_id: revision, last_synced_ver: row.last_synced_ver + (completed ? 1 : 0), section_map_json: json };
  }
  private async revision(docId: string, signal?: AbortSignal): Promise<number> {
    await this.reserveSlot('read', signal);
    const remote = await safeCall('GET', () => this.client.docx.v1.document.get({ path: { document_id: docId } }), signal);
    const revision = remote.data?.document?.revision_id;
    if (revision === undefined) throw new Error('FEISHU_DOC_REVISION_MISSING');
    return revision;
  }
  private async roots(docId: string, revision: number, signal?: AbortSignal): Promise<RootBlock[]> {
    const items: RootBlock[] = [];
    let pageToken: string | undefined;
    const seen = new Set<string>();
    do {
      await this.reserveSlot('read', signal);
      const response = await safeCall('LIST_BLOCKS', () => this.client.docx.v1.documentBlockChildren.get({
        path: { document_id: docId, block_id: docId }, params: { document_revision_id: revision, page_size: 500, page_token: pageToken },
      }), signal);
      for (const block of response.data?.items ?? []) {
        if (!block.block_id || seen.has(block.block_id)) throw new Error('FEISHU_DOC_BLOCK_TREE_INVALID');
        seen.add(block.block_id);
        items.push({ id: block.block_id, type: block.block_type, text: textOfBlock(block), imageToken: block.image?.token });
      }
      if (!response.data?.has_more) break;
      if (!response.data.page_token || response.data.page_token === pageToken) throw new Error('FEISHU_DOC_BLOCK_PAGE_INVALID');
      pageToken = response.data.page_token;
    } while (true);
    return items;
  }
  async previewLegacyMigration(project: ProjectRow, artifactId: string, oldMarkdown: string): Promise<{ docId: string; revision: number; sections: SectionMap[] }> {
    const row = this.load(project.id, artifactId);
    if (!row || row.last_synced_ver < 1 || !oldMarkdown.trim()) throw new Error('FEISHU_DOC_LEGACY_MIGRATION_INPUT_INVALID');
    const prior = JSON.parse(row.section_map_json) as BindingState | LegacyState;
    if (!prior || typeof prior !== 'object' || isV2(prior)) throw new Error('FEISHU_DOC_LEGACY_MIGRATION_NOT_NEEDED');
    const oldHash = hash(oldMarkdown);
    if (prior.lastHash !== oldHash) throw new Error('FEISHU_DOC_LEGACY_HASH_MISMATCH');
    const revision = await this.revision(row.feishu_doc_id);
    if (revision !== row.last_doc_rev_id) throw new Error('FEISHU_DOC_REVISION_CONFLICT');
    const legacyMarker = `CrewOS-Sync:${project.id}:${oldHash}`;
    const raw = await safeCall('RAW', () => this.client.docx.v1.document.rawContent({ path: { document_id: row.feishu_doc_id } }));
    const content = raw.data?.content ?? '';
    if (!content.trimEnd().endsWith(legacyMarker) || content.split(legacyMarker).length !== 2) throw new Error('FEISHU_DOC_LEGACY_MARKER_MISMATCH');
    const converted = await safeCall('CONVERT', () => this.client.docx.v1.document.convert({
      data: { content_type: 'markdown', content: `${oldMarkdown}\n\n${legacyMarker}` },
    }));
    const ids = converted.data?.first_level_block_ids;
    const blocks = converted.data?.blocks;
    if (!ids?.length || !blocks?.length || new Set(ids).size !== ids.length) throw new Error('FEISHU_DOC_LEGACY_LAYOUT_MISMATCH');
    const byId = new Map(blocks.map((block) => [block.block_id, block]));
    const expected = ids.map((id) => byId.get(id));
    if (expected.some((block) => !block)) throw new Error('FEISHU_DOC_LEGACY_LAYOUT_MISMATCH');
    const remote = await this.roots(row.feishu_doc_id, revision);
    if (remote.length !== expected.length || expected.some((block, index) =>
      block!.block_type !== remote[index]!.type || textOfBlock(block) !== remote[index]!.text)) {
      throw new Error('FEISHU_DOC_LEGACY_LAYOUT_MISMATCH');
    }
    if (remote.at(-1)?.text !== legacyMarker || expected.at(-1)?.block_type !== 2) throw new Error('FEISHU_DOC_LEGACY_LAYOUT_MISMATCH');
    const inputs = splitSections(oldMarkdown);
    if (!inputs.length) throw new Error('FEISHU_DOC_LEGACY_MIGRATION_INPUT_INVALID');
    const headingIndices = expected.flatMap((block, index) => isHeadingBlock(block) ? [index] : []);
    const headed = inputs.filter((section) => /^ {0,3}#{1,6}[ \t]+/.test(section.raw));
    if (headingIndices.length !== headed.length || headingIndices.some((index, position) =>
      expected[index] && textOfBlock(expected[index]) !== /^ {0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(headed[position]!.raw.split('\n')[0]!)?.[1]?.trim())) {
      throw new Error('FEISHU_DOC_LEGACY_LAYOUT_MISMATCH');
    }
    let nextHeading = 0;
    const starts = inputs.map((section) => /^ {0,3}#{1,6}[ \t]+/.test(section.raw) ? headingIndices[nextHeading++]! : 0);
    const sections = inputs.map((section, index) => ({ anchorKey: section.anchorKey, sha256: section.sha256,
      blockIds: remote.slice(starts[index]!, starts[index + 1] ?? remote.length).map((block) => block.id) }));
    assertSectionMap({ version: 2, shared: !!prior.shared, lastHash: oldHash, sections });
    if (!sameIds(flatIds(sections), remote.map((block) => block.id))) throw new Error('FEISHU_DOC_LEGACY_LAYOUT_MISMATCH');
    return { docId: row.feishu_doc_id, revision, sections };
  }
  async migrateLegacy(project: ProjectRow, artifactId: string, oldMarkdown: string): Promise<{ docId: string; revision: number; sections: number }> {
    if (this.locks.has(`${project.id}:${artifactId}`)) throw new Error('FEISHU_DOC_LOCAL_CONFLICT');
    const preview = await this.previewLegacyMigration(project, artifactId, oldMarkdown);
    if (await this.revision(preview.docId) !== preview.revision) throw new Error('FEISHU_DOC_REVISION_CONFLICT');
    const row = this.load(project.id, artifactId)!;
    const prior = JSON.parse(row.section_map_json) as LegacyState;
    const state: BindingState = { version: 2, shared: !!prior.shared, lastHash: hash(oldMarkdown), legacySyncMarker: true, sections: preview.sections };
    this.save(project.id, artifactId, row, state);
    return { docId: preview.docId, revision: preview.revision, sections: preview.sections.length };
  }
  private async convert(markdown: string, signal?: AbortSignal, mermaidImageOnly = false): Promise<DescendantData> {
    const content = mermaidImageOnly ? splitSections(markdown, true).map(section => {
      const rendered = imageMermaidSource(section.raw).markdown;
      return rendered.trim() ? rendered : '图示';
    }).join('\n\n') : markdown;
    const converted = await safeCall('CONVERT', () => this.client.docx.v1.document.convert({ data: { content_type: 'markdown', content } }), signal);
    const blocks = converted.data?.blocks;
    const roots = converted.data?.first_level_block_ids;
    if (!blocks?.length || !roots?.length || roots.length > 1000 || blocks.length > 1000) throw new Error('FEISHU_DOC_BLOCK_LIMIT');
    const ids = new Set(blocks.map((block) => block.block_id));
    if (ids.size !== blocks.length || roots.some((id) => !ids.has(id))) throw new Error('FEISHU_DOC_BLOCK_TREE_INVALID');
    const descendants = blocks.map((block) => {
      const copy = structuredClone(block);
      delete copy.parent_id;
      if (copy.table?.property) delete copy.table.property.merge_info;
      return copy;
    });
    return { children_id: roots, descendants, index: -1 } as DescendantData;
  }
  private signatures(data: DescendantData): BlockSignature[] {
    const byId = new Map(data.descendants.map((block) => [block.block_id, block]));
    return data.children_id.map((id) => {
      const block = byId.get(id);
      if (!block || typeof block.block_type !== 'number') throw new Error('FEISHU_DOC_BLOCK_TREE_INVALID');
      return { type: block.block_type, text: textOfBlock(block) };
    });
  }
  private initialSizes(data: DescendantData, sections: SectionInput[]): number[] {
    const byId = new Map(data.descendants.map((block) => [block.block_id, block]));
    const roots = data.children_id.map((id) => byId.get(id)!);
    const headingIndices = roots.flatMap((block, index) => isHeadingBlock(block) ? [index] : []);
    const headed = sections.filter((section) => /^ {0,3}#{1,6}[ \t]+/.test(section.raw));
    if (headingIndices.length !== headed.length || headingIndices.some((index, position) =>
      textOfBlock(roots[index]) !== /^ {0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(headed[position]!.raw.split('\n')[0]!)?.[1]?.trim())) {
      throw new Error('FEISHU_DOC_BLOCK_LAYOUT_INVALID');
    }
    let nextHeading = 0;
    const starts = sections.map((section) => /^ {0,3}#{1,6}[ \t]+/.test(section.raw) ? headingIndices[nextHeading++]! : 0);
    const sizes = starts.map((start, index) => (starts[index + 1] ?? roots.length) - start);
    if (sizes.some((size) => size < 1) || sizes.reduce((sum, size) => sum + size, 0) !== roots.length) {
      throw new Error('FEISHU_DOC_BLOCK_LAYOUT_INVALID');
    }
    return sizes;
  }
  private async insert(docId: string, baseRevision: number, token: string, index: number, markdown: string,
    signal?: AbortSignal, expectedRoots?: BlockSignature[], mermaidImageOnly = false): Promise<number> {
    const data = await this.convert(markdown, signal, mermaidImageOnly);
    if (expectedRoots && !sameSignatures(this.signatures(data), expectedRoots)) {
      throw new Error('FEISHU_DOC_CONVERT_CHANGED');
    }
    data.index = index;
    await this.reserveSlot('edit', signal);
    const response = await safeCall('INSERT', () => this.client.docx.v1.documentBlockDescendant.create({
      path: { document_id: docId, block_id: docId }, params: { document_revision_id: baseRevision, client_token: token }, data,
    }), signal);
    const next = await this.revision(docId, signal);
    if (next !== baseRevision + 1 || (response.data?.document_revision_id !== undefined && response.data.document_revision_id !== next)) {
      throw new Error('FEISHU_DOC_REVISION_CONFLICT');
    }
    return next;
  }
  private async delete(docId: string, baseRevision: number, token: string, index: number, count: number, signal?: AbortSignal): Promise<number> {
    await this.reserveSlot('edit', signal);
    const response = await safeCall('DELETE', () => this.client.docx.v1.documentBlockChildren.batchDelete({
      path: { document_id: docId, block_id: docId }, params: { document_revision_id: baseRevision, client_token: token },
      data: { start_index: index, end_index: index + count },
    }), signal);
    const next = await this.revision(docId, signal);
    if (next !== baseRevision + 1 || (response.data?.document_revision_id !== undefined && response.data.document_revision_id !== next)) {
      throw new Error('FEISHU_DOC_REVISION_CONFLICT');
    }
    return next;
  }
  private async createImage(docId: string, baseRevision: number, token: string, index: number, signal?: AbortSignal): Promise<number> {
    await this.reserveSlot('edit', signal);
    const response = await safeCall('IMAGE_CREATE', () => this.client.docx.v1.documentBlockChildren.create({
      path: { document_id: docId, block_id: docId }, params: { document_revision_id: baseRevision, client_token: token },
      data: { children: [{ block_type: 27, image: {} }], index },
    }), signal);
    const next = await this.revision(docId, signal);
    if (next !== baseRevision + 1 || (response.data?.document_revision_id !== undefined && response.data.document_revision_id !== next)) {
      throw imageRevisionConflict('CREATE', baseRevision, response.data?.document_revision_id, next);
    }
    return next;
  }
  private async patchImage(docId: string, blockId: string, fileToken: string, baseRevision: number, token: string, signal?: AbortSignal): Promise<number> {
    await this.reserveSlot('edit', signal);
    const response = await safeCall('IMAGE_PATCH', () => this.client.docx.v1.documentBlock.patch({
      path: { document_id: docId, block_id: blockId }, params: { document_revision_id: baseRevision, client_token: token },
      data: { replace_image: { token: fileToken } },
    }), signal);
    const next = await this.revision(docId, signal);
    if (next !== baseRevision + 1 || (response.data?.document_revision_id !== undefined && response.data.document_revision_id !== next)) {
      throw imageRevisionConflict('PATCH', baseRevision, response.data?.document_revision_id, next);
    }
    return next;
  }
  private sectionIds(roots: RootBlock[], sections: Array<Pick<SectionInput, 'anchorKey' | 'sha256'>>, projectId: string, artifactId: string): SectionMap[] {
    let start = 0;
    const mapped: SectionMap[] = [];
    for (const section of sections) {
      const expected = marker(projectId, artifactId, section);
      const index = roots.findIndex((root, position) => position >= start && root.text.includes(expected));
      if (index < start || roots.slice(start, index).some((root) => root.text.startsWith('CrewOS-Section:'))) throw new Error('FEISHU_DOC_WRITE_NOT_VERIFIED');
      mapped.push({ ...section, blockIds: roots.slice(start, index + 1).map((root) => root.id) });
      start = index + 1;
    }
    if (start !== roots.length || mapped.some((section) => !section.blockIds.length)) throw new Error('FEISHU_DOC_WRITE_NOT_VERIFIED');
    return mapped;
  }
  private async syncUnlocked(project: ProjectRow, artifactId: string, markdown: string, contentHash: string, signal?: AbortSignal): Promise<{ docId: string; url: string; revision: number }> {
    signal?.throwIfAborted();
    let row = this.load(project.id, artifactId);
    const previous = row ? JSON.parse(row.section_map_json) as BindingState | LegacyState : undefined;
    if (previous && isV2(previous) && previous.mermaidImageOnly !== undefined && typeof previous.mermaidImageOnly !== 'boolean') {
      throw new Error('FEISHU_DOC_SECTION_MAP_INVALID');
    }
    const imageOnly = row ? Boolean(previous && isV2(previous) && previous.mermaidImageOnly === true) : Boolean(this.renderer);
    const desired = splitSections(markdown, imageOnly);
    if (!desired.length) throw new Error('FEISHU_DOC_INPUT_INVALID');
    if (!row) {
      const created = await safeCall('CREATE', () => this.client.docx.v1.document.create({ data: {
        title: newDocumentTitle(project.title, desired),
      } }), signal);
      const document = created.data?.document;
      if (!document?.document_id) throw new Error('FEISHU_DOC_ID_MISSING');
      const revision = document.revision_id ?? 1;
      const state: BindingState = { version: 2, shared: false, markerless: true, mermaidImageOnly: imageOnly, sections: [] };
      this.db.raw.prepare(`INSERT INTO feishu_doc_bindings
        (project_id,artifact_id,feishu_doc_id,last_doc_rev_id,section_map_json) VALUES (?,?,?,?,?)`)
        .run(project.id, artifactId, document.document_id, revision, JSON.stringify(state));
      row = this.load(project.id, artifactId)!;
    }
    const docId = row.feishu_doc_id;
    const url = `https://${project.feishu_domain === 'lark' ? 'larksuite.com' : 'feishu.cn'}/docx/${docId}`;
    let parsed = JSON.parse(row.section_map_json) as BindingState | LegacyState;
    if (!parsed || typeof parsed !== 'object') throw new Error('FEISHU_DOC_SECTION_MAP_INVALID');
    if (!parsed.shared) {
      await safeCall('SHARE', () => this.client.drive.v1.permissionMember.batchCreate({ path: { token: docId }, params: { type: 'docx', need_notification: false },
        data: { members: [{ member_type: 'openchat', member_id: project.feishu_chat_id, type: 'chat', perm: 'edit' }] } }), signal);
      parsed = { ...parsed, shared: true };
      row = this.save(project.id, artifactId, row, parsed);
    }
    let remoteRevision = await this.revision(docId, signal);
    let state: BindingState;
    if (!isV2(parsed)) {
      if (row.last_synced_ver === 0 && !parsed.lastHash) {
        if (remoteRevision === row.last_doc_rev_id + 1) {
          const raw = await safeCall('RAW', () => this.client.docx.v1.document.rawContent({ path: { document_id: docId } }), signal);
          if (!raw.data?.content?.includes(`CrewOS-Sync:${project.id}:${contentHash}`)) throw new Error('FEISHU_DOC_REVISION_CONFLICT');
          row = this.save(project.id, artifactId, row, { ...parsed, lastHash: contentHash }, remoteRevision, true);
          return { docId, url, revision: remoteRevision };
        }
        if (remoteRevision !== row.last_doc_rev_id) throw new Error('FEISHU_DOC_REVISION_CONFLICT');
        state = { version: 2, shared: !!parsed.shared, markerless: true, sections: [] };
        row = this.save(project.id, artifactId, row, state);
      } else {
        // A retained marker only identifies the previous sync. Unlike an
        // unacknowledged first write, a later revision may be a human edit.
        if (remoteRevision !== row.last_doc_rev_id) throw new Error('FEISHU_DOC_REVISION_CONFLICT');
        if (parsed.lastHash !== contentHash) throw new Error('FEISHU_DOC_LEGACY_MAP_REQUIRED');
        const raw = await safeCall('RAW', () => this.client.docx.v1.document.rawContent({ path: { document_id: docId } }), signal);
        if (!raw.data?.content?.includes(`CrewOS-Sync:${project.id}:${contentHash}`)) {
          throw new Error('FEISHU_DOC_REVISION_CONFLICT');
        }
        return { docId, url, revision: remoteRevision };
      }
    } else state = parsed;
    assertSectionMap(state);
    if (!state.pending && remoteRevision !== row.last_doc_rev_id) throw new Error('FEISHU_DOC_REVISION_CONFLICT');
    const missingKnownVisuals = desired.some((section) => {
      const mapped = state.sections.find((item) => item.anchorKey === section.anchorKey);
      return section.diagrams.some((diagram, index) => mapped?.diagrams?.[index]?.sha256 !== diagram.sha256);
    });
    if (!this.renderer && (state.visualRequired || state.mermaidImageOnly) && desired.some((section) => section.diagrams.length) &&
      (state.lastHash !== contentHash || missingKnownVisuals)) {
      throw new Error('FEISHU_DOC_MERMAID_RENDERER_UNAVAILABLE');
    }
    if (this.renderer && desired.some((section) => section.diagrams.length) && !state.visualRequired) {
      state = { ...state, visualRequired: true };
      row = this.save(project.id, artifactId, row, state);
    }
    if (state.pending) {
      if (state.pending.targetHash !== contentHash) throw new Error('FEISHU_DOC_PENDING_DIFFERENT_TARGET');
      const inputs = state.pending.kind === 'insert'
        ? desired.filter((section) => section.anchorKey === (state.pending as InsertPending).section.anchorKey)
        : desired;
      ({ row, state, revision: remoteRevision } = await this.resume(project.id, artifactId, docId, row, state, remoteRevision, inputs, signal));
    }
    if (!state.markerless) {
      ({ row, state, revision: remoteRevision } = await this.cleanupVisibleMarkers(project.id, artifactId,
        docId, row, state, remoteRevision, contentHash, signal));
    }
    const missingVisuals = this.renderer && desired.some((section) => {
      const mapped = state.sections.find((item) => item.anchorKey === section.anchorKey);
      return section.diagrams.some((diagram, index) => mapped?.diagrams?.[index]?.sha256 !== diagram.sha256);
    });
    if (state.lastHash === contentHash && !missingVisuals) return { docId, url, revision: remoteRevision };
    if (!state.sections.length && row.last_synced_ver === 0) {
      const preexisting = await this.roots(docId, remoteRevision, signal);
      if (preexisting.some((block) => block.type !== 2 || block.text.trim())) throw new Error('FEISHU_DOC_INITIAL_BLOCKS_UNEXPECTED');
      const converted = await this.convert(desired.map((section) => section.raw).join('\n\n'), signal, state.mermaidImageOnly);
      const pending: InitialPending = { kind: 'initial', targetHash: contentHash, baseRevision: remoteRevision,
        token: stableToken(project.id, artifactId, 'initial', contentHash), preexistingIds: preexisting.map((block) => block.id),
        sections: desired.map(({ anchorKey, sha256 }) => ({ anchorKey, sha256 })),
        expectedRoots: this.signatures(converted), sectionSizes: this.initialSizes(converted, desired) };
      state = { ...state, pending };
      row = this.save(project.id, artifactId, row, state);
      ({ row, state, revision: remoteRevision } = await this.resume(project.id, artifactId, docId, row, state, remoteRevision, desired, signal));
    } else {
      const oldCommon = state.sections.filter((section) => desired.some((next) => next.anchorKey === section.anchorKey)).map((section) => section.anchorKey);
      const nextCommon = desired.filter((section) => state.sections.some((old) => old.anchorKey === section.anchorKey)).map((section) => section.anchorKey);
      if (!sameIds(oldCommon, nextCommon)) throw new Error('FEISHU_DOC_SECTION_ORDER_CONFLICT');
      for (const section of desired) {
        const old = state.sections.find((item) => item.anchorKey === section.anchorKey);
        if (old?.sha256 === section.sha256) continue;
        const roots = await this.roots(docId, remoteRevision, signal);
        const knownIds = flatIds(state.sections);
        if (!sameIds(roots.map((item) => item.id), knownIds)) throw new Error('FEISHU_DOC_SECTION_MAP_CONFLICT');
        let index: number;
        if (old) index = knownIds.indexOf(old.blockIds[0]!);
        else {
          const following = desired.slice(desired.indexOf(section) + 1).find((item) => state.sections.some((known) => known.anchorKey === item.anchorKey));
          index = following ? knownIds.indexOf(state.sections.find((item) => item.anchorKey === following.anchorKey)!.blockIds[0]!) : knownIds.length;
        }
        const pending: InsertPending = { kind: 'insert', targetHash: contentHash, baseRevision: remoteRevision,
          token: stableToken(project.id, artifactId, 'insert', section.anchorKey, section.sha256, String(remoteRevision)),
          section: { anchorKey: section.anchorKey, sha256: section.sha256 }, index, oldBlockIds: old?.blockIds ?? [],
          expectedRoots: this.signatures(await this.convert(section.raw, signal, state.mermaidImageOnly)) };
        state = { ...state, pending };
        row = this.save(project.id, artifactId, row, state);
        ({ row, state, revision: remoteRevision } = await this.resume(project.id, artifactId, docId, row, state, remoteRevision, [section], signal));
      }
      for (const old of [...state.sections]) {
        if (desired.some((section) => section.anchorKey === old.anchorKey)) continue;
        const roots = await this.roots(docId, remoteRevision, signal);
        const knownIds = flatIds(state.sections);
        if (!sameIds(roots.map((item) => item.id), knownIds)) throw new Error('FEISHU_DOC_SECTION_MAP_CONFLICT');
        const index = knownIds.indexOf(old.blockIds[0]!);
        const pending: DeletePending = { kind: 'delete', targetHash: contentHash, baseRevision: remoteRevision,
          token: stableToken(project.id, artifactId, 'delete', old.anchorKey, String(remoteRevision)),
          anchorKey: old.anchorKey, oldBlockIds: old.blockIds, index };
        state = { ...state, pending };
        row = this.save(project.id, artifactId, row, state);
        ({ row, state, revision: remoteRevision } = await this.resume(project.id, artifactId, docId, row, state, remoteRevision, [], signal));
      }
    }
    if (!sameIds(state.sections.map((section) => section.anchorKey), desired.map((section) => section.anchorKey)) ||
      state.sections.some((section, index) => section.sha256 !== desired[index]!.sha256)) throw new Error('FEISHU_DOC_SECTION_MAP_CONFLICT');
    if (this.renderer) {
      for (const section of desired) {
        for (const [diagramIndex, diagram] of section.diagrams.entries()) {
          const mapped = state.sections.find((item) => item.anchorKey === section.anchorKey)!;
          if (mapped.diagrams?.[diagramIndex]?.sha256 === diagram.sha256) continue;
          await this.renderDiagram(diagram, signal);
          const roots = await this.roots(docId, remoteRevision, signal);
          const known = flatIds(state.sections);
          if (!sameIds(roots.map((block) => block.id), known)) throw new Error('FEISHU_DOC_SECTION_MAP_CONFLICT');
          const lastIndex = known.indexOf(mapped.blockIds.at(-1)!);
          if (lastIndex < 0) throw new Error('FEISHU_DOC_SECTION_MAP_CONFLICT');
          const index = lastIndex + 1;
          const pending: ImageCreatePending = { kind: 'image_create', targetHash: contentHash, baseRevision: remoteRevision,
            token: stableToken(project.id, artifactId, 'image', section.anchorKey, String(diagramIndex), diagram.sha256, String(remoteRevision)),
            anchorKey: section.anchorKey, diagramIndex, diagramHash: diagram.sha256, index };
          state = { ...state, pending };
          row = this.save(project.id, artifactId, row, state);
          ({ row, state, revision: remoteRevision } = await this.resume(project.id, artifactId, docId, row, state, remoteRevision, desired, signal));
        }
      }
    }
    if (!sameIds((await this.roots(docId, remoteRevision, signal)).map((block) => block.id), flatIds(state.sections))) throw new Error('FEISHU_DOC_SECTION_MAP_CONFLICT');
    state = { ...state, lastHash: contentHash };
    row = this.save(project.id, artifactId, row, state, remoteRevision, true);
    return { docId, url, revision: row.last_doc_rev_id };
  }
  private async cleanupVisibleMarkers(projectId: string, artifactId: string, docId: string, row: BindingRow,
    state: BindingState, remoteRevision: number, targetHash: string, signal?: AbortSignal): Promise<{
      row: BindingRow; state: BindingState; revision: number }> {
    if (!state.sections.length) {
      state = { ...state, markerless: true };
      return { row: this.save(projectId, artifactId, row, state), state, revision: remoteRevision };
    }
    const initial = await this.roots(docId, remoteRevision, signal);
    if (!sameIds(initial.map((block) => block.id), flatIds(state.sections))) throw new Error('FEISHU_DOC_SECTION_MAP_CONFLICT');
    if (!state.legacySyncMarker && !state.cleanedMarkers?.length && state.lastHash &&
      initial.at(-1)?.text === `CrewOS-Sync:${projectId}:${state.lastHash}`) {
      state = { ...state, legacySyncMarker: true };
      row = this.save(projectId, artifactId, row, state);
    }
    const targets = state.legacySyncMarker ? [state.sections.at(-1)!] : state.sections;
    for (const section of targets) {
      if (state.cleanedMarkers?.includes(section.anchorKey)) continue;
      const known = flatIds(state.sections);
      const roots = await this.roots(docId, remoteRevision, signal);
      if (!sameIds(roots.map((block) => block.id), known)) throw new Error('FEISHU_DOC_SECTION_MAP_CONFLICT');
      const markerId = section.blockIds.at(-1)!;
      const index = known.indexOf(markerId);
      const expectedText = state.legacySyncMarker
        ? `CrewOS-Sync:${projectId}:${state.lastHash}` : marker(projectId, artifactId, section);
      if (!expectedText || index < 0 || section.blockIds.length < 2 || roots[index]?.type !== 2 ||
        roots[index]?.text !== expectedText) throw new Error('FEISHU_DOC_MARKER_CLEANUP_CONFLICT');
      const pending: MarkerCleanupPending = { kind: 'marker_cleanup', targetHash, baseRevision: remoteRevision,
        token: stableToken(projectId, artifactId, 'marker_cleanup', markerId, String(remoteRevision)),
        anchorKey: section.anchorKey, markerId, index, expectedText };
      state = { ...state, pending };
      row = this.save(projectId, artifactId, row, state);
      ({ row, state, revision: remoteRevision } = await this.resume(projectId, artifactId, docId, row, state, remoteRevision, [], signal));
    }
    state = { ...state, markerless: true, legacySyncMarker: undefined, cleanedMarkers: undefined };
    row = this.save(projectId, artifactId, row, state);
    return { row, state, revision: remoteRevision };
  }
  private async resume(projectId: string, artifactId: string, docId: string, row: BindingRow, state: BindingState,
    remoteRevision: number, inputs: SectionInput[] = [], signal?: AbortSignal): Promise<{ row: BindingRow; state: BindingState; revision: number }> {
    signal?.throwIfAborted();
    const pending = state.pending;
    if (!pending) return { row, state, revision: remoteRevision };
    if (pending.kind === 'image_create' || pending.kind === 'image_upload' || pending.kind === 'image_patch') {
      return this.resumeImage(projectId, artifactId, docId, row, state, remoteRevision, inputs, signal);
    }
    const roots = await this.roots(docId, remoteRevision, signal);
    const actual = roots.map((block) => block.id);
    const known = flatIds(state.sections);
    if (pending.kind === 'marker_cleanup') {
      const mapped = state.sections.find((section) => section.anchorKey === pending.anchorKey);
      if (!mapped || mapped.blockIds.at(-1) !== pending.markerId || known[pending.index] !== pending.markerId ||
        mapped.blockIds.length < 2) throw new Error('FEISHU_DOC_MARKER_CLEANUP_CONFLICT');
      const afterIds = known.filter((id) => id !== pending.markerId);
      if (remoteRevision === pending.baseRevision) {
        if (!sameIds(actual, known) || roots[pending.index]?.type !== 2 || roots[pending.index]?.text !== pending.expectedText) {
          throw new Error('FEISHU_DOC_MARKER_CLEANUP_CONFLICT');
        }
        remoteRevision = await this.delete(docId, pending.baseRevision, pending.token, pending.index, 1, signal);
      } else if (remoteRevision !== pending.baseRevision + 1) throw new Error('FEISHU_DOC_REVISION_CONFLICT');
      if (!sameIds((await this.roots(docId, remoteRevision, signal)).map((block) => block.id), afterIds)) {
        throw new Error('FEISHU_DOC_MARKER_CLEANUP_CONFLICT');
      }
      state = { ...state, sections: state.sections.map((section) => section.anchorKey === pending.anchorKey
        ? { ...section, blockIds: section.blockIds.slice(0, -1) } : section),
      cleanedMarkers: [...(state.cleanedMarkers ?? []), pending.anchorKey], pending: undefined };
      row = this.save(projectId, artifactId, row, state, remoteRevision);
      return { row, state, revision: remoteRevision };
    }
    if (pending.kind === 'initial') {
      if (remoteRevision === pending.baseRevision) {
        if (!sameIds(actual, pending.preexistingIds) || !inputs.length) throw new Error('FEISHU_DOC_PENDING_RECOVERY_CONFLICT');
        const content = pending.expectedRoots
          ? inputs.map((section) => section.raw).join('\n\n')
          : inputs.map((section) => `${section.raw}\n\n${marker(projectId, artifactId, section)}`).join('\n\n');
        remoteRevision = await this.insert(docId, pending.baseRevision, pending.token, -1, content, signal, pending.expectedRoots, state.mermaidImageOnly);
      } else if (remoteRevision !== pending.baseRevision + 1) throw new Error('FEISHU_DOC_REVISION_CONFLICT');
      const written = await this.roots(docId, remoteRevision, signal);
      if (!sameIds(written.slice(0, pending.preexistingIds.length).map((block) => block.id), pending.preexistingIds)) {
        throw new Error('FEISHU_DOC_PENDING_RECOVERY_CONFLICT');
      }
      let sections: SectionMap[];
      if (pending.expectedRoots && pending.sectionSizes) {
        const inserted = written.slice(pending.preexistingIds.length);
        if (!sameSignatures(inserted, pending.expectedRoots) ||
          pending.sectionSizes.length !== pending.sections.length ||
          pending.sectionSizes.reduce((total, size) => total + size, 0) !== inserted.length) {
          throw new Error('FEISHU_DOC_WRITE_NOT_VERIFIED');
        }
        let cursor = 0;
        sections = pending.sections.map((section, index) => {
          const size = pending.sectionSizes![index]!;
          if (!Number.isSafeInteger(size) || size < 1) throw new Error('FEISHU_DOC_WRITE_NOT_VERIFIED');
          const ids = inserted.slice(cursor, cursor + size).map((block) => block.id);
          cursor += size;
          return { ...section, blockIds: index === 0 ? [...pending.preexistingIds, ...ids] : ids };
        });
      } else if (!state.markerless) sections = this.sectionIds(written, pending.sections, projectId, artifactId);
      else throw new Error('FEISHU_DOC_PENDING_RECOVERY_CONFLICT');
      state = { ...state, sections, pending: undefined };
      row = this.save(projectId, artifactId, row, state, remoteRevision);
      return { row, state, revision: remoteRevision };
    }
    if (pending.kind === 'insert') {
      if (remoteRevision === pending.baseRevision) {
        if (!sameIds(actual, known) || !inputs.length) throw new Error('FEISHU_DOC_PENDING_RECOVERY_CONFLICT');
        const content = pending.expectedRoots ? inputs[0]!.raw
          : `${inputs[0]!.raw}\n\n${marker(projectId, artifactId, pending.section)}`;
        remoteRevision = await this.insert(docId, pending.baseRevision, pending.token, pending.index, content, signal, pending.expectedRoots, state.mermaidImageOnly);
      } else if (remoteRevision !== pending.baseRevision + 1) throw new Error('FEISHU_DOC_REVISION_CONFLICT');
      const written = await this.roots(docId, remoteRevision, signal);
      const ids = written.map((block) => block.id);
      const extra = ids.length - known.length;
      if (extra < 1 || pending.index < 0 || pending.index > known.length ||
        !sameIds([...ids.slice(0, pending.index), ...ids.slice(pending.index + extra)], known)) {
        throw new Error('FEISHU_DOC_PENDING_RECOVERY_CONFLICT');
      }
      const inserted = written.slice(pending.index, pending.index + extra);
      if (pending.expectedRoots) {
        if (!sameSignatures(inserted, pending.expectedRoots)) throw new Error('FEISHU_DOC_WRITE_NOT_VERIFIED');
      } else if (!state.markerless) {
        if (!inserted.at(-1)?.text.includes(marker(projectId, artifactId, pending.section))) throw new Error('FEISHU_DOC_WRITE_NOT_VERIFIED');
      } else throw new Error('FEISHU_DOC_PENDING_RECOVERY_CONFLICT');
      const newSection: SectionMap = { ...pending.section, blockIds: inserted.map((block) => block.id) };
      if (pending.oldBlockIds.length) {
        const next: DeletePending = { kind: 'delete', targetHash: pending.targetHash, baseRevision: remoteRevision,
          token: stableToken(projectId, artifactId, 'delete', pending.section.anchorKey, String(remoteRevision)),
          anchorKey: pending.section.anchorKey, oldBlockIds: pending.oldBlockIds, newSection, index: pending.index + inserted.length };
        state = { ...state, pending: next };
        row = this.save(projectId, artifactId, row, state, remoteRevision);
        return this.resume(projectId, artifactId, docId, row, state, remoteRevision, [], signal);
      }
      const position = state.sections.findIndex((section) => known.indexOf(section.blockIds[0]!) >= pending.index);
      const sections = [...state.sections];
      sections.splice(position < 0 ? sections.length : position, 0, newSection);
      state = { ...state, sections, pending: undefined };
      row = this.save(projectId, artifactId, row, state, remoteRevision);
      return { row, state, revision: remoteRevision };
    }
    const oldIndex = known.indexOf(pending.oldBlockIds[0]!);
    if (oldIndex < 0 || !sameIds(known.slice(oldIndex, oldIndex + pending.oldBlockIds.length), pending.oldBlockIds)) {
      throw new Error('FEISHU_DOC_SECTION_MAP_CONFLICT');
    }
    const beforeDelete = [...known.slice(0, oldIndex), ...(pending.newSection?.blockIds ?? []), ...known.slice(oldIndex)];
    const afterDelete = [...known.slice(0, oldIndex), ...(pending.newSection?.blockIds ?? []), ...known.slice(oldIndex + pending.oldBlockIds.length)];
    if (remoteRevision === pending.baseRevision) {
      if (!sameIds(actual, beforeDelete) || pending.index !== oldIndex + (pending.newSection?.blockIds.length ?? 0)) {
        throw new Error('FEISHU_DOC_PENDING_RECOVERY_CONFLICT');
      }
      remoteRevision = await this.delete(docId, pending.baseRevision, pending.token, pending.index, pending.oldBlockIds.length, signal);
    } else if (remoteRevision !== pending.baseRevision + 1) throw new Error('FEISHU_DOC_REVISION_CONFLICT');
    if (!sameIds((await this.roots(docId, remoteRevision, signal)).map((block) => block.id), afterDelete)) throw new Error('FEISHU_DOC_PENDING_RECOVERY_CONFLICT');
    const sections = state.sections.filter((section) => section.anchorKey !== pending.anchorKey);
    if (pending.newSection) sections.splice(state.sections.findIndex((section) => section.anchorKey === pending.anchorKey), 0, pending.newSection);
    state = { ...state, sections, pending: undefined };
    row = this.save(projectId, artifactId, row, state, remoteRevision);
    return { row, state, revision: remoteRevision };
  }
  private async resumeImage(projectId: string, artifactId: string, docId: string, row: BindingRow, state: BindingState,
    remoteRevision: number, inputs: SectionInput[], signal?: AbortSignal): Promise<{ row: BindingRow; state: BindingState; revision: number }> {
    signal?.throwIfAborted();
    const pending = state.pending;
    if (!pending || (pending.kind !== 'image_create' && pending.kind !== 'image_upload' && pending.kind !== 'image_patch')) {
      throw new Error('FEISHU_DOC_PENDING_RECOVERY_CONFLICT');
    }
    if (!this.renderer) throw new Error('FEISHU_DOC_MERMAID_RENDERER_UNAVAILABLE');
    const source = inputs.find((section) => section.anchorKey === pending.anchorKey)?.diagrams[pending.diagramIndex];
    if (!source || source.sha256 !== pending.diagramHash) throw new Error('FEISHU_DOC_PENDING_DIFFERENT_TARGET');
    const mapped = state.sections.find((section) => section.anchorKey === pending.anchorKey);
    if (!mapped) throw new Error('FEISHU_DOC_SECTION_MAP_CONFLICT');
    const known = flatIds(state.sections);
    const roots = await this.roots(docId, remoteRevision, signal);
    const actual = roots.map((block) => block.id);
    if (pending.kind === 'image_create') {
      if (remoteRevision === pending.baseRevision) {
        const boundaryMatches = state.markerless
          ? known[pending.index - 1] === mapped.blockIds.at(-1)
          : known[pending.index] === mapped.blockIds.at(-1);
        if (!sameIds(actual, known) || !boundaryMatches) throw new Error('FEISHU_DOC_PENDING_RECOVERY_CONFLICT');
        remoteRevision = await this.createImage(docId, pending.baseRevision, pending.token, pending.index, signal);
      } else if (remoteRevision !== pending.baseRevision + 1) throw new Error('FEISHU_DOC_REVISION_CONFLICT');
      const after = await this.roots(docId, remoteRevision, signal);
      const inserted = after[pending.index];
      if (!inserted || inserted.type !== 27 || inserted.imageToken || after.length !== known.length + 1 ||
        !sameIds([...after.slice(0, pending.index), ...after.slice(pending.index + 1)].map((block) => block.id), known)) {
        throw new Error('FEISHU_DOC_PENDING_RECOVERY_CONFLICT');
      }
      const sections = state.sections.map((section) => section.anchorKey !== pending.anchorKey ? section : {
        ...section, blockIds: state.markerless ? [...section.blockIds, inserted.id]
          : [...section.blockIds.slice(0, -1), inserted.id, section.blockIds.at(-1)!],
      });
      state = { ...state, sections, pending: { kind: 'image_upload', targetHash: pending.targetHash,
        baseRevision: remoteRevision, anchorKey: pending.anchorKey, diagramIndex: pending.diagramIndex,
        diagramHash: pending.diagramHash, blockId: inserted.id } };
      row = this.save(projectId, artifactId, row, state, remoteRevision);
      return this.resumeImage(projectId, artifactId, docId, row, state, remoteRevision, inputs, signal);
    }
    if (pending.kind === 'image_upload') {
      if (remoteRevision !== pending.baseRevision) throw new Error('FEISHU_DOC_REVISION_CONFLICT');
      const image = roots.find((block) => block.id === pending.blockId);
      if (!sameIds(actual, known) || image?.type !== 27 || image.imageToken) throw new Error('FEISHU_DOC_PENDING_RECOVERY_CONFLICT');
      const png = await this.renderDiagram(source, signal);
      let fileToken: string | undefined;
      try {
        signal?.throwIfAborted();
        const uploaded = await this.client.drive.v1.media.uploadAll({ data: { file_name: `crewos-mermaid-${pending.diagramHash.slice(0, 16)}.png`,
          parent_type: 'docx_image', parent_node: pending.blockId, size: png.length, file: png } });
        fileToken = uploaded?.file_token;
      } catch (error) { if (signal?.aborted) signal.throwIfAborted(); throw imageUploadError(error); }
      if (!fileToken) throw new Error('FEISHU_DOC_IMAGE_UPLOAD_TOKEN_MISSING');
      if (await this.revision(docId, signal) !== pending.baseRevision) throw new Error('FEISHU_DOC_REVISION_CONFLICT');
      state = { ...state, pending: { kind: 'image_patch', targetHash: pending.targetHash, baseRevision: pending.baseRevision,
        token: stableToken(projectId, artifactId, 'image_patch', pending.blockId, pending.diagramHash),
        anchorKey: pending.anchorKey, diagramIndex: pending.diagramIndex, diagramHash: pending.diagramHash,
        blockId: pending.blockId, fileToken } };
      row = this.save(projectId, artifactId, row, state);
      return this.resumeImage(projectId, artifactId, docId, row, state, remoteRevision, inputs, signal);
    }
    if (remoteRevision === pending.baseRevision) {
      const image = roots.find((block) => block.id === pending.blockId);
      if (!sameIds(actual, known) || image?.type !== 27 || image.imageToken) throw new Error('FEISHU_DOC_PENDING_RECOVERY_CONFLICT');
      remoteRevision = await this.patchImage(docId, pending.blockId, pending.fileToken, pending.baseRevision, pending.token, signal);
    } else if (remoteRevision !== pending.baseRevision + 1) throw new Error('FEISHU_DOC_REVISION_CONFLICT');
    const after = await this.roots(docId, remoteRevision, signal);
    const image = after.find((block) => block.id === pending.blockId);
    if (!sameIds(after.map((block) => block.id), known) || image?.imageToken !== pending.fileToken ||
      (mapped.diagrams?.length ?? 0) !== pending.diagramIndex) throw new Error('FEISHU_DOC_PENDING_RECOVERY_CONFLICT');
    const sections = state.sections.map((section) => section.anchorKey !== pending.anchorKey ? section : {
      ...section, diagrams: [...(section.diagrams ?? []), { sha256: pending.diagramHash, blockId: pending.blockId }],
    });
    state = { ...state, sections, pending: undefined };
    row = this.save(projectId, artifactId, row, state, remoteRevision);
    return { row, state, revision: remoteRevision };
  }
}
