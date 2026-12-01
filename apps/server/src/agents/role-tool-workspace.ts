import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { CrewPack, WorkflowNode } from '../../../../packages/protocol/src/crew.js';
import { assertSafePath, roleAllowsArtifact, type RoleWorkspace } from '../../../../packages/core-guard/src/access.js';

const maxFileBytes = 60_000;

function checkedText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('TOOL_CONTENT_EMPTY');
  if (Buffer.byteLength(value, 'utf8') > maxFileBytes) throw new Error('TOOL_CONTENT_TOO_LARGE');
  return value;
}

function checkedScratchRelative(rel: string): string {
  if (!rel || path.isAbsolute(rel) || rel.includes('\\') || rel.split('/').some((part) => !part || part === '.' || part === '..' || part.startsWith('.'))) {
    throw new Error('TOOL_SCRATCH_PATH_DENIED');
  }
  return rel;
}

function digest(content: string): string { return createHash('sha256').update(content).digest('hex'); }

export class RoleToolWorkspace {
  readonly stageDir: string;
  private readonly role;
  private readonly outputs = new Map<string, string>();

  constructor(readonly workspace: RoleWorkspace, readonly pack: CrewPack, readonly node: WorkflowNode,
    private readonly wikiReadMode: 'tool' | 'prompt' = 'tool') {
    const role = pack.manifest.roles.find((item) => item.id === node.role);
    if (!role) throw new Error('TOOL_ROLE_NOT_FOUND');
    this.role = role;
    this.stageDir = path.join(workspace.scratchDir, '.agent-tools', node.id);
  }

  async prepare(): Promise<void> { await mkdir(this.stageDir, { recursive: true }); }

  private async scratchPath(rel: string): Promise<string> {
    return assertSafePath(this.workspace.scratchDir, checkedScratchRelative(rel));
  }

  private async outputPath(id: string): Promise<string> {
    if (!this.node.outputs?.includes(id)) throw new Error(`TOOL_OUTPUT_NOT_DECLARED: ${id}`);
    const declaration = this.pack.manifest.artifacts.find((item) => item.id === id);
    if (!declaration || !roleAllowsArtifact(this.role.writeDirs, declaration.path)) throw new Error(`TOOL_OUTPUT_WRITE_DENIED: ${id}`);
    return assertSafePath(this.stageDir, declaration.path);
  }

  async readScratch(rel: string): Promise<string> {
    let content: string;
    try { content = await readFile(await this.scratchPath(rel), 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const wikiHint = this.wikiReadMode === 'tool'
          ? '角色 Wiki 请用 read_file scope=wiki 和声明的 wiki_path'
          : '角色 Wiki 已在提示中，不支持 read_file scope=wiki';
        throw new Error(`TOOL_SCRATCH_FILE_MISSING: scratch 初始为空；${wikiHint}，上游产物请用 input scope 与当前节点声明的 artifact_id。`);
      }
      throw error;
    }
    if (Buffer.byteLength(content, 'utf8') > maxFileBytes) throw new Error('TOOL_READ_TOO_LARGE');
    return content;
  }

  async readInput(id: string): Promise<string> {
    if (!this.node.dependsOnArtifacts?.includes(id)) throw new Error(`TOOL_INPUT_NOT_DECLARED: ${id}`);
    const declaration = this.pack.manifest.artifacts.find((item) => item.id === id);
    if (!declaration || !roleAllowsArtifact(this.role.readDirs, declaration.path)) throw new Error(`TOOL_INPUT_READ_DENIED: ${id}`);
    const content = await readFile(await assertSafePath(this.workspace.artifactsDir, declaration.path), 'utf8');
    if (Buffer.byteLength(content, 'utf8') > maxFileBytes) throw new Error('TOOL_READ_TOO_LARGE');
    return content;
  }

  async readOutput(id: string): Promise<string> {
    let content: string;
    try { content = await readFile(await this.outputPath(id), 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`TOOL_OUTPUT_FILE_MISSING: ${id} 尚未写入；请先用 write_file scope=output artifact_id=${id} 提交草稿，再读取或编辑。`);
      }
      throw error;
    }
    if (Buffer.byteLength(content, 'utf8') > maxFileBytes) throw new Error('TOOL_READ_TOO_LARGE');
    return content;
  }

  async writeScratch(rel: string, value: unknown): Promise<{ sha256: string; bytes: number }> {
    const content = checkedText(value);
    const file = await this.scratchPath(rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, 'utf8');
    return { sha256: digest(content), bytes: Buffer.byteLength(content, 'utf8') };
  }

  async writeOutput(id: string, value: unknown): Promise<{ sha256: string; bytes: number }> {
    const content = checkedText(value);
    const file = await this.outputPath(id);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, 'utf8');
    this.outputs.set(id, content);
    return { sha256: digest(content), bytes: Buffer.byteLength(content, 'utf8') };
  }

  private async edit(file: string, before: unknown, after: unknown): Promise<{ sha256: string; bytes: number }> {
    if (typeof before !== 'string' || !before || typeof after !== 'string') throw new Error('TOOL_EDIT_INVALID');
    const current = await readFile(file, 'utf8');
    if (Buffer.byteLength(current, 'utf8') > maxFileBytes) throw new Error('TOOL_READ_TOO_LARGE');
    const first = current.indexOf(before);
    if (first < 0 || current.indexOf(before, first + before.length) >= 0) throw new Error('TOOL_EDIT_ANCHOR_NOT_UNIQUE');
    const content = checkedText(current.slice(0, first) + after + current.slice(first + before.length));
    await writeFile(file, content, 'utf8');
    return { sha256: digest(content), bytes: Buffer.byteLength(content, 'utf8') };
  }

  async editScratch(rel: string, before: unknown, after: unknown): Promise<{ sha256: string; bytes: number }> {
    return this.edit(await this.scratchPath(rel), before, after);
  }

  async editOutput(id: string, before: unknown, after: unknown): Promise<{ sha256: string; bytes: number }> {
    const file = await this.outputPath(id);
    const result = await this.edit(file, before, after);
    this.outputs.set(id, await readFile(file, 'utf8'));
    return result;
  }

  submittedOutputs(): Record<string, string> { return Object.fromEntries(this.outputs); }
}
