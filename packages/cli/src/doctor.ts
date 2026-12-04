import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import semver from 'semver';
import type { CrewPack } from '../../protocol/src/crew.js';

export interface HostEnvironment {
  crewosVersion: string;
  modelCapabilities: Record<string, string[]>;
  mcpTools: string[];
  sandboxProfiles: string[];
  /** Operator inventory for CLI checks; the service supplies its actual configured router inventory. */
  runtimeCapabilities?: string[];
}
export interface DoctorResult { ok: boolean; issues: string[] }

export function skillContentIssues(body: string, rel: string): string[] {
  const issues: string[] = [];
  if (body.length < 500) issues.push(`${rel} 少于 500 字符`);
  for (const heading of ['## 触发条件', '## 执行步骤', '## 正反例对照', '## 交付验收清单']) {
    if (!body.includes(heading)) issues.push(`${rel} 缺少 ${heading}`);
  }
  if (/\bTODO\s*[:：]|待补充/.test(body)) issues.push(`${rel} 含未完成占位`);
  return issues;
}

export function runtimeCapabilities(host?: HostEnvironment): ReadonlySet<string> {
  const declared = Array.isArray(host?.runtimeCapabilities)
    ? host.runtimeCapabilities.filter(id => typeof id === 'string' && /^(?:openclaw|acp:codex)$/.test(id)) : [];
  return new Set(['harness', 'messages-tool-use', ...declared]);
}

export function doctorCheckExecution(pack: CrewPack,
  available: ReadonlySet<string> = runtimeCapabilities()): DoctorResult {
  const issues: string[] = [];
  if (pack.manifest.executionMode === 'reference-only') issues.push('reference-only 标杆包不可作为运行时或正式安装包');
  for (const role of pack.manifest.roles) {
    if (!available.has(role.runtime)) issues.push(`${role.id} 运行时 ${role.runtime} 尚未接入当前 CrewOS`);
  }
  const runtimes = new Map(pack.manifest.roles.map(role => [role.id, role.runtime]));
  for (const node of pack.workflow.nodes) {
    if ((node.type !== 'task' && node.type !== 'review') || node.agentLimits?.maxToolCalls === undefined) continue;
    const runtime = runtimes.get(node.role ?? '');
    if (runtime === 'openclaw') issues.push(`GATEWAY_MAX_TOOL_CALLS_UNSUPPORTED: ${node.id} 无法精确限制原生工具调用次数`);
    if (runtime === 'acp:codex') issues.push(`ACP_TOOL_CALL_LIMIT_UNSUPPORTED: ${node.id} 无法精确限制内层工具调用次数`);
  }
  return { ok: issues.length === 0, issues };
}

export function doctorCheckEnv(contract: Record<string, unknown>, host: HostEnvironment): DoctorResult {
  const issues: string[] = [];
  if (host.runtimeCapabilities !== undefined && (!Array.isArray(host.runtimeCapabilities)
    || host.runtimeCapabilities.some(id => typeof id !== 'string' || !/^(?:openclaw|acp:codex)$/.test(id)))) {
    issues.push('宿主运行时能力清单无效');
  }
  const compat = String(contract.crewosCompat ?? '');
  if (!semver.valid(host.crewosVersion) || !semver.validRange(compat) || !semver.satisfies(host.crewosVersion, compat, { includePrerelease: true })) {
    issues.push(`CrewOS ${host.crewosVersion} 不满足 ${compat || '(未声明)'}`);
  }
  const modelRequirements = contract.requiredModelCapabilities;
  if (!modelRequirements || typeof modelRequirements !== 'object' || Array.isArray(modelRequirements)) {
    issues.push('environmentContract.requiredModelCapabilities 缺失');
  } else {
    for (const [tier, required] of Object.entries(modelRequirements)) {
      if (!Array.isArray(required) || required.some((item) => typeof item !== 'string')) {
        issues.push(`模型档位 ${tier} 能力声明无效`);
        continue;
      }
      const missing = required.filter((item: string) => !host.modelCapabilities[tier]?.includes(item));
      if (missing.length) issues.push(`模型档位 ${tier} 缺少 ${missing.join(', ')}`);
    }
  }
  const tools = contract.requiredMcpTools;
  if (!Array.isArray(tools)) issues.push('environmentContract.requiredMcpTools 缺失');
  else for (const tool of tools) if (typeof tool !== 'string' || !host.mcpTools.includes(tool)) issues.push(`缺少工具 ${tool}`);
  const sandbox = contract.sandboxProfile;
  if (sandbox && (typeof sandbox !== 'string' || !host.sandboxProfiles.includes(sandbox))) issues.push(`缺少沙箱档位 ${sandbox}`);
  return { ok: issues.length === 0, issues };
}

export async function validatePackAssets(pack: CrewPack): Promise<DoctorResult> {
  const issues: string[] = [];
  for (const role of pack.manifest.roles) {
    const root = path.join(pack.dir, 'roles', role.id);
    for (const file of ['IDENTITY.md', 'SOUL.md', 'AGENTS.md', 'wiki/WIKI.md', 'wiki/index.md']) {
      try {
        if (!(await readFile(path.join(root, file), 'utf8')).trim()) issues.push(`${role.id}/${file} 为空`);
      } catch { issues.push(`${role.id}/${file} 缺失`); }
    }
    for (const skill of role.skills ?? []) {
      const rel = `roles/${role.id}/skills/${skill}/SKILL.md`;
      try {
        const body = await readFile(path.join(pack.dir, rel), 'utf8');
        issues.push(...skillContentIssues(body, rel));
      } catch { issues.push(`${rel} 缺失`); }
    }
    try {
      for (const entry of await readdir(path.join(root, 'skills'), { withFileTypes: true })) {
        if (entry.isDirectory() && !(role.skills ?? []).includes(entry.name)) issues.push(`${role.id} 存在未声明技能 ${entry.name}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return { ok: issues.length === 0, issues };
}
