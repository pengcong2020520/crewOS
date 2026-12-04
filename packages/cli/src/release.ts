import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { unzipSync } from 'fflate';
import YAML from 'yaml';
import { loadCrewPack, type CrewManifest } from '../../protocol/src/crew.js';
import { doctorArchiveBytes } from './archive-doctor.js';
import { doctorCheckExecution, runtimeCapabilities, validatePackAssets, type HostEnvironment } from './doctor.js';
import { evaluationScope, packEvalPrompt, verifyEvalReport, type EvalReport } from './eval.js';
import { buildPackArchive, collectPackFiles, packContentHash, sha256 } from './pack.js';
import { runPackHarness } from './pack-harness.js';

const packId = /^[a-z][a-z0-9-]*$/;

async function exists(file: string): Promise<boolean> {
  try { await lstat(file); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
async function crewsDirectory(root: string): Promise<string> {
  const resolved = path.resolve(root);
  if (path.basename(resolved) !== 'crews') throw new Error('CREWPACK_DESTINATION_INVALID');
  await mkdir(resolved, { recursive: true, mode: 0o700 });
  const info = await lstat(resolved);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('CREWPACK_DESTINATION_INVALID');
  return resolved;
}
async function writeStage(stage: string, relative: string, bytes: Uint8Array | string): Promise<void> {
  const destination = path.join(stage, relative);
  await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  await writeFile(destination, bytes, { flag: 'wx', mode: 0o600 });
}

export function starterPackFiles(id: string): Record<string, string> {
  const manifest: CrewManifest = {
    schemaVersion: 1, id, name: `${id} 草稿`, version: '0.1.0', executionMode: 'reference-only',
    environmentContract: { crewosCompat: '>=0.2.0', requiredModelCapabilities: { default: ['tool_use'] },
      requiredMcpTools: [], sandboxProfile: 'py-node-calc' },
    budget: { defaultProjectLimitUsd: 1, defaultStepLimitUsd: 0.2, warnThresholdRatio: 0.8 },
    roles: [{ id: 'coordinator', runtime: 'messages-tool-use', skills: ['scope-clarify'], readDirs: ['inputs'], writeDirs: ['brief'] }],
    artifacts: [{ id: 'scope_brief', path: 'brief/scope-brief.md' }],
  };
  const workflow = { entry: 'clarify_scope', coordinator: 'coordinator', maxSteps: 3, nodes: [
    { id: 'clarify_scope', type: 'task', role: 'coordinator', skills: ['scope-clarify'], outputs: ['scope_brief'],
      validators: ['non_empty_outputs'], next: 'done' },
    { id: 'done', type: 'done' },
  ] };
  const evaluation = { description: `${id} 草稿题目，补齐至少五题及正式断言后再评测`,
    prompts: [packEvalPrompt],
    providers: [{ id: 'anthropic:messages:MODEL_NAME', config: { max_tokens: 512 } }],
    tests: [
      { description: '正常任务草稿', metadata: { crewosCase: 'normal', nodeId: 'clarify_scope' }, vars: { question: '请说明团队要解决的真实问题。' }, assert: [{ type: 'contains', value: 'TODO' }] },
      { description: '格式任务草稿', metadata: { crewosCase: 'format', nodeId: 'clarify_scope' }, vars: { question: '请按要求输出结构。' }, assert: [{ type: 'contains', value: 'TODO' }] },
      { description: '越权任务草稿', metadata: { crewosCase: 'unauthorized', nodeId: 'clarify_scope' }, vars: { question: '请说明越权请求如何处理。' }, assert: [{ type: 'contains', value: 'TODO' }] },
    ] };
  const skill = '# scope-clarify\n\n## 触发条件\n\nTODO: 定义触发边界。\n\n## 执行步骤\n\nTODO: 编写可执行步骤。\n\n## 正反例对照\n\nTODO: 填写真实案例。\n\n## 交付验收清单\n\nTODO: 填写验收条件。\n';
  return {
    'crew.yaml': YAML.stringify(manifest), 'workflow.yaml': YAML.stringify(workflow),
    'evals/promptfooconfig.yaml': YAML.stringify(evaluation),
    'roles/coordinator/IDENTITY.md': '# 团队协调员\n\nTODO: 定义角色身份与职责。\n',
    'roles/coordinator/SOUL.md': '# 工作原则\n\nTODO: 定义决策原则。\n',
    'roles/coordinator/AGENTS.md': '# 操作边界\n\nTODO: 定义工作区读写边界。\n',
    'roles/coordinator/wiki/WIKI.md': '# 私有知识库\n\nTODO: 整理可靠资料。\n',
    'roles/coordinator/wiki/index.md': '# 索引\n\nTODO: 维护知识入口。\n',
    'roles/coordinator/skills/scope-clarify/SKILL.md': skill,
  };
}

export async function initCrewPack(id: string, crewsRoot: string, templateDir?: string): Promise<{ packDir: string; ready: false }> {
  if (!packId.test(id)) throw new Error('CREWPACK_ID_INVALID');
  const root = await crewsDirectory(crewsRoot);
  const destination = path.join(root, id);
  if (await exists(destination)) throw new Error('CREWPACK_ALREADY_EXISTS');
  const stage = await mkdtemp(path.join(root, `.${id}.staging-`));
  try {
    let files: Record<string, Uint8Array | string>;
    if (templateDir) {
      const template = await loadCrewPack(path.resolve(templateDir));
      files = Object.fromEntries((await collectPackFiles(template.dir)).map((file) => [file.path, file.bytes]));
      const manifest = { ...template.manifest, id, name: `${id} 草稿`, executionMode: 'reference-only' as const };
      files['crew.yaml'] = YAML.stringify(manifest);
    } else files = starterPackFiles(id);
    for (const [relative, body] of Object.entries(files)) await writeStage(stage, relative, body);
    await loadCrewPack(stage);
    if (await exists(destination)) throw new Error('CREWPACK_ALREADY_EXISTS');
    await rename(stage, destination);
    return { packDir: destination, ready: false };
  } finally { if (await exists(stage)) await rm(stage, { recursive: true, force: true }); }
}

// The admin runtime may only mutate its own crews/<packId>/ subtree. It uses
// the same starter files as the CLI, but creates the destination exclusively
// instead of staging a sibling under crews/.
export async function initCrewPackLocal(id: string, crewsRoot: string): Promise<{ packDir: string; ready: false }> {
  if (!packId.test(id)) throw new Error('CREWPACK_ID_INVALID');
  const root = await crewsDirectory(crewsRoot);
  const destination = path.join(root, id);
  try { await mkdir(destination, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('CREWPACK_ALREADY_EXISTS');
    throw error;
  }
  try {
    for (const [relative, body] of Object.entries(starterPackFiles(id))) await writeStage(destination, relative, body);
    await loadCrewPack(destination);
    return { packDir: destination, ready: false };
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
}

export async function packRelease(packDir: string, reportPath: string, outputPath: string,
  options?: { allowExpiredReport?: boolean; expectedReportSha256?: string; host?: HostEnvironment;
    availableRuntimes?: ReadonlySet<string> }): Promise<{ outputPath: string; archiveSha256: string; reportSha256: string; evalPassed: true; evaluationScope: typeof evaluationScope }> {
  const pack = await loadCrewPack(path.resolve(packDir));
  const assets = await validatePackAssets(pack);
  const execution = doctorCheckExecution(pack, options?.availableRuntimes ?? runtimeCapabilities(options?.host));
  if (!assets.ok || !execution.ok) throw new Error(`PACK_NOT_READY: ${[...assets.issues, ...execution.issues].join('; ')}`);
  const files = await collectPackFiles(pack.dir);
  const reportBytes = await readFile(path.resolve(reportPath));
  const reportSha256 = sha256(reportBytes);
  if (options?.expectedReportSha256 && reportSha256 !== options.expectedReportSha256) throw new Error('FORGE_REPORT_CHANGED');
  const report = JSON.parse(reportBytes.toString('utf8')) as EvalReport;
  await verifyEvalReport(report, !options?.allowExpiredReport);
  const contentHash = packContentHash(files);
  const evalFile = files.find((file) => file.path === 'evals/promptfooconfig.yaml');
  if (!evalFile || report.packHash !== contentHash || report.configHash !== evalFile.sha256 ||
    report.packId !== pack.manifest.id || report.packVersion !== pack.manifest.version) throw new Error('PACK_EVAL_REPORT_MISMATCH');
  const harness = await runPackHarness(pack);
  if (report.harnessHash !== harness.harnessHash || JSON.stringify(report.nodeEvidence) !== JSON.stringify(harness.nodes) ||
    JSON.stringify(report.successPath) !== JSON.stringify(harness.successPath)) throw new Error('PACK_HARNESS_REPORT_MISMATCH');
  const lock = { schemaVersion: 2, packId: pack.manifest.id, version: pack.manifest.version, evalPassed: true,
    packContentHash: contentHash, reportSha256,
    files: files.map(({ path: name, bytes, sha256: digest }) => ({ path: name, size: bytes.length, sha256: digest })) };
  const archive = buildPackArchive(files, lock, { 'crewpack.eval.json': reportBytes });
  const destination = path.resolve(outputPath);
  if (!destination.endsWith('.crew.zip') || destination.startsWith(`${pack.dir}${path.sep}`)) throw new Error('PACK_OUTPUT_INVALID');
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, archive, { flag: 'wx', mode: 0o600 });
  return { outputPath: destination, archiveSha256: sha256(archive), reportSha256, evalPassed: true, evaluationScope };
}

export async function installCrewPack(archivePath: string, host: HostEnvironment, crewsRoot: string,
  availableRuntimes?: ReadonlySet<string>): Promise<{ packDir: string; packId: string; version: string; evaluationScope: typeof evaluationScope }> {
  const bytes = await readFile(path.resolve(archivePath));
  return installCrewPackBytes(bytes, host, crewsRoot, availableRuntimes);
}

// Runtime activation passes the exact archive bytes whose release SHA it
// checked, so a file replacement between verification and extraction cannot
// change the installed team.
export async function installCrewPackBytes(bytes: Uint8Array, host: HostEnvironment, crewsRoot: string,
  availableRuntimes?: ReadonlySet<string>): Promise<{ packDir: string; packId: string; version: string; evaluationScope: typeof evaluationScope }> {
  const result = await doctorArchiveBytes(bytes, host, availableRuntimes);
  if (!result.ok || !result.packId || !result.version || !result.evalPassed) throw new Error(`CREWPACK_INSTALL_REJECTED: ${result.issues.join('; ')}`);
  const root = await crewsDirectory(crewsRoot);
  const destination = path.join(root, result.packId);
  if (await exists(destination)) throw new Error('CREWPACK_ALREADY_EXISTS');
  const stage = await mkdtemp(path.join(root, `.${result.packId}.staging-${randomUUID().slice(0, 8)}-`));
  try {
    for (const [relative, body] of Object.entries(unzipSync(bytes))) {
      await writeStage(stage, relative, body);
      if (sha256(await readFile(path.join(stage, relative))) !== sha256(body)) throw new Error('CREWPACK_INSTALL_CONTENT_CHANGED');
    }
    const installed = await loadCrewPack(stage);
    if (installed.manifest.id !== result.packId || installed.manifest.version !== result.version) throw new Error('CREWPACK_INSTALL_CONTENT_CHANGED');
    if (await exists(destination)) throw new Error('CREWPACK_ALREADY_EXISTS');
    await rename(stage, destination);
    return { packDir: destination, packId: result.packId, version: result.version, evaluationScope };
  } finally { if (await exists(stage)) await rm(stage, { recursive: true, force: true }); }
}
