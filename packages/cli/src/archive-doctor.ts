import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import YAML from 'yaml';
import { validateCrewDefinition, type CrewManifest, type WorkflowDefinition } from '../../protocol/src/crew.js';
import { doctorCheckEnv, type DoctorResult, type HostEnvironment } from './doctor.js';

const maxArchiveBytes = 10_000_000;
const maxExpandedBytes = 20_000_000;
const maxEntries = 500;
const decoder = new TextDecoder('utf-8', { fatal: true });

function pathAllowed(rel: string): boolean {
  return rel === 'crew.yaml' || rel === 'workflow.yaml'
    || /^evals\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.ya?ml$/.test(rel)
    || /^roles\/[a-z][a-z0-9-]*\/(?:IDENTITY\.md|SOUL\.md|AGENTS\.md|skills\/[a-z][a-z0-9-]*\/SKILL\.md|wiki\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.md|avatars\/[a-zA-Z0-9_-]+\.(?:png|svg))$/.test(rel);
}

// Inspect central-directory sizes and names before any decompression.
function preflightZip(bytes: Uint8Array): string[] {
  if (bytes.length > maxArchiveBytes) throw new Error('ARCHIVE_COMPRESSED_SIZE_LIMIT');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let index = bytes.length - 22; index >= Math.max(0, bytes.length - 65_557); index--) {
    if (view.getUint32(index, true) === 0x06054b50 && index + 22 + view.getUint16(index + 20, true) === bytes.length) { eocd = index; break; }
  }
  if (eocd < 0) throw new Error('ARCHIVE_EOCD_MISSING');
  const count = view.getUint16(eocd + 10, true);
  if (view.getUint16(eocd + 4, true) !== 0 || view.getUint16(eocd + 6, true) !== 0 || view.getUint16(eocd + 8, true) !== count) throw new Error('ARCHIVE_MULTIDISK_UNSUPPORTED');
  const centralSize = view.getUint32(eocd + 12, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  if (count > maxEntries || count === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) throw new Error('ARCHIVE_ENTRY_LIMIT');
  if (centralOffset + centralSize > eocd) throw new Error('ARCHIVE_CENTRAL_INVALID');
  const names: string[] = [];
  const seen = new Set<string>();
  let total = 0;
  let offset = centralOffset;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== 0x02014b50) throw new Error('ARCHIVE_CENTRAL_INVALID');
    const flags = view.getUint16(offset + 8, true);
    const method = view.getUint16(offset + 10, true);
    const expanded = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const external = view.getUint32(offset + 38, true);
    if ((flags & 1) !== 0 || ![0, 8].includes(method) || expanded === 0xffffffff) throw new Error('ARCHIVE_UNSUPPORTED_ENTRY');
    total += expanded;
    if (total > maxExpandedBytes) throw new Error('ARCHIVE_EXPANDED_SIZE_LIMIT');
    const end = offset + 46 + nameLength + extraLength + commentLength;
    if (end > bytes.length) throw new Error('ARCHIVE_CENTRAL_INVALID');
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    if (!name || name.startsWith('/') || name.includes('\\') || name.split('/').some((part) => !part || part === '.' || part === '..')) throw new Error(`ARCHIVE_UNSAFE_PATH: ${name}`);
    const folded = name.toLowerCase();
    if (seen.has(folded)) throw new Error(`ARCHIVE_DUPLICATE_PATH: ${name}`);
    seen.add(folded);
    if (((external >>> 16) & 0o170000) === 0o120000) throw new Error(`ARCHIVE_SYMLINK: ${name}`);
    if (name !== 'crewpack.lock.json' && !pathAllowed(name)) throw new Error(`ARCHIVE_UNDECLARED_FILE: ${name}`);
    names.push(name);
    offset = end;
  }
  if (offset !== centralOffset + centralSize) throw new Error('ARCHIVE_CENTRAL_INVALID');
  return names;
}

interface LockEntry { path: string; size: number; sha256: string }
interface LockFile { schemaVersion: number; packId: string; version: string; evalPassed: boolean; files: LockEntry[] }
export interface ArchiveDoctorResult { ok: boolean; issues: string[]; packId?: string; version?: string; evalPassed: boolean; environment?: DoctorResult }

export async function doctorArchive(filePath: string, host?: HostEnvironment): Promise<ArchiveDoctorResult> {
  const bytes = await readFile(filePath);
  const names = preflightZip(bytes);
  const files = unzipSync(bytes);
  const issues: string[] = [];
  const lockBytes = files['crewpack.lock.json'];
  if (!lockBytes || !files['crew.yaml'] || !files['workflow.yaml']) throw new Error('ARCHIVE_REQUIRED_FILES_MISSING');
  const lock = JSON.parse(decoder.decode(lockBytes)) as LockFile;
  const manifest = YAML.parse(decoder.decode(files['crew.yaml'])) as CrewManifest;
  const workflow = YAML.parse(decoder.decode(files['workflow.yaml'])) as WorkflowDefinition;
  try { validateCrewDefinition(manifest, workflow); }
  catch (error) { issues.push(error instanceof Error ? error.message : String(error)); }
  if (manifest?.executionMode === 'reference-only') issues.push('reference-only 标杆包不可正式安装');
  for (const role of manifest?.roles ?? []) {
    if (!['harness', 'messages-tool-use'].includes(role.runtime)) issues.push(`${role.id} 运行时 ${role.runtime} 尚未接入当前 CrewOS`);
  }
  if (lock.schemaVersion !== 1 || !Array.isArray(lock.files)) issues.push('lock 文件版本或清单无效');
  if (lock.packId !== manifest?.id || lock.version !== manifest?.version) issues.push('团队标识/版本与 lock 不一致');
  const expected = new Map((lock.files ?? []).map((entry) => [entry.path, entry]));
  if (expected.size !== (lock.files ?? []).length) issues.push('lock 文件包含重复路径');
  for (const name of names.filter((value) => value !== 'crewpack.lock.json')) {
    const entry = expected.get(name);
    const body = files[name];
    if (!entry || !body) { issues.push(`${name} 未在 lock 中声明`); continue; }
    if (body.length !== entry.size || createHash('sha256').update(body).digest('hex') !== entry.sha256) issues.push(`${name} 哈希或大小不匹配`);
  }
  for (const name of expected.keys()) if (!files[name]) issues.push(`${name} 在压缩包中缺失`);
  for (const role of manifest?.roles ?? []) {
    for (const name of ['IDENTITY.md', 'SOUL.md', 'AGENTS.md', 'wiki/WIKI.md', 'wiki/index.md']) {
      if (!files[`roles/${role.id}/${name}`]) issues.push(`${role.id}/${name} 缺失`);
    }
    for (const skill of role.skills ?? []) {
      const name = `roles/${role.id}/skills/${skill}/SKILL.md`;
      const body = files[name] ? strFromU8(files[name]) : '';
      if (body.length < 500 || !['## 触发条件', '## 执行步骤', '## 正反例对照', '## 交付验收清单'].every((heading) => body.includes(heading))) issues.push(`${name} 反空壳检查失败`);
    }
    for (const name of names) {
      const prefix = `roles/${role.id}/skills/`;
      if (name.startsWith(prefix)) {
        const skill = name.slice(prefix.length).split('/')[0] ?? '';
        if (!(role.skills ?? []).includes(skill)) issues.push(`${role.id} 存在未声明技能 ${skill}`);
      }
    }
  }
  const environment = host ? doctorCheckEnv(manifest?.environmentContract ?? {}, host) : undefined;
  if (environment && !environment.ok) issues.push(...environment.issues);
  if (!host) issues.push('未提供宿主环境能力，无法判定可安装');
  if (!lock.evalPassed) issues.push('团队包未通过真实评测门禁（草稿包）');
  return { ok: issues.length === 0, issues, packId: manifest?.id, version: manifest?.version, evalPassed: lock.evalPassed === true, environment };
}
