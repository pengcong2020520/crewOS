import { readFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';

export interface ArtifactDefinition { id: string; path: string; syncFeishuDoc?: boolean }
export interface RoleDefinition { id: string; runtime: string; skills?: string[]; readDirs: string[]; writeDirs: string[]; visionAccess?: boolean }
export interface CrewManifest {
  schemaVersion: number;
  id: string;
  name: string;
  version: string;
  executionMode?: 'active' | 'reference-only';
  environmentContract: Record<string, unknown>;
  budget: { defaultProjectLimitUsd: number; defaultStepLimitUsd: number; warnThresholdRatio: number };
  roles: RoleDefinition[];
  artifacts: ArtifactDefinition[];
}
export interface WorkflowNode {
  id: string;
  label?: string;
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
  instructions?: string;
  validatorConfig?: Record<string, ValidatorConfig>;
  releaseEvidence?: ReleaseEvidence;
  maxAutoRetries?: number;
  agentLimits?: { maxRounds?: number; maxToolCalls?: number; maxDurationMs?: number; maxCostUsd?: number };
}
export interface ValidatorConfig {
  artifactId?: string;
  sourceArtifacts?: string[];
  sourceNodeId?: string;
  minTests?: number;
  testCommand?: string[];
}
export interface ReleaseEvidence {
  sourceNodeId: string;
  sourceArtifacts: string[];
  auditNodeId: string;
  auditArtifactId: string;
  documentArtifactId: string;
}
export interface WorkflowDefinition { entry: string; coordinator: string; maxSteps: number; nodes: WorkflowNode[] }
export interface CrewPack { dir: string; manifest: CrewManifest; workflow: WorkflowDefinition }

const idPattern = /^[a-z][a-z0-9-]*$/;
const validatorNames = new Set([
  'non_empty_outputs', 'max_three_clarify_questions', 'contains_zod_or_json_schema',
  'contains_mermaid_block', 'no_todo_or_mock_hardcode', 'sandbox_unit_tests_exit_zero',
  'auditor_verified_real_files', 'audit_verdict_pass', 'valid_source_ledger_refs',
  'valid_edit_plan', 'valid_self_media_package',
]);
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
  validateCrewDefinition(manifest, workflow);
  return { dir: path.resolve(dir), manifest, workflow };
}

function grants(dirs: string[], relativePath: string): boolean {
  return dirs.some((dir) => {
    const normalized = dir.replaceAll('\\', '/').replace(/^artifacts\//, '').replace(/\/$/, '');
    return relativePath === normalized || relativePath.startsWith(`${normalized}/`);
  });
}

export function validateCrewDefinition(manifest: CrewManifest, workflow: WorkflowDefinition): void {
  required(manifest?.schemaVersion === 1, 'schemaVersion must be 1');
  required(idPattern.test(manifest.id), 'invalid pack id');
  required(manifest.name && manifest.version, 'name/version required');
  required(!manifest.executionMode || ['active', 'reference-only'].includes(manifest.executionMode), 'invalid executionMode');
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
    required(role.visionAccess === undefined || typeof role.visionAccess === 'boolean', `invalid visionAccess for ${role.id}`);
    required(typeof role.runtime === 'string' && /^(?:harness|pi|codex)$/.test(role.runtime), `invalid runtime for ${role.id}`);
    roles.add(role.id);
  }
  required(roles.has(workflow.coordinator), 'coordinator is not a role');
  const artifacts = new Set<string>();
  const definitions = new Map<string, ArtifactDefinition>();
  for (const artifact of manifest.artifacts) {
    required(idPattern.test(artifact.id.replaceAll('_', '-')) && !artifacts.has(artifact.id), `invalid/duplicate artifact ${artifact.id}`);
    required(!path.isAbsolute(artifact.path) && !artifact.path.split(/[\\/]/).includes('..'), `unsafe artifact path ${artifact.path}`);
    artifacts.add(artifact.id);
    definitions.set(artifact.id, artifact);
  }
  const nodes = new Set<string>();
  for (const node of workflow.nodes) {
    required(idPattern.test(node.id.replaceAll('_', '-')) && !nodes.has(node.id), `invalid/duplicate node ${node.id}`);
    required(['task', 'review', 'human_gate', 'done'].includes(node.type), `invalid node type ${node.id}`);
    if (node.label !== undefined) required(typeof node.label === 'string' && node.label.trim().length > 0
      && node.label.length <= 60 && !/[\u0000-\u001f\u007f]/.test(node.label), `invalid node label ${node.id}`);
    required(node.type === 'done' || (node.role && roles.has(node.role)), `invalid role on ${node.id}`);
    const role = manifest.roles.find((item) => item.id === node.role);
    for (const skill of node.skills ?? []) required(role?.skills?.includes(skill), `undeclared skill ${skill} on ${node.id}`);
    if (node.instructions !== undefined) required(typeof node.instructions === 'string' && node.instructions.trim().length > 0, `empty instructions on ${node.id}`);
    if (node.maxAutoRetries !== undefined) required(node.type === 'review' && Number.isSafeInteger(node.maxAutoRetries) && node.maxAutoRetries > 0, `invalid maxAutoRetries on ${node.id}`);
    if (node.agentLimits) {
      required(node.type === 'task' || node.type === 'review', `agentLimits requires task/review on ${node.id}`);
      for (const [name, value] of Object.entries(node.agentLimits)) {
        required(['maxRounds', 'maxToolCalls', 'maxDurationMs', 'maxCostUsd'].includes(name), `unknown agent limit ${name} on ${node.id}`);
        required(typeof value === 'number' && Number.isFinite(value) && value > 0, `invalid agent limit ${name} on ${node.id}`);
        if (name !== 'maxCostUsd') required(Number.isSafeInteger(value), `invalid agent limit ${name} on ${node.id}`);
      }
      required((node.agentLimits.maxRounds ?? 24) <= 24 && (node.agentLimits.maxToolCalls ?? 48) <= 48
        && (node.agentLimits.maxDurationMs ?? 600_000) <= 600_000, `agent limits may only tighten defaults on ${node.id}`);
    }
    for (const output of [...(node.outputs ?? []), ...(node.dependsOnArtifacts ?? [])]) {
      required(artifacts.has(output), `unknown artifact ${output} on ${node.id}`);
    }
    for (const id of node.outputs ?? []) required(grants(role!.writeDirs, definitions.get(id)!.path), `role ${role!.id} cannot write ${id} on ${node.id}`);
    for (const id of node.dependsOnArtifacts ?? []) required(grants(role!.readDirs, definitions.get(id)!.path), `role ${role!.id} cannot read ${id} on ${node.id}`);
    const outputs = new Set(node.outputs ?? []);
    const validators = new Set(node.validators ?? []);
    required(validators.size === (node.validators ?? []).length, `duplicate validator on ${node.id}`);
    for (const name of validators) {
      required(validatorNames.has(name), `unknown validator ${name} on ${node.id}`);
      required(node.type === 'task' || node.type === 'review', `validator ${name} requires task/review on ${node.id}`);
      const config = node.validatorConfig?.[name];
      if (['non_empty_outputs', 'contains_zod_or_json_schema', 'contains_mermaid_block', 'no_todo_or_mock_hardcode'].includes(name)) {
        required(outputs.size > 0, `${name} requires outputs on ${node.id}`);
      }
      if (['max_three_clarify_questions', 'audit_verdict_pass', 'valid_source_ledger_refs', 'valid_edit_plan'].includes(name)) {
        required(config?.artifactId && outputs.has(config.artifactId), `${name} requires a declared output artifactId on ${node.id}`);
      }
      if (name === 'valid_self_media_package') {
        const source = config?.sourceArtifacts?.map((id) => definitions.get(id)?.path);
        const byPath = new Map(config?.sourceArtifacts?.map((id) => [definitions.get(id)?.path, id]));
        required(source?.length === 3 && new Set(source).size === 3
          && ['video/edit-plan.json', 'article/wechat-draft.md', 'article/publish-spec.json'].every((item) => source.includes(item))
          && node.dependsOnArtifacts?.includes(byPath.get('video/edit-plan.json') ?? '')
          && outputs.has(byPath.get('article/wechat-draft.md') ?? '')
          && outputs.has(byPath.get('article/publish-spec.json') ?? ''),
        `${name} requires a published edit plan dependency and staged article outputs on ${node.id}`);
      }
      if (name === 'sandbox_unit_tests_exit_zero') {
        required(config?.sourceArtifacts?.length && config.sourceArtifacts.every((id) => outputs.has(id)), `${name} requires declared sourceArtifacts on ${node.id}`);
        required(Number.isSafeInteger(config.minTests) && config.minTests! > 0, `${name} requires positive minTests on ${node.id}`);
        const command = config.testCommand;
        required(Array.isArray(command) && command.length === 3 && command[0] === 'node' && command[1] === '--test'
          && config.sourceArtifacts.some((id) => definitions.get(id)?.path === command[2]), `${name} requires declared Node testCommand on ${node.id}`);
      }
      if (name === 'auditor_verified_real_files') {
        required(config?.artifactId && outputs.has(config.artifactId), `${name} requires declared audit artifactId on ${node.id}`);
        required(config?.sourceNodeId && config.sourceArtifacts?.length, `${name} requires source node/artifacts on ${node.id}`);
      }
    }
    for (const name of Object.keys(node.validatorConfig ?? {})) required(validators.has(name), `validatorConfig without validator ${name} on ${node.id}`);
    nodes.add(node.id);
  }
  required(nodes.has(workflow.entry), 'entry node missing');
  for (const node of workflow.nodes) {
    for (const target of [node.next, node.onPass, node.onFailRetry, node.rejectTarget].filter(Boolean)) {
      required(nodes.has(target!), `unknown target ${target} on ${node.id}`);
    }
    for (const [name, config] of Object.entries(node.validatorConfig ?? {})) {
      if (name !== 'auditor_verified_real_files') continue;
      const source = workflow.nodes.find((item) => item.id === config.sourceNodeId);
      required(source?.type === 'task' && config.sourceArtifacts?.every((id) => source.outputs?.includes(id) && node.dependsOnArtifacts?.includes(id)),
        `auditor sourceArtifacts must come from declared task outputs and dependencies on ${node.id}`);
    }
    if (node.releaseEvidence) {
      required(node.type === 'human_gate', `releaseEvidence requires human_gate on ${node.id}`);
      const evidence = node.releaseEvidence;
      const source = workflow.nodes.find((item) => item.id === evidence.sourceNodeId);
      const audit = workflow.nodes.find((item) => item.id === evidence.auditNodeId);
      const doc = workflow.nodes.find((item) => item.next === node.id && item.outputs?.includes(evidence.documentArtifactId));
      required(source?.type === 'task' && evidence.sourceArtifacts.length > 0
        && evidence.sourceArtifacts.every((id) => source.outputs?.includes(id)), `release sourceArtifacts invalid on ${node.id}`);
      required(audit?.type === 'review' && audit.outputs?.includes(evidence.auditArtifactId), `release audit artifact invalid on ${node.id}`);
      required(Boolean(doc && definitions.get(evidence.documentArtifactId)?.syncFeishuDoc), `release document artifact invalid on ${node.id}`);
    }
  }
}

export function nodeById(pack: CrewPack, id: string): WorkflowNode {
  const node = pack.workflow.nodes.find((item) => item.id === id);
  if (!node) throw new Error(`UNKNOWN_NODE: ${id}`);
  return node;
}

/** Review may precede a delivery task rather than connect directly to its gate. */
export function isReviewedGate(pack: CrewPack, node: WorkflowNode): boolean {
  return node.type === 'human_gate' && (Boolean(node.releaseEvidence)
    || pack.workflow.nodes.some(candidate => candidate.type === 'review' && candidate.onPass === node.id));
}
