import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { CrewPack, WorkflowNode } from '../../../../packages/protocol/src/crew.js';

const safeId = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const maxFileBytes = 60_000;
export const maxBudgetRestartDraftBytes = 80_000;

export interface BudgetRestartDraft {
  sha256: string;
  bytes: number;
  files: Array<{ artifactId: string; content: string; bytes: number }>;
}

// The previous Messages transcript is deliberately not reconstructed. Only
// verified, declared output drafts may be given to a new billable attempt.
export function inspectBudgetRestartDraft(repoRoot: string, projectId: string,
  node: WorkflowNode, pack: CrewPack): BudgetRestartDraft {
  if (!safeId.test(projectId) || !safeId.test(node.id) || !node.role || !safeId.test(node.role)) {
    throw new Error('BUDGET_RESTART_DRAFT_UNSAFE');
  }
  const root = realpathSync(repoRoot);
  const stageRelative = path.join('workspace', projectId, 'roles', node.role, 'scratch', '.agent-tools', node.id);
  const declared = new Map<string, string>();
  for (const id of node.outputs ?? []) {
    const artifact = pack.manifest.artifacts.find((item) => item.id === id);
    if (!artifact || path.isAbsolute(artifact.path) || artifact.path.split(/[\\/]/).some((part) => !part || part === '.' || part === '..')) {
      throw new Error('BUDGET_RESTART_DRAFT_UNSAFE');
    }
    declared.set(artifact.path.replaceAll('\\', '/'), id);
  }
  if (declared.size !== (node.outputs?.length ?? 0)) throw new Error('BUDGET_RESTART_DRAFT_UNSAFE');
  const checked = (relative: string): string | undefined => {
    let cursor = root;
    for (const segment of relative.split(path.sep)) {
      cursor = path.join(cursor, segment);
      try {
        const stat = lstatSync(cursor);
        if (stat.isSymbolicLink()) throw new Error('BUDGET_RESTART_DRAFT_UNSAFE');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      }
    }
    return cursor;
  };
  const stage = checked(stageRelative);
  const digest = createHash('sha256');
  const files: BudgetRestartDraft['files'] = [];
  let bytes = 0;
  if (stage) {
    if (!lstatSync(stage).isDirectory()) throw new Error('BUDGET_RESTART_DRAFT_UNSAFE');
    const discovered = new Map<string, Buffer>();
    const visit = (directory: string, relative = ''): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
        const child = path.join(directory, entry.name);
        if (entry.isSymbolicLink()) throw new Error('BUDGET_RESTART_DRAFT_UNSAFE');
        if (entry.isDirectory()) {
          if (![...declared.keys()].some((rel) => rel.startsWith(`${childRelative}/`))) {
            throw new Error('BUDGET_RESTART_DRAFT_UNSAFE');
          }
          visit(child, childRelative);
          continue;
        }
        if (!entry.isFile() || !declared.has(childRelative)) throw new Error('BUDGET_RESTART_DRAFT_UNSAFE');
        const fd = openSync(child, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        let content: Buffer;
        try {
          const stat = fstatSync(fd);
          if (!stat.isFile()) throw new Error('BUDGET_RESTART_DRAFT_UNSAFE');
          if (stat.size > maxFileBytes || bytes + stat.size > maxBudgetRestartDraftBytes) {
            throw new Error('BUDGET_RESTART_DRAFT_TOO_LARGE');
          }
          const readBuffer = Buffer.allocUnsafe(stat.size + 1);
          let count = 0;
          while (count < readBuffer.length) {
            const chunk = readSync(fd, readBuffer, count, readBuffer.length - count, null);
            if (!chunk) break;
            count += chunk;
          }
          if (count !== stat.size) throw new Error('BUDGET_RESTART_DRAFT_UNSAFE');
          content = readBuffer.subarray(0, count);
        } finally { closeSync(fd); }
        bytes += content.length;
        if (bytes > maxBudgetRestartDraftBytes) {
          throw new Error('BUDGET_RESTART_DRAFT_TOO_LARGE');
        }
        discovered.set(childRelative, content);
      }
    };
    visit(stage);
    for (const [relPath, artifactId] of declared) {
      const buffer = discovered.get(relPath);
      if (!buffer) continue;
      let content: string;
      try { content = new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
      catch { throw new Error('BUDGET_RESTART_DRAFT_UNSAFE'); }
      digest.update(artifactId).update('\0').update(buffer).update('\0');
      files.push({ artifactId, content, bytes: buffer.length });
    }
  }
  return { sha256: digest.digest('hex'), bytes, files };
}
