import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { CrewPack, WorkflowNode } from '../../../../packages/protocol/src/crew.js';
import { assertSafePath, roleAllowsArtifact, type RoleWorkspace } from '../../../../packages/core-guard/src/access.js';

const maxFileBytes = 60_000;
const safeNodeId = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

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

function checkedOutputRelative(rel: string): string {
  if (!rel || path.isAbsolute(rel) || rel.includes('\\') ||
    rel.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('TOOL_OUTPUT_PATH_UNSAFE');
  }
  return rel;
}

function digest(content: string): string { return createHash('sha256').update(content).digest('hex'); }

export class RoleToolWorkspace {
  readonly stageDir: string;
  private readonly role;
  private readonly outputs = new Map<string, string>();

  constructor(readonly workspace: RoleWorkspace, readonly pack: CrewPack, readonly node: WorkflowNode) {
    if (!safeNodeId.test(node.id)) throw new Error('TOOL_NODE_ID_UNSAFE');
    const role = pack.manifest.roles.find((item) => item.id === node.role);
    if (!role) throw new Error('TOOL_ROLE_NOT_FOUND');
    this.role = role;
    this.stageDir = path.join(workspace.scratchDir, '.agent-tools', node.id);
  }

  async prepare(): Promise<void> {
    const parentRel = '.agent-tools';
    const stageRel = path.join(parentRel, this.node.id);
    const parent = await assertSafePath(this.workspace.scratchDir, parentRel);
    try { await mkdir(parent); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const checkedParent = await assertSafePath(this.workspace.scratchDir, parentRel);
    if (!(await lstat(checkedParent)).isDirectory()) throw new Error('TOOL_STAGE_DIR_INVALID');
    const stage = await assertSafePath(this.workspace.scratchDir, stageRel);
    try { await mkdir(stage); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const checkedStage = await assertSafePath(this.workspace.scratchDir, stageRel);
    if (!(await lstat(checkedStage)).isDirectory()) throw new Error('TOOL_STAGE_DIR_INVALID');
  }

  private async scratchPath(rel: string): Promise<string> {
    return assertSafePath(this.workspace.scratchDir, checkedScratchRelative(rel));
  }

  private async outputPath(id: string): Promise<string> {
    if (!this.node.outputs?.includes(id)) throw new Error(`TOOL_OUTPUT_NOT_DECLARED: ${id}`);
    const declaration = this.pack.manifest.artifacts.find((item) => item.id === id);
    if (!declaration) throw new Error(`TOOL_OUTPUT_WRITE_DENIED: ${id}`);
    const relative = checkedOutputRelative(declaration.path);
    if (!roleAllowsArtifact(this.role.writeDirs, relative)) throw new Error(`TOOL_OUTPUT_WRITE_DENIED: ${id}`);
    return assertSafePath(this.workspace.scratchDir, path.join('.agent-tools', this.node.id, relative));
  }

  async readScratch(rel: string): Promise<string> {
    let content: string;
    try { content = await readFile(await this.scratchPath(rel), 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error('TOOL_SCRATCH_FILE_MISSING: scratch 初始为空；角色 Wiki 请用 read_file scope=wiki 和声明的 wiki_path，上游产物请用 input scope 与 artifact_id。');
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
    return (await this.inspectOutput(id)).content;
  }

  async inspectOutput(id: string): Promise<{ content: string; sha256: string; bytes: number }> {
    const file = await this.outputPath(id);
    if (typeof constants.O_NOFOLLOW !== 'number' || typeof constants.O_NONBLOCK !== 'number') {
      throw new Error('TOOL_OUTPUT_NOFOLLOW_UNAVAILABLE');
    }
    let handle;
    try { handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`TOOL_OUTPUT_FILE_MISSING: ${id} 没有当前节点隔离草稿；请先用 write_file scope=output artifact_id=${id} 写入。`);
      }
      throw error;
    }
    try {
      const initial = await handle.stat();
      if (!initial.isFile()) throw new Error('TOOL_OUTPUT_FILE_INVALID');
      if (initial.size > maxFileBytes) throw new Error('TOOL_READ_TOO_LARGE');
      const buffer = Buffer.allocUnsafe(maxFileBytes + 1);
      let bytes = 0;
      while (bytes < buffer.length) {
        const read = await handle.read(buffer, bytes, buffer.length - bytes, bytes);
        if (!read.bytesRead) break;
        bytes += read.bytesRead;
      }
      if (bytes > maxFileBytes) throw new Error('TOOL_READ_TOO_LARGE');
      const after = await handle.stat();
      const checked = await this.outputPath(id);
      const current = await lstat(checked);
      if (!current.isFile() || after.dev !== initial.dev || after.ino !== initial.ino ||
        current.dev !== initial.dev || current.ino !== initial.ino || after.size !== bytes || current.size !== bytes ||
        after.mtimeMs !== initial.mtimeMs || current.mtimeMs !== initial.mtimeMs) {
        throw new Error('TOOL_OUTPUT_CHANGED_DURING_READ');
      }
      const raw = buffer.subarray(0, bytes);
      let content: string;
      try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw); }
      catch { throw new Error('TOOL_OUTPUT_INVALID_UTF8'); }
      if (!Buffer.from(content, 'utf8').equals(raw)) throw new Error('TOOL_OUTPUT_INVALID_UTF8');
      return { content, sha256: createHash('sha256').update(raw).digest('hex'), bytes };
    } finally { await handle.close(); }
  }

  async adoptOutput(id: string, expectedSha256: string): Promise<{ sha256: string; bytes: number }> {
    if (typeof expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedSha256)) {
      throw new Error('TOOL_OUTPUT_SHA_INVALID');
    }
    const snapshot = await this.inspectOutput(id);
    if (!snapshot.content.trim()) throw new Error('TOOL_CONTENT_EMPTY');
    if (snapshot.sha256 !== expectedSha256.toLowerCase()) throw new Error('TOOL_OUTPUT_SHA_MISMATCH');
    this.outputs.set(id, snapshot.content);
    return { sha256: snapshot.sha256, bytes: snapshot.bytes };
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
