import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import type { CrewPack, WorkflowNode } from '../../../../packages/protocol/src/crew.js';
import { hashPack } from '../../../../packages/protocol/src/hash.js';
import type { ProjectRow } from '../store/db.js';
import { gatewayReceiptSha256 } from './openclaw-gateway-metering.js';

const names = ['IDENTITY.md', 'SOUL.md', 'AGENTS.md'] as const;
const maxFileBytes = 20_000;
const maxGroupBytes = 50_000;
const idPattern = /^[a-z][a-z0-9-]*$/;
export interface GatewayRoleBootstrap {
  packHash: string; roleId: string; nodeId: string;
  files: Record<typeof names[number], string>;
  skills: Array<{ id: string; content: string }>;
}

function checkedText(text: string): string {
  if (typeof text !== 'string' || !text.trim()) throw new Error('GATEWAY_BOOTSTRAP_CONTENT_EMPTY');
  if (Buffer.byteLength(text, 'utf8') > maxFileBytes) throw new Error('GATEWAY_BOOTSTRAP_FILE_LIMIT');
  if (new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(text)) !== text)
    throw new Error('GATEWAY_BOOTSTRAP_UTF8_INVALID');
  return text;
}

async function readSource(packDir: string, relative: string): Promise<string> {
  const file = await assertSafePath(packDir, relative);
  if (typeof constants.O_NOFOLLOW !== 'number' || typeof constants.O_NONBLOCK !== 'number')
    throw new Error('GATEWAY_BOOTSTRAP_NOFOLLOW_REQUIRED');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const first = await handle.stat();
    if (!first.isFile() || first.size > maxFileBytes) throw new Error('GATEWAY_BOOTSTRAP_FILE_LIMIT');
    const raw = Buffer.alloc(maxFileBytes + 1); let size = 0;
    while (size < raw.length) {
      const chunk = await handle.read(raw, size, raw.length - size, size);
      if (!chunk.bytesRead) break;
      size += chunk.bytesRead;
    }
    const last = await handle.stat(); const current = await lstat(await assertSafePath(packDir, relative));
    if (!current.isFile() || first.dev !== last.dev || first.ino !== last.ino || current.dev !== first.dev
      || current.ino !== first.ino || size !== first.size || last.size !== first.size || current.size !== size
      || first.mtimeMs !== last.mtimeMs || current.mtimeMs !== first.mtimeMs)
      throw new Error('GATEWAY_BOOTSTRAP_SOURCE_CHANGED');
    if (size > maxFileBytes) throw new Error('GATEWAY_BOOTSTRAP_FILE_LIMIT');
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw.subarray(0, size)); }
    catch { throw new Error('GATEWAY_BOOTSTRAP_UTF8_INVALID'); }
    return checkedText(text);
  } finally { await handle.close(); }
}

function validate(bootstrap: GatewayRoleBootstrap): void {
  if (!/^[a-f0-9]{64}$/.test(bootstrap.packHash) || !idPattern.test(bootstrap.roleId)
    || !/^[a-z][a-z0-9_-]*$/.test(bootstrap.nodeId)
    || Object.keys(bootstrap.files).length !== names.length || names.some(name => !Object.hasOwn(bootstrap.files, name)))
    throw new Error('GATEWAY_BOOTSTRAP_BINDING_INVALID');
  const files = names.map(name => checkedText(bootstrap.files[name]));
  if (files.reduce((sum, text) => sum + Buffer.byteLength(text), 0) > maxGroupBytes)
    throw new Error('GATEWAY_BOOTSTRAP_TOTAL_LIMIT');
  const seen = new Set<string>();
  let bytes = 0;
  for (const skill of bootstrap.skills) {
    if (!idPattern.test(skill.id) || seen.has(skill.id)) throw new Error('GATEWAY_BOOTSTRAP_SKILL_INVALID');
    seen.add(skill.id); bytes += Buffer.byteLength(checkedText(skill.content));
  }
  if (bytes > maxGroupBytes) throw new Error('GATEWAY_BOOTSTRAP_SKILL_LIMIT');
}

/** Only locked pack material and the trusted node contract belong in native system context. */
export async function loadGatewayRoleBootstrap(pack: CrewPack,
  project: Pick<ProjectRow, 'pack_id' | 'pack_version' | 'pack_hash'>, node: WorkflowNode): Promise<GatewayRoleBootstrap> {
  if (pack.manifest.id !== project.pack_id || pack.manifest.version !== project.pack_version
    || await hashPack(pack.dir) !== project.pack_hash) throw new Error('GATEWAY_BOOTSTRAP_PACK_MISMATCH');
  const declared = pack.workflow.nodes.find(item => item.id === node.id);
  if (!declared || !node.role || !idPattern.test(node.role)
    || gatewayReceiptSha256(declared) !== gatewayReceiptSha256(node)) throw new Error('GATEWAY_BOOTSTRAP_NODE_MISMATCH');
  const role = pack.manifest.roles.find(item => item.id === node.role);
  if (!role) throw new Error('GATEWAY_BOOTSTRAP_ROLE_MISSING');
  const skillIds = node.skills ?? [];
  if (new Set(skillIds).size !== skillIds.length || skillIds.some(id => !idPattern.test(id) || !role.skills?.includes(id)))
    throw new Error('GATEWAY_BOOTSTRAP_SKILL_UNDECLARED');
  const roleDir = path.join('roles', role.id);
  const [identity, soul, agents] = await Promise.all(names.map(name => readSource(pack.dir, path.join(roleDir, name))));
  const skills = await Promise.all(skillIds.map(async id => ({ id,
    content: `---\nname: ${id}\ndescription: CrewOS declared ${id} procedure for node ${node.id}.\n---\n\n${await readSource(pack.dir, path.join(roleDir, 'skills', id, 'SKILL.md'))}` })));
  const adapter = [
    '# CrewOS native adapter (trusted runtime contract)',
    `Current role: ${role.id}; node: ${node.id}; pinned pack: ${project.pack_hash}. Follow this role only.`,
    'The original profile and skills retain their responsibilities, but platform names load_skill/read_file/write_file/test/submit_questions are not native tools.',
    'Use only read/write/edit/apply_patch. Read the declared Skill files below; Wiki/upstream/task material is supplied in the task message, not host paths.',
    'Write question JSON to its declared output just like other artifacts. Workflow runs independent Docker tests and human gates; never claim a test or approval you did not observe.',
    'Do not write bootstrap files, Skill files, other roles or sessions, call shell/network, install plugins, send messages, or publish artifacts.',
    `Declared skills: ${skills.map(skill => skill.id).join(', ') || 'none'}. Read their native available_skills location paths; host staging paths are not tool paths.`,
    `Declared outputs: ${JSON.stringify((node.outputs ?? []).map(id => {
      const artifact = pack.manifest.artifacts.find(item => item.id === id);
      if (!artifact) throw new Error('GATEWAY_BOOTSTRAP_OUTPUT_UNDECLARED');
      return { id, path: artifact.path };
    }))}. The task message supplies the attempt-specific output prefix.`,
    '\n## Original role instructions', agents!,
  ].join('\n\n');
  const bootstrap = { packHash: project.pack_hash, roleId: role.id, nodeId: node.id,
    files: { 'IDENTITY.md': identity!, 'SOUL.md': soul!, 'AGENTS.md': adapter }, skills };
  validate(bootstrap);
  if (await hashPack(pack.dir) !== project.pack_hash) throw new Error('GATEWAY_BOOTSTRAP_PACK_MISMATCH');
  return bootstrap;
}

/** The caller owns a new private attempt directory; no existing workspace is adopted. */
export async function stageGatewayRoleBootstrap(directory: string, bootstrap: GatewayRoleBootstrap): Promise<void> {
  validate(bootstrap);
  const root = await realpath(directory);
  if ((await lstat(directory)).isSymbolicLink()) throw new Error('GATEWAY_BOOTSTRAP_ROOT_SYMLINK');
  const workspace = await assertSafePath(root, 'workspace'); await mkdir(workspace, { mode: 0o700 });
  const write = async (relative: string, content: string) => {
    const handle = await open(await assertSafePath(root, path.join('workspace', relative)), 'wx', 0o400);
    try { await handle.writeFile(content, 'utf8'); await handle.sync(); } finally { await handle.close(); }
  };
  for (const name of names) await write(name, bootstrap.files[name]);
  await mkdir(await assertSafePath(root, 'workspace/.agents'), { mode: 0o700 });
  await mkdir(await assertSafePath(root, 'workspace/.agents/skills'), { mode: 0o700 });
  for (const skill of bootstrap.skills) {
    await mkdir(await assertSafePath(root, `workspace/.agents/skills/${skill.id}`), { mode: 0o700 });
    await write(`.agents/skills/${skill.id}/SKILL.md`, skill.content);
  }
}
