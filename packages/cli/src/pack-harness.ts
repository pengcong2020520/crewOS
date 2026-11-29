import { loadRoleProfile } from '../../../apps/server/src/agents/role-profile.js';
import type { CrewPack, WorkflowNode } from '../../protocol/src/crew.js';
import { sha256 } from './pack.js';

export interface NodeEvidence {
  nodeId: string;
  roleId: string;
  skillIds: string[];
  wikiPaths: string[];
  contextHash: string;
}

export interface PackHarnessResult {
  version: 1;
  successPath: string[];
  nodes: NodeEvidence[];
  harnessHash: string;
  contexts: Map<string, string>;
}

function digest(value: unknown): string {
  return sha256(Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)));
}

function successors(node: WorkflowNode): string[] {
  return [...new Set([node.next, node.onPass, node.onFailRetry, node.rejectTarget].filter((id): id is string => Boolean(id)))];
}

function successfulNext(node: WorkflowNode): string | undefined {
  return node.type === 'review' ? node.onPass ?? node.next : node.next;
}

// This deterministic harness loads the actual pack and walks its workflow graph.
// It does not claim to execute model tools, Docker, Feishu, or a complete project.
export async function runPackHarness(pack: CrewPack): Promise<PackHarnessResult> {
  const byId = new Map(pack.workflow.nodes.map((node) => [node.id, node]));
  const reachable = new Set<string>();
  const queue = [pack.workflow.entry];
  while (queue.length) {
    const id = queue.shift()!;
    if (reachable.has(id)) continue;
    const node = byId.get(id);
    if (!node) throw new Error(`PACK_HARNESS_NODE_MISSING: ${id}`);
    reachable.add(id);
    for (const next of successors(node)) queue.push(next);
  }
  if (reachable.size !== byId.size) throw new Error('PACK_HARNESS_UNREACHABLE_NODE');

  const done = new Set([...reachable].filter((id) => byId.get(id)?.type === 'done'));
  if (done.size !== 1) throw new Error('PACK_HARNESS_DONE_INVALID');
  const canFinish = new Set(done);
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of reachable) {
      const node = byId.get(id)!;
      if (!canFinish.has(id) && successors(node).some((next) => canFinish.has(next))) {
        canFinish.add(id);
        changed = true;
      }
    }
  }
  if (canFinish.size !== reachable.size) throw new Error('PACK_HARNESS_DEAD_END');

  const successPath: string[] = [];
  const visited = new Set<string>();
  let id: string | undefined = pack.workflow.entry;
  while (id) {
    if (visited.has(id) || successPath.length >= pack.workflow.maxSteps) throw new Error('PACK_HARNESS_SUCCESS_PATH_CYCLE');
    visited.add(id);
    successPath.push(id);
    const node: WorkflowNode = byId.get(id)!;
    if (node.type === 'done') break;
    id = successfulNext(node);
  }
  if (byId.get(successPath.at(-1)!)?.type !== 'done') throw new Error('PACK_HARNESS_SUCCESS_PATH_INCOMPLETE');

  const profiles = new Map(await Promise.all(pack.manifest.roles.map(async (role) => {
    const profile = await loadRoleProfile(pack, role.id);
    if (![profile.identity, profile.soul, profile.instructions].every((part) => part.trim()) ||
      !['wiki/WIKI.md', 'wiki/index.md'].every((wiki) => profile.wiki.some((page) => page.path === wiki && page.content.trim()))) {
      throw new Error(`PACK_HARNESS_ROLE_PROFILE_INCOMPLETE: ${role.id}`);
    }
    return [role.id, profile] as const;
  })));

  const contexts = new Map<string, string>();
  const nodes: NodeEvidence[] = [];
  for (const id of [...reachable].sort()) {
    const node = byId.get(id)!;
    if (node.type !== 'task' && node.type !== 'review') continue;
    const profile = profiles.get(node.role!);
    if (!profile) throw new Error(`PACK_HARNESS_ROLE_MISSING: ${node.role}`);
    const skillIds = [...(node.skills ?? [])].sort();
    const skills = skillIds.map((skillId) => {
      const skill = profile.skills.find((item) => item.id === skillId);
      if (!skill?.content.trim()) throw new Error(`PACK_HARNESS_SKILL_MISSING: ${id}:${skillId}`);
      return skill;
    });
    const context = [
      `CrewOS 团队：${pack.manifest.name} (${pack.manifest.id}@${pack.manifest.version})`,
      `当前节点：${node.id} (${node.type})；角色：${profile.name} (${profile.role.id})`,
      `节点指令：${node.instructions ?? '(无附加指令)'}`,
      `上游产物：${(node.dependsOnArtifacts ?? []).join(', ') || '(无)'}`,
      `应交产物：${(node.outputs ?? []).join(', ') || '(无)'}`,
      `校验器：${(node.validators ?? []).join(', ') || '(无)'}`,
      `成功下一节点：${successfulNext(node) ?? '(无)'}`,
      `## 角色身份\n${profile.identity}`,
      `## 工作立场\n${profile.soul}`,
      `## 操作约定\n${profile.instructions}`,
      ...skills.map((skill) => `## 当前节点技能 ${skill.id}\n${skill.content}`),
      ...profile.wiki.map((page) => `## 角色 Wiki ${page.path}\n${page.content}`),
    ].join('\n\n');
    if (/\{\{|\{%|\{#/.test(context)) throw new Error(`PACK_HARNESS_TEMPLATE_FORBIDDEN: ${id}`);
    contexts.set(id, context);
    nodes.push({ nodeId: id, roleId: profile.role.id, skillIds, wikiPaths: profile.wiki.map((page) => page.path), contextHash: digest(context) });
  }
  if (nodes.length === 0 || nodes.length > 50) throw new Error('PACK_HARNESS_NODE_COUNT_INVALID');
  for (const role of pack.manifest.roles) {
    const assigned = nodes.filter((node) => node.roleId === role.id);
    if (!assigned.length || (role.skills ?? []).some((skill) => !assigned.some((node) => node.skillIds.includes(skill)))) {
      throw new Error(`PACK_HARNESS_ROLE_OR_SKILL_UNCOVERED: ${role.id}`);
    }
  }
  return { version: 1, successPath, nodes, harnessHash: digest({ version: 1, workflow: pack.workflow,
    successPath, nodes }), contexts };
}
