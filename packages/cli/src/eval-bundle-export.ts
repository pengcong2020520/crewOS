import { redactSensitiveText } from '../../protocol/src/redact-sensitive-text.js';
export { redactSensitiveText };
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadCrewPack, type CrewPack, type RoleDefinition, type WorkflowNode } from '../../protocol/src/crew.js';
import { collectPackFiles, packContentHash } from './pack.js';

const MAX_BUNDLE_FILE_BYTES = 256 * 1024;
const MAX_ROLE_MARKDOWN_BYTES = 220 * 1024;
const MAX_WORKFLOW_STEPS = 10;
const DEFAULT_CANDIDATE_LIMIT = 100;
const MAX_CANDIDATE_LIMIT = 1000;

export interface EvalTraceSkillRef {
  id: string;
  path: string;
  required: boolean;
}

export interface EvalTraceWorkflowStep {
  id: string;
  label: string;
  confirm: boolean;
  writes: Array<'drafts' | 'outputs'>;
  checks: string[];
}

export interface EvalTraceStepMetadata {
  stepId: string;
  nodeId: string;
  roleId: string;
  nodeType: WorkflowNode['type'];
  skills: string[];
  outputs: string[];
  validators: string[];
}

export interface EvalTraceAgentBundle {
  schemaVersion: '2.0';
  agent: {
    id: string;
    name: string;
    version: string;
  };
  role: 'role.md';
  skills: EvalTraceSkillRef[];
  execution: {
    sandbox: 'read-only';
    approvalPolicy: 'never';
    nativeShell: false;
    nativeFileWrite: false;
  };
  tools: string[];
  workflow: {
    id: string;
    steps: EvalTraceWorkflowStep[];
  };
  scenes: {
    quality: { maxOutputTokens: number };
    fast: { maxOutputTokens: number };
  };
  metadata: {
    source: 'crewos-export-eval-bundle';
    packId: string;
    packVersion: string;
    packSha256: string;
    mode: 'single-role' | 'multi-role-workflow';
    exportedRole: string | null;
    sourceRoles: string[];
    steps: EvalTraceStepMetadata[];
  };
}

export interface ExportEvalBundleOptions {
  packDir: string;
  outDir: string;
  roleId?: string;
}

export interface ExportEvalBundleResult {
  outDir: string;
  agentId: string;
  version: string;
  packId: string;
  packVersion: string;
  packSha256: string;
  mode: 'single-role' | 'multi-role-workflow';
  roleId: string | null;
  steps: string[];
  skills: string[];
  files: string[];
}

interface CandidateTextCheck {
  id: string;
  label: string;
  type: 'regexInclude' | 'regexExclude';
  target: 'document' | 'all';
  patterns: string[];
  flags: 'iu';
}

export interface EvalTraceCandidateRow {
  id: string;
  prompt: string;
  source: 'crewos-candidate';
  l1Assertions: {
    expectedStatus: 'completed';
    checks: Array<
      | CandidateTextCheck
      | {
          id: string;
          type: 'markdownStructure';
          requireH1Start: boolean;
          requireClosedCodeFences: boolean;
          forbidEmptyHeadings: boolean;
        }
      | {
          id: string;
          type: 'lengthRange';
          min: number;
        }
    >;
  };
  metadata: {
    ruleStatus: 'needs_manual_rule' | 'explicit_correction';
    packId: string;
    packVersion: string;
    nodeId: string;
    roleId: string;
    reason: string;
  };
}

export interface ExportEvalCandidatesOptions {
  dbPath: string;
  outPath: string;
  limit?: number;
}

export interface ExportEvalCandidatesResult {
  dbPath: string;
  outPath: string;
  exportedCount: number;
  sources: {
    evalCandidates: number;
    failedProjects: number;
  };
}

interface RoleDocuments {
  role: RoleDefinition;
  displayName: string;
  identity: string;
  soul: string;
  instructions: string;
  skills: Array<{ originalId: string; content: string; sha256: string }>;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function toSlugId(raw: string, fallback: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  const prefixed = cleaned && /^[a-z]/.test(cleaned) ? cleaned : `${fallback}-${cleaned || 'item'}`;
  const trimmed = prefixed.slice(0, 64).replace(/-+$/g, '');
  return /^[a-z][a-z0-9-]{0,63}$/.test(trimmed) ? trimmed : fallback;
}

function uniqueSlug(raw: string, seen: Set<string>, fallback: string): string {
  const base = toSlugId(raw, fallback);
  if (!seen.has(base)) {
    seen.add(base);
    return base;
  }
  for (let suffix = 2; suffix < 1000; suffix++) {
    const tail = `-${suffix}`;
    const candidate = `${base.slice(0, 64 - tail.length).replace(/-+$/g, '')}${tail}`;
    if (!seen.has(candidate)) {
      seen.add(candidate);
      return candidate;
    }
  }
  throw new Error('EVAL_BUNDLE_ID_COLLISION');
}

function normalizeSemver(version: string): string {
  const match = version.trim().match(/^(\d+)\.(\d+)\.(\d+)/);
  if (match) return `${match[1]}.${match[2]}.${match[3]}`;
  return '0.1.0';
}

function clampLabel(raw: string, fallback: string): string {
  const normalized = raw.replace(/\s+/g, ' ').trim();
  const text = normalized || fallback;
  return text.length > 80 ? text.slice(0, 80).trimEnd() : text;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffix = '\n\n[Truncated to fit eval-trace 256 KiB bundle file limit]\n';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let end = Math.min(text.length, budget);
  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > budget) {
    end -= Math.max(1, Math.floor((Buffer.byteLength(text.slice(0, end), 'utf8') - budget) / 2));
  }
  return text.slice(0, end).trimEnd() + suffix;
}

async function readRegularUtf8(filePath: string, required: boolean): Promise<string | null> {
  try {
    const stat = await lstat(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`EVAL_BUNDLE_UNSAFE_SOURCE_FILE: ${path.basename(filePath)}`);
    }
    const content = await readFile(filePath, 'utf8');
    return content;
  } catch (error) {
    if (!required && (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`EVAL_BUNDLE_SOURCE_MISSING: ${path.basename(filePath)}`);
    }
    throw error;
  }
}

async function readRoleDocuments(pack: CrewPack, role: RoleDefinition): Promise<RoleDocuments> {
  const roleDir = path.join(pack.dir, 'roles', role.id);
  const identity = (await readRegularUtf8(path.join(roleDir, 'IDENTITY.md'), true)) ?? '';
  const soul = (await readRegularUtf8(path.join(roleDir, 'SOUL.md'), true)) ?? '';
  const agentsMd = await readRegularUtf8(path.join(roleDir, 'AGENTS.md'), false);
  const instructionsMd = await readRegularUtf8(path.join(roleDir, 'INSTRUCTIONS.md'), false);
  const instructionParts = [agentsMd, instructionsMd]
    .filter((part): part is string => Boolean(part && part.trim()))
    .map((part) => part.trim());
  if (!identity.trim() || !soul.trim() || instructionParts.length === 0) {
    throw new Error(`EVAL_BUNDLE_ROLE_INCOMPLETE: ${role.id}`);
  }
  const instructions = instructionParts.join('\n\n');
  const displayName = identity.match(/^name:\s*["']?(.+?)["']?\s*$/m)?.[1]?.trim() || role.id;

  const skills: Array<{ originalId: string; content: string; sha256: string }> = [];
  for (const skillId of role.skills ?? []) {
    if (!/^[a-z][a-z0-9-]*$/.test(skillId)) {
      throw new Error(`EVAL_BUNDLE_SKILL_ID_INVALID: ${skillId}`);
    }
    const skillPath = path.join(roleDir, 'skills', skillId, 'SKILL.md');
    const content = await readRegularUtf8(skillPath, true);
    if (!content || !content.trim()) {
      throw new Error(`EVAL_BUNDLE_SKILL_EMPTY: ${role.id}/${skillId}`);
    }
    if (Buffer.byteLength(content, 'utf8') > MAX_BUNDLE_FILE_BYTES) {
      throw new Error(`EVAL_BUNDLE_SKILL_TOO_LARGE: ${role.id}/${skillId}`);
    }
    skills.push({ originalId: skillId, content, sha256: sha256Hex(content) });
  }

  return { role, displayName, identity: identity.trim(), soul: soul.trim(), instructions, skills };
}

function successfulNext(node: WorkflowNode): string | undefined {
  return node.type === 'review' ? node.onPass ?? node.next : node.next;
}

function walkExecutableNodes(pack: CrewPack): Array<{ node: WorkflowNode; followedByGate: boolean }> {
  const byId = new Map(pack.workflow.nodes.map((node) => [node.id, node]));
  const visited = new Set<string>();
  const ordered: WorkflowNode[] = [];
  let cursor: string | undefined = pack.workflow.entry;

  while (cursor && !visited.has(cursor) && ordered.length <= pack.workflow.maxSteps) {
    visited.add(cursor);
    const node = byId.get(cursor);
    if (!node) break;
    ordered.push(node);
    if (node.type === 'done') break;
    cursor = successfulNext(node);
  }

  // Include any remaining task/review nodes in declaration order if entry path didn't cover them.
  for (const node of pack.workflow.nodes) {
    if ((node.type === 'task' || node.type === 'review') && !visited.has(node.id)) {
      ordered.push(node);
    }
  }

  const executable: Array<{ node: WorkflowNode; followedByGate: boolean }> = [];
  for (let i = 0; i < ordered.length; i++) {
    const current = ordered[i]!;
    if (current.type !== 'task' && current.type !== 'review') continue;
    const nextNode = ordered[i + 1];
    executable.push({
      node: current,
      followedByGate: nextNode?.type === 'human_gate',
    });
  }
  return executable;
}

function renderRoleMarkdown(
  pack: CrewPack,
  roles: RoleDocuments[],
  steps: EvalTraceStepMetadata[],
  mode: 'single-role' | 'multi-role-workflow',
): string {
  const sections: string[] = [];
  if (mode === 'single-role') {
    const doc = roles[0]!;
    sections.push(
      `# ${doc.displayName} (${doc.role.id})`,
      `Projected read-only from CrewOS pack \`${pack.manifest.id}@${pack.manifest.version}\` (${pack.manifest.name}).`,
      `## Identity\n\n${doc.identity}`,
      `## Soul & Stance\n\n${doc.soul}`,
      `## Operating Instructions\n\n${doc.instructions}`,
    );
    const roleNodes = pack.workflow.nodes.filter((node) => node.role === doc.role.id && (node.type === 'task' || node.type === 'review'));
    if (roleNodes.length > 0) {
      const nodeLines = roleNodes.map((node) => {
        const parts = [`### Node \`${node.id}\` (${node.type})`];
        if (node.label) parts.push(`- Label: ${node.label}`);
        if (node.outputs?.length) parts.push(`- Outputs: ${node.outputs.join(', ')}`);
        if (node.validators?.length) parts.push(`- Validators: ${node.validators.join(', ')}`);
        if (node.instructions) parts.push(`\n${node.instructions.trim()}`);
        return parts.join('\n');
      });
      sections.push(`## Workflow Responsibilities\n\n${nodeLines.join('\n\n')}`);
    }
  } else {
    sections.push(
      `# ${pack.manifest.name} (${pack.manifest.id})`,
      `Projected read-only multi-role CrewPack from CrewOS \`${pack.manifest.id}@${pack.manifest.version}\`.`,
      `## Workflow Stages\n\n${steps
        .map(
          (step, idx) =>
            `${idx + 1}. \`${step.stepId}\` (source node \`${step.nodeId}\`, role \`${step.roleId}\`, type \`${step.nodeType}\`)` +
            (step.skills.length ? ` — skills: ${step.skills.join(', ')}` : ''),
        )
        .join('\n')}`,
    );
    for (const doc of roles) {
      sections.push(
        `## Role: ${doc.displayName} (\`${doc.role.id}\`)\n\n### Identity\n\n${doc.identity}\n\n### Soul & Stance\n\n${doc.soul}\n\n### Operating Instructions\n\n${doc.instructions}`,
      );
    }
  }
  return truncateUtf8(`${sections.join('\n\n')}\n`, MAX_ROLE_MARKDOWN_BYTES);
}

/**
 * Read-only projection of a CrewOS CrewPack into an eval-trace declarative Agent Pack
 * (`agent.json`, `role.md`, `skills/<skillId>/SKILL.md`). Never modifies the source pack.
 */
export async function exportEvalBundle(options: ExportEvalBundleOptions): Promise<ExportEvalBundleResult> {
  const pack = await loadCrewPack(path.resolve(options.packDir));
  const outDir = path.resolve(options.outDir);
  if (outDir === pack.dir || outDir.startsWith(`${pack.dir}${path.sep}`)) {
    throw new Error('EVAL_BUNDLE_OUT_INSIDE_PACK');
  }

  const mode: 'single-role' | 'multi-role-workflow' = options.roleId ? 'single-role' : 'multi-role-workflow';
  const selectedRoles = options.roleId
    ? pack.manifest.roles.filter((role) => role.id === options.roleId)
    : pack.manifest.roles;

  if (options.roleId && selectedRoles.length === 0) {
    throw new Error(`EVAL_BUNDLE_ROLE_NOT_FOUND: ${options.roleId}`);
  }

  const packFiles = await collectPackFiles(pack.dir);
  const packSha256 = packContentHash(packFiles);
  const roleDocs = await Promise.all(selectedRoles.map((role) => readRoleDocuments(pack, role)));

  // Assign unique, eval-trace-valid skill IDs across exported roles.
  const seenSkillIds = new Set<string>();
  const skillKeyToExportId = new Map<string, string>();
  const skillEntries: Array<{
    exportId: string;
    roleId: string;
    originalId: string;
    relPath: string;
    content: string;
  }> = [];

  for (const doc of roleDocs) {
    for (const skill of doc.skills) {
      const candidate = seenSkillIds.has(skill.originalId)
        ? `${doc.role.id}-${skill.originalId}`
        : skill.originalId;
      const exportId = uniqueSlug(candidate, seenSkillIds, 'skill');
      skillKeyToExportId.set(`${doc.role.id}:${skill.originalId}`, exportId);
      skillEntries.push({
        exportId,
        roleId: doc.role.id,
        originalId: skill.originalId,
        relPath: `skills/${exportId}/SKILL.md`,
        content: skill.content,
      });
    }
  }

  const steps: EvalTraceWorkflowStep[] = [];
  const stepMetadata: EvalTraceStepMetadata[] = [];
  const seenStepIds = new Set<string>();

  if (mode === 'single-role') {
    const doc = roleDocs[0]!;
    const roleNode = pack.workflow.nodes.find(
      (node) => node.role === doc.role.id && (node.type === 'task' || node.type === 'review'),
    );
    const stepId = uniqueSlug(roleNode?.id ?? 'deliver', seenStepIds, 'deliver');
    const roleSkillIds = doc.skills.map((skill) => skillKeyToExportId.get(`${doc.role.id}:${skill.originalId}`)!);
    steps.push({
      id: stepId,
      label: clampLabel(roleNode?.label ?? `${doc.displayName} delivery`, 'Direct delivery'),
      confirm: false,
      writes: ['outputs'],
      checks: ['file-exists', 'format'],
    });
    stepMetadata.push({
      stepId,
      nodeId: roleNode?.id ?? stepId,
      roleId: doc.role.id,
      nodeType: roleNode?.type ?? 'task',
      skills: roleSkillIds,
      outputs: [...(roleNode?.outputs ?? [])],
      validators: [...(roleNode?.validators ?? [])],
    });
  } else {
    const executableNodes = walkExecutableNodes(pack);
    if (executableNodes.length < 1 || executableNodes.length > MAX_WORKFLOW_STEPS) {
      throw new Error(`EVAL_BUNDLE_WORKFLOW_STEPS_OUT_OF_RANGE: ${executableNodes.length}`);
    }
    for (let i = 0; i < executableNodes.length; i++) {
      const { node, followedByGate } = executableNodes[i]!;
      const isLast = i === executableNodes.length - 1;
      const stepId = uniqueSlug(node.id, seenStepIds, `step-${i + 1}`);
      const roleId = node.role ?? pack.workflow.coordinator;
      const nodeSkills = (node.skills ?? [])
        .map((skillId) => skillKeyToExportId.get(`${roleId}:${skillId}`))
        .filter((id): id is string => Boolean(id));
      steps.push({
        id: stepId,
        label: clampLabel(node.label ?? node.id.replaceAll('_', ' '), stepId),
        confirm: isLast ? false : followedByGate,
        writes: [isLast ? 'outputs' : 'drafts'],
        checks: ['file-exists', 'format'],
      });
      stepMetadata.push({
        stepId,
        nodeId: node.id,
        roleId,
        nodeType: node.type,
        skills: nodeSkills,
        outputs: [...(node.outputs ?? [])],
        validators: [...(node.validators ?? [])],
      });
    }
  }

  const entryStepSkills = new Set(stepMetadata[0]?.skills ?? []);
  const bundleSkills: EvalTraceSkillRef[] = skillEntries.map((entry) => ({
    id: entry.exportId,
    path: entry.relPath,
    required: mode === 'single-role' ? true : entryStepSkills.size > 0 ? entryStepSkills.has(entry.exportId) : true,
  }));

  const tools = bundleSkills.length > 0
    ? ['skill_read', 'read_file', 'list_files', 'write_file']
    : ['read_file', 'list_files', 'write_file'];

  const agentId = mode === 'single-role'
    ? toSlugId(`${pack.manifest.id}-${roleDocs[0]!.role.id}`, 'crewos-role')
    : toSlugId(pack.manifest.id, 'crewos-pack');
  const semverVersion = normalizeSemver(pack.manifest.version);
  const agentName = mode === 'single-role'
    ? `${pack.manifest.name} · ${roleDocs[0]!.displayName}`
    : pack.manifest.name;

  const bundle: EvalTraceAgentBundle = {
    schemaVersion: '2.0',
    agent: {
      id: agentId,
      name: agentName,
      version: semverVersion,
    },
    role: 'role.md',
    skills: bundleSkills,
    execution: {
      sandbox: 'read-only',
      approvalPolicy: 'never',
      nativeShell: false,
      nativeFileWrite: false,
    },
    tools,
    workflow: {
      id: toSlugId(`${agentId}-workflow`, 'crewos-workflow'),
      steps,
    },
    scenes: {
      quality: { maxOutputTokens: 4096 },
      fast: { maxOutputTokens: 2048 },
    },
    metadata: {
      source: 'crewos-export-eval-bundle',
      packId: pack.manifest.id,
      packVersion: pack.manifest.version,
      packSha256,
      mode,
      exportedRole: options.roleId ?? null,
      sourceRoles: roleDocs.map((doc) => doc.role.id),
      steps: stepMetadata,
    },
  };

  const roleMarkdown = renderRoleMarkdown(pack, roleDocs, stepMetadata, mode);
  const agentJson = JSON.stringify(bundle, null, 2) + '\n';
  if (Buffer.byteLength(agentJson, 'utf8') > MAX_BUNDLE_FILE_BYTES) {
    throw new Error('EVAL_BUNDLE_MANIFEST_TOO_LARGE');
  }

  await mkdir(outDir, { recursive: true });
  // Remove stale skills directory if re-exporting into an existing directory so no orphan files remain.
  await rm(path.join(outDir, 'skills'), { recursive: true, force: true });

  const writtenFiles: string[] = [];
  await writeFile(path.join(outDir, 'agent.json'), agentJson, 'utf8');
  writtenFiles.push('agent.json');
  await writeFile(path.join(outDir, 'role.md'), roleMarkdown, 'utf8');
  writtenFiles.push('role.md');

  for (const entry of skillEntries) {
    const dest = path.join(outDir, entry.relPath);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, entry.content, 'utf8');
    writtenFiles.push(entry.relPath);
  }

  return {
    outDir,
    agentId,
    version: semverVersion,
    packId: pack.manifest.id,
    packVersion: pack.manifest.version,
    packSha256,
    mode,
    roleId: options.roleId ?? null,
    steps: steps.map((step) => step.id),
    skills: bundleSkills.map((skill) => skill.id),
    files: writtenFiles,
  };
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { present?: number } | undefined;
  return Boolean(row?.present);
}

function sanitizeCaseId(raw: string, seen: Set<string>, index: number): string {
  const base = raw
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 90) || `candidate-${index + 1}`;
  if (!seen.has(base)) {
    seen.add(base);
    return base;
  }
  for (let suffix = 2; suffix < 10_000; suffix++) {
    const tail = `-${suffix}`;
    const candidate = `${base.slice(0, 100 - tail.length)}${tail}`;
    if (!seen.has(candidate)) {
      seen.add(candidate);
      return candidate;
    }
  }
  throw new Error('EVAL_CANDIDATES_ID_COLLISION');
}

// Admit a single positive, unit-bearing correction. Only allowlisted literal
// units and bounded integers can reach a pattern executed in another process.
const countUnits = new Set([
  'files', 'items', 'records', 'rows', 'pages', 'requests', 'messages', 'images', 'documents', 'users', 'tasks',
  'seconds', 'minutes', 'hours', 'days',
  '个文件', '份文件', '条记录', '条数据', '条消息', '个请求', '次请求', '张图片', '份文档', '个用户', '个任务',
  '个', '条', '项', '份', '张', '人', '行', '页', '次', '秒', '分钟', '小时', '天',
]);
const replaceEnglish = /^(?:(?:incorrect|wrong) (?:limit|maximum|count)[.,:] *)?(?:please )?replace ([1-9]\d{0,5})(?: ([a-z]+))? with ([1-9]\d{0,5}) ([a-z]+)\.?$/i;
const replaceChinese = /^(?:(?:每批|单批)?(?:上限|限制|数量|限额|数值)(?:错误|有误|不正确|不对|写?错了?)[。，,：:] *)?(?:请 *)?(?:把|将)? *([1-9]\d{0,5}) *([a-z\p{Script=Han}]+?)? *(?:改为|改成|更正为|修改为|修正为|替换为|调整为) *([1-9]\d{0,5}) *([a-z\p{Script=Han}]+)[。.]?$/iu;

// Keep both the input proof and the document check tied to a limit claim.
// A bare number elsewhere in the prompt or a reply cannot satisfy it.
const limitLead = '(?:' + [
  '(?:the )?(?:(?:per[- ]batch|batch|import|upload) )?(?:limit|maximum|cap)(?: per batch)?(?: is| of)?[ :]+',
  '(?:each|every|a) batch (?:allows|accepts|supports|can (?:contain|include|hold)) (?:(?:at most|exactly|up to) )?',
  '(?:at most|up to) ',
  '(?:每批次?|单批次?|每次)?(?:最多(?:可|可以)?(?:导入|上传|包含)?|(?:数量)?(?:上限|限制)(?:为|是|改为)?)[ ：:]*',
].join('|') + ')';
const topic = '(?:(?:import |upload |export |batch )?(?:rules?|policy|limits?|guide)|(?:文件|数据)?(?:导入|上传|导出)(?:规则|说明|指南|要求|上限))';
const operations = [/\bimport\b|导入/iu, /\bupload\b|上传/iu, /\bexport\b|导出/iu];
const instruction = new RegExp(`^(?:(?:please )?(?:write|describe|explain|state) (?:the |an? )?|(?:请)?(?:写明|说明|编写|描述|给出)?)${topic}[.。:：，,] *`, 'iu');
const neutralTitle = new RegExp(`^# ${topic}\\r?\\n`, 'iu');
const negation = String.raw`(?:\b(?:not|no|never|cannot|wrong|incorrect|invalid|false|at least|minimum|rather than|instead of)\b|n['’]t\b|不是|并非|不应|不能|不可|不得|禁止|至少|错误|有误|不正确|错的|不对|错了)`;

function correctionChecks(demand: string, reason: string, excerpt: string | undefined): CandidateTextCheck[] | undefined {
  if (!excerpt || demand.length > 4000 || reason.length > 500 || excerpt.length > 4096) return;
  if ([demand, reason, excerpt].some(value => redactSensitiveText(value) !== value ||
    /\[(?:REDACTED|HOST_PATH)|…/.test(value))) return;

  const clean = (text: string) => text.replace(/\s+/g, ' ').trim();
  const change = replaceEnglish.exec(clean(reason)) ?? replaceChinese.exec(clean(reason));
  if (!change) return;
  // A title may qualify an otherwise identical quantity. Check scope before
  // stripping a title from either the task or its rejected document.
  const scopes = operations.filter(operation => operation.test(demand) || operation.test(excerpt));
  if (scopes.length > 1) return;
  const otherScopes = scopes.length ? operations.filter(operation => operation !== scopes[0]) : [];
  const [, old, oldUnit, expected, unit] = change;
  if (!old || !expected || old === expected || !unit || !countUnits.has(unit.toLowerCase()) ||
    (oldUnit && oldUnit.toLowerCase() !== unit.toLowerCase())) return;

  const quantity = (n: string) => String.raw`${n}[ \t]*${unit}`;
  const required = quantity(expected);
  const rejected = quantity(old);
  const prompt = clean(demand).replace(instruction, '');
  // The excerpt is private evidence. Accept an optional Markdown title and
  // one wrong assertion, never copy the excerpt or its title to the JSONL.
  const evidence = clean(excerpt.trim().replace(neutralTitle, ''));
  if (!new RegExp(`^${limitLead}${required}(?: per batch)?[.。]?$`, 'iu').test(prompt) ||
    !new RegExp(`^${limitLead}?${rejected}(?: per batch)?[.。]?$`, 'iu').test(evidence)) return;

  const different = String.raw`(?!${expected}(?!\d))\d+`;
  const end = String.raw`(?: per batch)?[ \t]*(?=$|[\r\n.,;!。；，！])`;
  return [
    { id: 'corrected-limit', type: 'regexInclude', target: 'document', flags: 'iu', label: '在正文中写明更正后的上限和单位',
      patterns: [String.raw`(?:^|[\n.,;:。；，：])[ \t]*${limitLead}${required}${end}`] },
    { id: 'conflicting-limit', type: 'regexExclude', target: 'all', flags: 'iu', label: '检查原错值、其他冲突值和否定表述',
      patterns: [
        String.raw`(?<!\d)${old}(?!\d)(?=[\s*_]{0,16}(?:${unit}|[.,;。；，]|$))`,
        String.raw`(?<!\d)${different}[\s*_]{0,16}${unit}`,
        String.raw`${limitLead}${different}`,
        String.raw`${negation}[^.\n。；;]{0,48}${required}`,
        String.raw`${required}[ \t]*(?:[.,。；，;!！]\s*)?(?:(?:which |that |this |it )?(?:is |are )|这(?:个说法)?是?)?${negation}`,
        ...otherScopes.map(operation => operation.source),
      ] },
  ];
}

function buildCandidateRow(input: {
  rawId: string;
  demand: string;
  packId: string;
  packVersion: string;
  nodeId: string;
  roleId: string;
  reason: string;
  rejectedExcerpt?: string;
  seenIds: Set<string>;
  index: number;
}): EvalTraceCandidateRow | null {
  const redactedDemand = redactSensitiveText(input.demand).replace(/\s+/g, ' ').trim().slice(0, 4000);
  if (!redactedDemand) return null;
  const redactedReason = redactSensitiveText(input.reason).replace(/\s+/g, ' ').trim().slice(0, 500) || 'unspecified';
  const id = sanitizeCaseId(redactSensitiveText(input.rawId), input.seenIds, input.index);
  const rules = correctionChecks(input.demand, input.reason, input.rejectedExcerpt);
  // Older readers drop metadata. Explicitly block every nonempty document
  // there as well, so formatting alone can never earn a pass.
  const reviewOnly: CandidateTextCheck = { id: 'requires-business-rule', type: 'regexExclude', target: 'document',
    label: '仅待人工补充业务规则，暂不评分', flags: 'iu', patterns: [String.raw`\S`] };
  return {
    id,
    prompt: redactedDemand,
    source: 'crewos-candidate',
    l1Assertions: {
      expectedStatus: 'completed',
      checks: [
        {
          id: 'structure',
          type: 'markdownStructure',
          requireH1Start: true,
          requireClosedCodeFences: true,
          forbidEmptyHeadings: true,
        },
        {
          id: 'length',
          type: 'lengthRange',
          min: 20,
        },
        ...(rules ?? [reviewOnly]),
      ],
    },
    metadata: {
      ruleStatus: rules ? 'explicit_correction' : 'needs_manual_rule',
      packId: redactSensitiveText(input.packId).trim() || 'unknown',
      packVersion: redactSensitiveText(input.packVersion).trim() || 'unknown',
      nodeId: redactSensitiveText(input.nodeId).trim() || 'unknown',
      roleId: redactSensitiveText(input.roleId).trim() || 'unknown',
      reason: redactedReason,
    },
  };
}

/**
 * Reads `eval_candidates` (and, if remaining capacity allows, failed/rejected project summaries)
 * from a CrewOS SQLite DB strictly in read-only mode, redacts secrets/personal IDs, and writes
 * eval-trace-compatible JSONL dataset rows.
 */
export async function exportEvalCandidates(options: ExportEvalCandidatesOptions): Promise<ExportEvalCandidatesResult> {
  const dbPath = path.resolve(options.dbPath);
  const outPath = path.resolve(options.outPath);
  const limit = options.limit ?? DEFAULT_CANDIDATE_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_CANDIDATE_LIMIT) {
    throw new Error('EVAL_CANDIDATES_LIMIT_INVALID');
  }

  let stat;
  try {
    stat = await lstat(dbPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('EVAL_CANDIDATES_DB_MISSING');
    }
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('EVAL_CANDIDATES_DB_INVALID');
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  const rows: EvalTraceCandidateRow[] = [];
  const seenIds = new Set<string>();
  const representedProjectNodes = new Set<string>();
  let fromEvalCandidates = 0;
  let fromFailedProjects = 0;

  try {
    const hasCandidates = tableExists(db, 'eval_candidates');
    const hasProjects = tableExists(db, 'projects');
    const hasGateCards = tableExists(db, 'feishu_gate_cards');

    if (hasCandidates) {
      const columns = new Set(db.prepare('PRAGMA table_info(eval_candidates)').all().map(row => row.name));
      const excerpt = columns.has('trigger_kind') && columns.has('bad_output_excerpt')
        ? "CASE WHEN c.trigger_kind='human_reject' THEN c.bad_output_excerpt END" : 'NULL';
      const sql = `SELECT c.id, c.pack_id, ${hasProjects ? "COALESCE(p.pack_version, 'unknown')" : "'unknown'"} AS pack_version,
                  c.project_id, c.failed_node_id, c.agent_id, c.demand_snapshot, c.human_reject_reason,
                  ${excerpt} AS rejected_excerpt
             FROM eval_candidates c
             ${hasProjects ? 'LEFT JOIN projects p ON p.id = c.project_id' : ''}
            ORDER BY c.created_at DESC, c.rowid DESC
            LIMIT ?`;

      const candidateRows = db.prepare(sql).all(limit) as Array<{
        id: string;
        pack_id: string;
        pack_version: string;
        project_id: string;
        failed_node_id: string;
        agent_id: string;
        demand_snapshot: string;
        human_reject_reason: string;
        rejected_excerpt: string | null;
      }>;

      for (const item of candidateRows) {
        if (rows.length >= limit) break;
        const built = buildCandidateRow({
          rawId: `cand-${item.id}`,
          demand: item.demand_snapshot,
          packId: item.pack_id,
          packVersion: item.pack_version,
          nodeId: item.failed_node_id,
          roleId: item.agent_id,
          reason: item.human_reject_reason,
          rejectedExcerpt: item.rejected_excerpt ?? undefined,
          seenIds,
          index: rows.length,
        });
        if (!built) continue;
        rows.push(built);
        representedProjectNodes.add(`${item.project_id}:${item.failed_node_id}`);
        fromEvalCandidates++;
      }
    }

    if (hasProjects && rows.length < limit) {
      const remaining = limit - rows.length;
      const sql = hasGateCards
        ? `SELECT p.id, p.pack_id, p.pack_version, p.current_node_id, p.demand_raw, p.status,
                  p.error_message,
                  (SELECT g.close_decision FROM feishu_gate_cards g
                    WHERE g.project_id = p.id AND g.close_decision = 'reject'
                    ORDER BY g.issued_at DESC LIMIT 1) AS gate_reject
             FROM projects p
            WHERE p.status = 'failed'
               OR p.error_message IS NOT NULL
               OR EXISTS (SELECT 1 FROM feishu_gate_cards g WHERE g.project_id = p.id AND g.close_decision = 'reject')
            ORDER BY p.updated_at DESC, p.rowid DESC
            LIMIT ?`
        : `SELECT id, pack_id, pack_version, current_node_id, demand_raw, status,
                  error_message, NULL AS gate_reject
             FROM projects
            WHERE status = 'failed' OR error_message IS NOT NULL
            ORDER BY updated_at DESC, rowid DESC
            LIMIT ?`;

      const projectRows = db.prepare(sql).all(remaining + representedProjectNodes.size) as Array<{
        id: string;
        pack_id: string;
        pack_version: string;
        current_node_id: string;
        demand_raw: string;
        status: string;
        error_message: string | null;
        gate_reject: string | null;
      }>;

      for (const project of projectRows) {
        if (rows.length >= limit) break;
        if (representedProjectNodes.has(`${project.id}:${project.current_node_id}`)) continue;
        const reason = project.error_message?.trim()
          || (project.gate_reject === 'reject' ? 'human_gate_rejected' : `project_${project.status}`);
        const built = buildCandidateRow({
          rawId: `proj-${project.id.slice(0, 12)}-${project.current_node_id}`,
          demand: project.demand_raw,
          packId: project.pack_id,
          packVersion: project.pack_version,
          nodeId: project.current_node_id,
          roleId: 'unknown',
          reason,
          seenIds,
          index: rows.length,
        });
        if (!built) continue;
        rows.push(built);
        representedProjectNodes.add(`${project.id}:${project.current_node_id}`);
        fromFailedProjects++;
      }
    }
  } finally {
    db.close();
  }

  await mkdir(path.dirname(outPath), { recursive: true });
  const body = rows.length ? `${rows.map((row) => JSON.stringify(row)).join('\n')}\n` : '';
  await writeFile(outPath, body, 'utf8');

  return {
    dbPath,
    outPath,
    exportedCount: rows.length,
    sources: {
      evalCandidates: fromEvalCandidates,
      failedProjects: fromFailedProjects,
    },
  };
}
