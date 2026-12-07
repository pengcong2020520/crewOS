import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { assertSafePath } from './access.js';

const id = /^[a-z][a-z0-9-]*$/;
const roleAsset = /^roles\/[a-z][a-z0-9-]*\/(?:IDENTITY\.md|SOUL\.md|AGENTS\.md|skills\/[a-z][a-z0-9-]*\/(?:SKILL\.md|references\/[a-z0-9][a-z0-9-]*\.md)|wiki\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.md|avatars\/[a-zA-Z0-9_-]+\.(?:png|svg))$/;
const evalAsset = /^evals\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.ya?ml$/;

// This is the shared write gate for local tooling and the future admin bot.
// It intentionally validates paths, not arbitrary commands or executable code.
export async function assertOntologyOnlyMutation(repoRoot: string, packId: string, relativePath: string): Promise<string> {
  if (!id.test(packId)) throw new Error(`INVALID_PACK_ID: ${packId}`);
  const rel = relativePath.replaceAll('\\', '/');
  if (rel !== 'crew.yaml' && rel !== 'workflow.yaml' && !roleAsset.test(rel) && !evalAsset.test(rel)) {
    throw new Error(`ONTOLOGY_FENCE_DENIED: ${relativePath}`);
  }
  const root = await realpath(repoRoot);
  const crews = path.join(root, 'crews');
  const pack = path.join(crews, packId);
  if ((await lstat(crews)).isSymbolicLink() || (await lstat(pack)).isSymbolicLink()) throw new Error('ONTOLOGY_FENCE_SYMLINK_ROOT');
  if (path.dirname(pack) !== crews) throw new Error('ONTOLOGY_FENCE_DENIED');
  return assertSafePath(pack, rel);
}
