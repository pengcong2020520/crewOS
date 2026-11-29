import { readFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';

export interface ArtifactDefinition { id: string; path: string; syncFeishuDoc?: boolean }
export interface RoleDefinition { id: string; runtime: string; skills?: string[]; readDirs: string[]; writeDirs: string[] }
export interface CrewManifest {
  schemaVersion: number;
  id: string;
  name: string;
  version: string;
  environmentContract: Record<string, unknown>;
  budget: { defaultProjectLimitUsd: number; defaultStepLimitUsd: number; warnThresholdRatio: number };
  roles: RoleDefinition[];
  artifacts: ArtifactDefinition[];
}
export interface WorkflowNode {
  id: string;
  type: 'task' | 'review' | 'human_gate' | 'done';
  role?: string;
  skills?: string[];
  outputs?: string[];
  validators?: string[];
  next?: string;
  onPass?: string;
  onFailRetry?: string;
  rejectTarget?: string;
  dependsOnArtifacts?: string[];
}
export interface WorkflowDefinition { entry: string; coordinator: string; maxSteps: number; nodes: WorkflowNode[] }
export interface CrewPack { dir: string; manifest: CrewManifest; workflow: WorkflowDefinition }

const idPattern = /^[a-z][a-z0-9-]*$/;
function required(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`INVALID_CREW_PACK: ${message}`);
}

export async function loadCrewPack(dir: string): Promise<CrewPack> {
  const [manifestText, workflowText] = await Promise.all([
    readFile(path.join(dir, 'crew.yaml'), 'utf8'),
    readFile(path.join(dir, 'workflow.yaml'), 'utf8'),
  ]);
  const manifest = YAML.parse(manifestText) as CrewManifest;
  const workflow = YAML.parse(workflowText) as WorkflowDefinition;
  required(manifest?.schemaVersion === 1, 'schemaVersion must be 1');
  required(idPattern.test(manifest.id), 'invalid pack id');
  required(manifest.name && manifest.version, 'name/version required');
  required(manifest.environmentContract, 'environmentContract required');
  required(manifest.budget?.defaultProjectLimitUsd > 0 && manifest.budget?.defaultStepLimitUsd > 0, 'positive budget required');
  required(manifest.budget.warnThresholdRatio > 0 && manifest.budget.warnThresholdRatio < 1, 'warn threshold must be between 0 and 1');
  required(Array.isArray(manifest.roles) && manifest.roles.length > 0, 'roles required');
  required(Array.isArray(manifest.artifacts), 'artifacts required');
  required(Array.isArray(workflow?.nodes) && workflow.nodes.length > 0, 'nodes required');
  required(Number.isSafeInteger(workflow.maxSteps) && workflow.maxSteps > 0, 'maxSteps required');

  const roles = new Set<string>();
  for (const role of manifest.roles) {
    required(idPattern.test(role.id) && !roles.has(role.id), `invalid/duplicate role ${role.id}`);
    required(Array.isArray(role.readDirs) && Array.isArray(role.writeDirs), `missing directory contract for ${role.id}`);
    roles.add(role.id);
  }
  required(roles.has(workflow.coordinator), 'coordinator is not a role');
  const artifacts = new Set<string>();
  for (const artifact of manifest.artifacts) {
    required(idPattern.test(artifact.id.replaceAll('_', '-')) && !artifacts.has(artifact.id), `invalid/duplicate artifact ${artifact.id}`);
    required(!path.isAbsolute(artifact.path) && !artifact.path.split(/[\\/]/).includes('..'), `unsafe artifact path ${artifact.path}`);
    artifacts.add(artifact.id);
  }
  const nodes = new Set<string>();
  for (const node of workflow.nodes) {
    required(idPattern.test(node.id.replaceAll('_', '-')) && !nodes.has(node.id), `invalid/duplicate node ${node.id}`);
    required(['task', 'review', 'human_gate', 'done'].includes(node.type), `invalid node type ${node.id}`);
    required(node.type === 'done' || (node.role && roles.has(node.role)), `invalid role on ${node.id}`);
    const role = manifest.roles.find((item) => item.id === node.role);
    for (const skill of node.skills ?? []) required(role?.skills?.includes(skill), `undeclared skill ${skill} on ${node.id}`);
    for (const output of [...(node.outputs ?? []), ...(node.dependsOnArtifacts ?? [])]) {
      required(artifacts.has(output), `unknown artifact ${output} on ${node.id}`);
    }
    nodes.add(node.id);
  }
  required(nodes.has(workflow.entry), 'entry node missing');
  for (const node of workflow.nodes) {
    for (const target of [node.next, node.onPass, node.onFailRetry, node.rejectTarget].filter(Boolean)) {
      required(nodes.has(target!), `unknown target ${target} on ${node.id}`);
    }
  }
  return { dir: path.resolve(dir), manifest, workflow };
}

export function nodeById(pack: CrewPack, id: string): WorkflowNode {
  const node = pack.workflow.nodes.find((item) => item.id === id);
  if (!node) throw new Error(`UNKNOWN_NODE: ${id}`);
  return node;
}
