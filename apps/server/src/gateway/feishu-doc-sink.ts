import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client, Domain } from '@larksuiteoapi/node-sdk';
import type { DeliveryDocSink } from '../engine/workflow.js';
import type { CrewDb, ProjectRow } from '../store/db.js';

interface BindingRow { feishu_doc_id: string; last_doc_rev_id: number; last_synced_ver: number; section_map_json: string }
interface SectionInput { anchorKey: string; sha256: string; raw: string }
interface SectionMap { anchorKey: string; sha256: string; blockIds: string[] }
interface InitialPending { kind: 'initial'; targetHash: string; baseRevision: number; token: string; preexistingIds: string[]; sections: Array<Pick<SectionInput, 'anchorKey' | 'sha256'>> }
interface InsertPending { kind: 'insert'; targetHash: string; baseRevision: number; token: string; section: Pick<SectionInput, 'anchorKey' | 'sha256'>; index: number; oldBlockIds: string[] }
interface DeletePending { kind: 'delete'; targetHash: string; baseRevision: number; token: string; anchorKey: string; oldBlockIds: string[]; newSection?: SectionMap; index: number }
type Pending = InitialPending | InsertPending | DeletePending;
interface BindingState { version: 2; shared: boolean; lastHash?: string; sections: SectionMap[]; pending?: Pending }
interface LegacyState { shared?: boolean; lastHash?: string }
interface RootBlock { id: string; type: number; text: string }

type DescendantData = NonNullable<Parameters<Client['docx']['v1']['documentBlockDescendant']['create']>[0]>['data'];

async function safeCall<T extends { code?: number; msg?: string }>(operation: string, call: () => Promise<T>): Promise<T> {
  try {
    const result = await call();
    if (result.code !== 0) throw new Error(`FEISHU_DOC_${operation}_${result.code ?? 'UNKNOWN'}`);
    return result;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('FEISHU_DOC_')) throw error;
    const response = error && typeof error === 'object' && 'response' in error ? error.response : undefined;
    const body = response && typeof response === 'object' && 'data' in response ? response.data : undefined;
    const code = body && typeof body === 'object' && 'code' in body ? body.code : 'UNKNOWN';
    throw new Error(`FEISHU_DOC_${operation}_${typeof code === 'number' ? code : 'UNKNOWN'}`);
  }
}
function hash(value: string): string { return createHash('sha256').update(value).digest('hex'); }
function stableToken(...parts: string[]): string {
  const bytes = createHash('sha256').update(parts.join(':')).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function splitSections(markdown: string): SectionInput[] {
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
    return { anchorKey, sha256: hash(raw), raw };
  });
}
function marker(projectId: string, artifactId: string, section: Pick<SectionInput, 'anchorKey' | 'sha256'>): string {
  return `CrewOS-Section:${projectId}:${artifactId}:${section.anchorKey}:${section.sha256}`;
}
function textOfBlock(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const block = value as Record<string, unknown>;
  for (const [key, property] of Object.entries(block)) {
    if (key !== 'text' && !/^heading[1-9]$/.test(key) && key !== 'code') continue;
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
function sameIds(actual: string[], expected: string[]): boolean {
  return actual.length === expected.length && actual.every((id, index) => id === expected[index]);
}
function flatIds(sections: SectionMap[]): string[] { return sections.flatMap((section) => section.blockIds); }
function isV2(value: LegacyState | BindingState): value is BindingState {
  return !!value && typeof value === 'object' && (value as BindingState).version === 2 && Array.isArray((value as BindingState).sections);
}
function assertSectionMap(state: BindingState): void {
  if (state.sections.some((section) => typeof section.anchorKey !== 'string' || !/^[0-9a-f]{16}-[1-9]\d*$/.test(section.anchorKey) ||
    typeof section.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(section.sha256) ||
    !Array.isArray(section.blockIds) || !section.blockIds.length || section.blockIds.some((id) => typeof id !== 'string' || !id))) {
    throw new Error('FEISHU_DOC_SECTION_MAP_INVALID');
  }
  const ids = flatIds(state.sections);
  if (new Set(ids).size !== ids.length) throw new Error('FEISHU_DOC_SECTION_MAP_INVALID');
  if (new Set(state.sections.map((section) => section.anchorKey)).size !== state.sections.length) throw new Error('FEISHU_DOC_SECTION_MAP_INVALID');
}

export class FeishuDocSink implements DeliveryDocSink {
  readonly client: Client;
  private readonly locks = new Map<string, Promise<unknown>>();
  private nextReadAt = 0;
  private nextEditAt = 0;
  private readonly throttleEnabled: boolean;
  constructor(readonly db: CrewDb, appId: string, appSecret: string, domain: 'feishu' | 'lark' = 'feishu', client?: Client) {
    const quiet = { error() {}, warn() {}, info() {}, debug() {}, trace() {} };
    this.client = client ?? new Client({ appId, appSecret, domain: domain === 'feishu' ? Domain.Feishu : Domain.Lark, logger: quiet });
    this.throttleEnabled = !client;
  }

  private async reserveSlot(kind: 'read' | 'edit'): Promise<void> {
    if (!this.throttleEnabled) return;
    const now = Date.now();
    const scheduled = kind === 'read' ? this.nextReadAt : this.nextEditAt;
    const start = Math.max(now, scheduled);
    if (kind === 'read') this.nextReadAt = start + 220;
    else this.nextEditAt = start + 370;
    if (start > now) await sleep(start - now);
  }

  async sync(project: ProjectRow, artifactId: string, markdown: string, contentHash: string): Promise<{ docId: string; url: string; revision: number }> {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(artifactId) || !markdown.trim() || markdown.length > 60_000 ||
      markdown.includes('CrewOS-Section:') || hash(markdown) !== contentHash) {
      throw new Error('FEISHU_DOC_INPUT_INVALID');
    }
    const key = `${project.id}:${artifactId}`;
    const prior = this.locks.get(key) ?? Promise.resolve();
    const current = prior.catch(() => {}).then(() => this.syncUnlocked(project, artifactId, markdown, contentHash));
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
  private async revision(docId: string): Promise<number> {
    await this.reserveSlot('read');
    const remote = await safeCall('GET', () => this.client.docx.v1.document.get({ path: { document_id: docId } }));
    const revision = remote.data?.document?.revision_id;
    if (revision === undefined) throw new Error('FEISHU_DOC_REVISION_MISSING');
    return revision;
  }
  private async roots(docId: string, revision: number): Promise<RootBlock[]> {
    const items: RootBlock[] = [];
    let pageToken: string | undefined;
    const seen = new Set<string>();
    do {
      await this.reserveSlot('read');
      const response = await safeCall('LIST_BLOCKS', () => this.client.docx.v1.documentBlockChildren.get({
        path: { document_id: docId, block_id: docId }, params: { document_revision_id: revision, page_size: 500, page_token: pageToken },
      }));
      for (const block of response.data?.items ?? []) {
        if (!block.block_id || seen.has(block.block_id)) throw new Error('FEISHU_DOC_BLOCK_TREE_INVALID');
        seen.add(block.block_id);
        items.push({ id: block.block_id, type: block.block_type, text: textOfBlock(block) });
      }
      if (!response.data?.has_more) break;
      if (!response.data.page_token || response.data.page_token === pageToken) throw new Error('FEISHU_DOC_BLOCK_PAGE_INVALID');
      pageToken = response.data.page_token;
    } while (true);
    return items;
  }
  private async convert(markdown: string): Promise<DescendantData> {
    const converted = await safeCall('CONVERT', () => this.client.docx.v1.document.convert({ data: { content_type: 'markdown', content: markdown } }));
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
  private async insert(docId: string, baseRevision: number, token: string, index: number, markdown: string): Promise<number> {
    const data = await this.convert(markdown);
    data.index = index;
    await this.reserveSlot('edit');
    const response = await safeCall('INSERT', () => this.client.docx.v1.documentBlockDescendant.create({
      path: { document_id: docId, block_id: docId }, params: { document_revision_id: baseRevision, client_token: token }, data,
    }));
    const next = await this.revision(docId);
    if (next !== baseRevision + 1 || (response.data?.document_revision_id !== undefined && response.data.document_revision_id !== next)) {
      throw new Error('FEISHU_DOC_REVISION_CONFLICT');
    }
    return next;
  }
  private async delete(docId: string, baseRevision: number, token: string, index: number, count: number): Promise<number> {
    await this.reserveSlot('edit');
    const response = await safeCall('DELETE', () => this.client.docx.v1.documentBlockChildren.batchDelete({
      path: { document_id: docId, block_id: docId }, params: { document_revision_id: baseRevision, client_token: token },
      data: { start_index: index, end_index: index + count },
    }));
    const next = await this.revision(docId);
    if (next !== baseRevision + 1 || (response.data?.document_revision_id !== undefined && response.data.document_revision_id !== next)) {
      throw new Error('FEISHU_DOC_REVISION_CONFLICT');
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
  private async syncUnlocked(project: ProjectRow, artifactId: string, markdown: string, contentHash: string): Promise<{ docId: string; url: string; revision: number }> {
    const desired = splitSections(markdown);
    if (!desired.length) throw new Error('FEISHU_DOC_INPUT_INVALID');
    let row = this.load(project.id, artifactId);
    if (!row) {
      const created = await safeCall('CREATE', () => this.client.docx.v1.document.create({ data: { title: `CrewOS · ${project.title.slice(0, 60)} · ${project.id.slice(0, 8)}` } }));
      const document = created.data?.document;
      if (!document?.document_id) throw new Error('FEISHU_DOC_ID_MISSING');
      const revision = document.revision_id ?? 1;
      const state: BindingState = { version: 2, shared: false, sections: [] };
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
        data: { members: [{ member_type: 'openchat', member_id: project.feishu_chat_id, type: 'chat', perm: 'edit' }] } }));
      parsed = { ...parsed, shared: true };
      row = this.save(project.id, artifactId, row, parsed);
    }
    let remoteRevision = await this.revision(docId);
    let state: BindingState;
    if (!isV2(parsed)) {
      if (row.last_synced_ver === 0 && !parsed.lastHash) {
        if (remoteRevision === row.last_doc_rev_id + 1) {
          const raw = await safeCall('RAW', () => this.client.docx.v1.document.rawContent({ path: { document_id: docId } }));
          if (!raw.data?.content?.includes(`CrewOS-Sync:${project.id}:${contentHash}`)) throw new Error('FEISHU_DOC_REVISION_CONFLICT');
          row = this.save(project.id, artifactId, row, { ...parsed, lastHash: contentHash }, remoteRevision, true);
          return { docId, url, revision: remoteRevision };
        }
        if (remoteRevision !== row.last_doc_rev_id) throw new Error('FEISHU_DOC_REVISION_CONFLICT');
        state = { version: 2, shared: !!parsed.shared, sections: [] };
        row = this.save(project.id, artifactId, row, state);
      } else {
        if (parsed.lastHash !== contentHash) throw new Error('FEISHU_DOC_LEGACY_MAP_REQUIRED');
        const raw = await safeCall('RAW', () => this.client.docx.v1.document.rawContent({ path: { document_id: docId } }));
        if (!raw.data?.content?.includes(`CrewOS-Sync:${project.id}:${contentHash}`) || remoteRevision > row.last_doc_rev_id + 1) {
          throw new Error('FEISHU_DOC_REVISION_CONFLICT');
        }
        if (remoteRevision !== row.last_doc_rev_id) row = this.save(project.id, artifactId, row, parsed, remoteRevision);
        return { docId, url, revision: remoteRevision };
      }
    } else state = parsed;
    assertSectionMap(state);
    if (state.pending) {
      if (state.pending.targetHash !== contentHash) throw new Error('FEISHU_DOC_PENDING_DIFFERENT_TARGET');
      const inputs = state.pending.kind === 'insert'
        ? desired.filter((section) => section.anchorKey === (state.pending as InsertPending).section.anchorKey)
        : desired;
      ({ row, state, revision: remoteRevision } = await this.resume(project.id, artifactId, docId, row, state, remoteRevision, inputs));
    } else if (remoteRevision !== row.last_doc_rev_id) throw new Error('FEISHU_DOC_REVISION_CONFLICT');
    if (state.lastHash === contentHash) return { docId, url, revision: remoteRevision };
    if (!state.sections.length && row.last_synced_ver === 0) {
      const preexisting = await this.roots(docId, remoteRevision);
      if (preexisting.some((block) => block.type !== 2 || block.text.trim())) throw new Error('FEISHU_DOC_INITIAL_BLOCKS_UNEXPECTED');
      const pending: InitialPending = { kind: 'initial', targetHash: contentHash, baseRevision: remoteRevision,
        token: stableToken(project.id, artifactId, 'initial', contentHash), preexistingIds: preexisting.map((block) => block.id),
        sections: desired.map(({ anchorKey, sha256 }) => ({ anchorKey, sha256 })) };
      state = { ...state, pending };
      row = this.save(project.id, artifactId, row, state);
      ({ row, state, revision: remoteRevision } = await this.resume(project.id, artifactId, docId, row, state, remoteRevision, desired));
    } else {
      const oldCommon = state.sections.filter((section) => desired.some((next) => next.anchorKey === section.anchorKey)).map((section) => section.anchorKey);
      const nextCommon = desired.filter((section) => state.sections.some((old) => old.anchorKey === section.anchorKey)).map((section) => section.anchorKey);
      if (!sameIds(oldCommon, nextCommon)) throw new Error('FEISHU_DOC_SECTION_ORDER_CONFLICT');
      for (const section of desired) {
        const old = state.sections.find((item) => item.anchorKey === section.anchorKey);
        if (old?.sha256 === section.sha256) continue;
        const roots = await this.roots(docId, remoteRevision);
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
          section: { anchorKey: section.anchorKey, sha256: section.sha256 }, index, oldBlockIds: old?.blockIds ?? [] };
        state = { ...state, pending };
        row = this.save(project.id, artifactId, row, state);
        ({ row, state, revision: remoteRevision } = await this.resume(project.id, artifactId, docId, row, state, remoteRevision, [section]));
      }
      for (const old of [...state.sections]) {
        if (desired.some((section) => section.anchorKey === old.anchorKey)) continue;
        const roots = await this.roots(docId, remoteRevision);
        const knownIds = flatIds(state.sections);
        if (!sameIds(roots.map((item) => item.id), knownIds)) throw new Error('FEISHU_DOC_SECTION_MAP_CONFLICT');
        const index = knownIds.indexOf(old.blockIds[0]!);
        const pending: DeletePending = { kind: 'delete', targetHash: contentHash, baseRevision: remoteRevision,
          token: stableToken(project.id, artifactId, 'delete', old.anchorKey, String(remoteRevision)),
          anchorKey: old.anchorKey, oldBlockIds: old.blockIds, index };
        state = { ...state, pending };
        row = this.save(project.id, artifactId, row, state);
        ({ row, state, revision: remoteRevision } = await this.resume(project.id, artifactId, docId, row, state, remoteRevision));
      }
    }
    if (!sameIds(state.sections.map((section) => section.anchorKey), desired.map((section) => section.anchorKey)) ||
      state.sections.some((section, index) => section.sha256 !== desired[index]!.sha256)) throw new Error('FEISHU_DOC_SECTION_MAP_CONFLICT');
    if (!sameIds((await this.roots(docId, remoteRevision)).map((block) => block.id), flatIds(state.sections))) throw new Error('FEISHU_DOC_SECTION_MAP_CONFLICT');
    state = { ...state, lastHash: contentHash };
    row = this.save(project.id, artifactId, row, state, remoteRevision, true);
    return { docId, url, revision: row.last_doc_rev_id };
  }
  private async resume(projectId: string, artifactId: string, docId: string, row: BindingRow, state: BindingState,
    remoteRevision: number, inputs: SectionInput[] = []): Promise<{ row: BindingRow; state: BindingState; revision: number }> {
    const pending = state.pending;
    if (!pending) return { row, state, revision: remoteRevision };
    const roots = await this.roots(docId, remoteRevision);
    const actual = roots.map((block) => block.id);
    const known = flatIds(state.sections);
    if (pending.kind === 'initial') {
      if (remoteRevision === pending.baseRevision) {
        if (!sameIds(actual, pending.preexistingIds) || !inputs.length) throw new Error('FEISHU_DOC_PENDING_RECOVERY_CONFLICT');
        const content = inputs.map((section) => `${section.raw}\n\n${marker(projectId, artifactId, section)}`).join('\n\n');
        remoteRevision = await this.insert(docId, pending.baseRevision, pending.token, -1, content);
      } else if (remoteRevision !== pending.baseRevision + 1) throw new Error('FEISHU_DOC_REVISION_CONFLICT');
      const written = await this.roots(docId, remoteRevision);
      if (!sameIds(written.slice(0, pending.preexistingIds.length).map((block) => block.id), pending.preexistingIds)) {
        throw new Error('FEISHU_DOC_PENDING_RECOVERY_CONFLICT');
      }
      const sections = this.sectionIds(written, pending.sections, projectId, artifactId);
      state = { ...state, sections, pending: undefined };
      row = this.save(projectId, artifactId, row, state, remoteRevision);
      return { row, state, revision: remoteRevision };
    }
    if (pending.kind === 'insert') {
      if (remoteRevision === pending.baseRevision) {
        if (!sameIds(actual, known) || !inputs.length) throw new Error('FEISHU_DOC_PENDING_RECOVERY_CONFLICT');
        const content = `${inputs[0]!.raw}\n\n${marker(projectId, artifactId, pending.section)}`;
        remoteRevision = await this.insert(docId, pending.baseRevision, pending.token, pending.index, content);
      } else if (remoteRevision !== pending.baseRevision + 1) throw new Error('FEISHU_DOC_REVISION_CONFLICT');
      const written = await this.roots(docId, remoteRevision);
      const ids = written.map((block) => block.id);
      const extra = ids.length - known.length;
      if (extra < 1 || pending.index < 0 || pending.index > known.length ||
        !sameIds([...ids.slice(0, pending.index), ...ids.slice(pending.index + extra)], known)) {
        throw new Error('FEISHU_DOC_PENDING_RECOVERY_CONFLICT');
      }
      const inserted = written.slice(pending.index, pending.index + extra);
      if (!inserted.at(-1)?.text.includes(marker(projectId, artifactId, pending.section))) throw new Error('FEISHU_DOC_WRITE_NOT_VERIFIED');
      const newSection: SectionMap = { ...pending.section, blockIds: inserted.map((block) => block.id) };
      if (pending.oldBlockIds.length) {
        const next: DeletePending = { kind: 'delete', targetHash: pending.targetHash, baseRevision: remoteRevision,
          token: stableToken(projectId, artifactId, 'delete', pending.section.anchorKey, String(remoteRevision)),
          anchorKey: pending.section.anchorKey, oldBlockIds: pending.oldBlockIds, newSection, index: pending.index + inserted.length };
        state = { ...state, pending: next };
        row = this.save(projectId, artifactId, row, state, remoteRevision);
        return this.resume(projectId, artifactId, docId, row, state, remoteRevision);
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
      remoteRevision = await this.delete(docId, pending.baseRevision, pending.token, pending.index, pending.oldBlockIds.length);
    } else if (remoteRevision !== pending.baseRevision + 1) throw new Error('FEISHU_DOC_REVISION_CONFLICT');
    if (!sameIds((await this.roots(docId, remoteRevision)).map((block) => block.id), afterDelete)) throw new Error('FEISHU_DOC_PENDING_RECOVERY_CONFLICT');
    const sections = state.sections.filter((section) => section.anchorKey !== pending.anchorKey);
    if (pending.newSection) sections.splice(state.sections.findIndex((section) => section.anchorKey === pending.anchorKey), 0, pending.newSection);
    state = { ...state, sections, pending: undefined };
    row = this.save(projectId, artifactId, row, state, remoteRevision);
    return { row, state, revision: remoteRevision };
  }
}
