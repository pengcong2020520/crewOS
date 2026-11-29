import { createHash } from 'node:crypto';
import { Client, Domain } from '@larksuiteoapi/node-sdk';
import type { DeliveryDocSink } from '../engine/workflow.js';
import type { CrewDb, ProjectRow } from '../store/db.js';

interface BindingRow { feishu_doc_id: string; last_doc_rev_id: number; last_synced_ver: number; section_map_json: string }
interface BindingState { shared?: boolean; lastHash?: string }

async function safeCall<T extends { code?: number; msg?: string }>(operation: string, call: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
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
function stableToken(projectId: string, hash: string): string {
  const bytes = createHash('sha256').update(`${projectId}:${hash}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export class FeishuDocSink implements DeliveryDocSink {
  readonly client: Client;
  constructor(readonly db: CrewDb, appId: string, appSecret: string, domain: 'feishu' | 'lark' = 'feishu', client?: Client) {
    const quiet = { error() {}, warn() {}, info() {}, debug() {}, trace() {} };
    this.client = client ?? new Client({ appId, appSecret, domain: domain === 'feishu' ? Domain.Feishu : Domain.Lark, logger: quiet });
  }

  async sync(project: ProjectRow, artifactId: string, markdown: string, contentHash: string,
    signal?: AbortSignal): Promise<{ docId: string; url: string; revision: number }> {
    signal?.throwIfAborted();
    if (artifactId !== 'delivery_handbook' || !markdown.trim() || markdown.length > 60_000) throw new Error('FEISHU_DOC_INPUT_INVALID');
    const select = this.db.raw.prepare('SELECT feishu_doc_id,last_doc_rev_id,last_synced_ver,section_map_json FROM feishu_doc_bindings WHERE project_id=? AND artifact_id=?');
    let binding = select.get(project.id, artifactId) as unknown as BindingRow | undefined;
    if (!binding) {
      const created = await safeCall('CREATE', () => this.client.docx.v1.document.create({ data: { title: `CrewOS · ${project.title.slice(0, 60)} · ${project.id.slice(0, 8)}` } }), signal);
      const document = created.data?.document;
      if (!document?.document_id) throw new Error('FEISHU_DOC_ID_MISSING');
      const revision = document.revision_id ?? 1;
      this.db.raw.prepare(`INSERT INTO feishu_doc_bindings
        (project_id,artifact_id,feishu_doc_id,last_doc_rev_id,section_map_json) VALUES (?,?,?,?,?)`)
        .run(project.id, artifactId, document.document_id, revision, JSON.stringify({ shared: false }));
      binding = select.get(project.id, artifactId) as unknown as BindingRow;
    }
    const docId = binding.feishu_doc_id;
    const url = `https://${project.feishu_domain === 'lark' ? 'larksuite.com' : 'feishu.cn'}/docx/${docId}`;
    let state = JSON.parse(binding.section_map_json) as BindingState;
    if (!state.shared) {
      await safeCall('SHARE', () => this.client.drive.v1.permissionMember.batchCreate({ path: { token: docId }, params: { type: 'docx', need_notification: false },
        data: { members: [{ member_type: 'openchat', member_id: project.feishu_chat_id, type: 'chat', perm: 'edit' }] } }), signal);
      state = { ...state, shared: true };
      this.db.raw.prepare('UPDATE feishu_doc_bindings SET section_map_json=? WHERE project_id=? AND artifact_id=?')
        .run(JSON.stringify(state), project.id, artifactId);
    }
    const marker = `CrewOS-Sync:${project.id}:${contentHash}`;
    const remote = await safeCall('GET', () => this.client.docx.v1.document.get({ path: { document_id: docId } }), signal);
    const revision = remote.data?.document?.revision_id;
    if (revision === undefined) throw new Error('FEISHU_DOC_REVISION_MISSING');
    const raw = await safeCall('RAW', () => this.client.docx.v1.document.rawContent({ path: { document_id: docId } }), signal);
    if (raw.data?.content?.includes(marker)) {
      this.db.raw.prepare('UPDATE feishu_doc_bindings SET last_doc_rev_id=?,section_map_json=? WHERE project_id=? AND artifact_id=?')
        .run(revision, JSON.stringify({ shared: true, lastHash: contentHash }), project.id, artifactId);
      return { docId, url, revision };
    }
    if (revision !== binding.last_doc_rev_id) throw new Error('FEISHU_DOC_REVISION_CONFLICT');
    if (binding.last_synced_ver > 0) throw new Error('FEISHU_DOC_UPDATE_UNSUPPORTED');
    const converted = await safeCall('CONVERT', () => this.client.docx.v1.document.convert({ data: { content_type: 'markdown', content: `${markdown}\n\n${marker}` } }), signal);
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
    type CreateData = NonNullable<Parameters<Client['docx']['v1']['documentBlockDescendant']['create']>[0]>['data'];
    const data = { children_id: roots, descendants, index: -1 } as CreateData;
    await safeCall('INSERT', () => this.client.docx.v1.documentBlockDescendant.create({ path: { document_id: docId, block_id: docId },
      params: { document_revision_id: revision, client_token: stableToken(project.id, contentHash) }, data }), signal);
    const verified = await safeCall('VERIFY', () => this.client.docx.v1.document.rawContent({ path: { document_id: docId } }), signal);
    if (!verified.data?.content?.includes(marker)) throw new Error('FEISHU_DOC_WRITE_NOT_VERIFIED');
    const latest = await safeCall('GET_AFTER_WRITE', () => this.client.docx.v1.document.get({ path: { document_id: docId } }), signal);
    const nextRevision = latest.data?.document?.revision_id;
    if (nextRevision === undefined) throw new Error('FEISHU_DOC_REVISION_MISSING');
    this.db.raw.prepare('UPDATE feishu_doc_bindings SET last_doc_rev_id=?,last_synced_ver=last_synced_ver+1,section_map_json=? WHERE project_id=? AND artifact_id=?')
      .run(nextRevision, JSON.stringify({ shared: true, lastHash: contentHash }), project.id, artifactId);
    return { docId, url, revision: nextRevision };
  }
}
