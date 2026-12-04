import { createHash } from 'node:crypto';
import type { CrewPack } from '../../../../packages/protocol/src/crew.js';
import type { CrewDb } from '../store/db.js';
import { compileRoleWikiFromPack, searchRoleWiki } from '../memory/agent-wiki.js';

interface WikiInput {
  pack: CrewPack; packHash: string; roleId: string; projectId: string;
  query: string; maxBytes: number; signal: AbortSignal;
}

function queryText(value: string): string {
  let result = '';
  for (const char of value.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim()) {
    if (Buffer.byteLength(result + char, 'utf8') > 256) break;
    result += char;
  }
  return result;
}

/** Retrieves only from the role in this project's immutable, authorized pack. */
export function createExternalRoleWiki(db: CrewDb) {
  return async (input: WikiInput) => {
    input.signal.throwIfAborted();
    const project = db.getProject(input.projectId);
    if (!project || project.pack_hash !== input.packHash || project.pack_id !== input.pack.manifest.id
      || project.pack_version !== input.pack.manifest.version) throw new Error('WIKI_PROJECT_SCOPE_MISMATCH');
    if (!Number.isSafeInteger(input.maxBytes) || input.maxBytes < 1 || input.maxBytes > 12_000) {
      throw new Error('WIKI_CONTEXT_LIMIT_INVALID');
    }
    const query = queryText(input.query);
    const index = await compileRoleWikiFromPack(input.pack, input.roleId, input.packHash);
    const found = query ? searchRoleWiki(index, query, 5) : { found: false, indexDigest: index.indexDigest, hits: [] };
    let bytes = 0;
    const hits = found.hits.filter(hit => {
      const size = Buffer.byteLength(hit.path, 'utf8') + Buffer.byteLength(hit.excerpt, 'utf8');
      if (bytes + size > input.maxBytes) return false;
      bytes += size;
      return true;
    });
    input.signal.throwIfAborted();
    // Keep citations and hashes, never the raw demand, Wiki body or full prompt.
    db.emitEvent(input.projectId, 'external_wiki_retrieval', {
      roleId: input.roleId, packId: index.packId, version: index.version, packHash: index.packHash,
      indexDigest: index.indexDigest, querySha256: createHash('sha256').update(query).digest('hex'),
      found: hits.length > 0, hits: hits.map(({ refId, path, lineStart, lineEnd, pageSha256, chunkSha256 }) =>
        ({ refId, path, lineStart, lineEnd, pageSha256, chunkSha256 })),
    });
    return { packHash: input.packHash, roleId: input.roleId,
      snippets: hits.map(hit => ({ path: hit.path, text: hit.excerpt, sourceSha256: hit.pageSha256,
        refId: hit.refId, lineStart: hit.lineStart, lineEnd: hit.lineEnd, chunkSha256: hit.chunkSha256,
        excerptSha256:createHash('sha256').update(hit.excerpt).digest('hex') })) };
  };
}
