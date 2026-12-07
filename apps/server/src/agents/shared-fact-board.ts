import { randomUUID } from 'node:crypto';
import { constants, lstatSync, mkdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { assertSafePath, roleAllowsArtifact } from '../../../../packages/core-guard/src/access.js';
import type { CrewPack, RoleDefinition, WorkflowNode } from '../../../../packages/protocol/src/crew.js';
import type { AuditDefect } from '../engine/audit-verdict.js';
import { redactSandboxFailureExcerpt } from '../sandbox/docker-node.js';
import type { CrewDb } from '../store/db.js';

export const SHARED_FACT_BOARD_SCHEMA_VERSION = 1;
export const SHARED_FACT_BOARD_MAX_BYTES = 24_000;
const SAFE_PROJECT_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

export interface FactBoardDecision {
  gateId: string;
  seq: number;
  decision: 'approve';
  actorId: string;
  answers: Record<string, string>;
  decidedAt: string;
}

export interface FactBoardSourceEntry {
  sourceId: string;
  filename: string;
  sha256: string;
  mimeType?: string;
  summary: string;
}

export interface FactBoardDefect extends AuditDefect {
  reportedAtSeq: number;
  nodeId: string;
}

export interface FactBoardArtifactEntry {
  id: string;
  path: string;
  revision: number;
  sha256: string;
  bytes: number;
  createdByAgent?: string;
}

export interface FactBoardBlackBoxProbeCheck {
  id: string;
  phase: string;
  status: 'passed' | 'failed' | 'unevaluable';
  reasonCode: string;
  method: string;
  path: string;
  httpStatus?: number;
}

export interface FactBoardBlackBoxProbe {
  specId: string;
  verdict: 'passed' | 'failed' | 'unevaluable';
  failedRequired: string[];
  checks: FactBoardBlackBoxProbeCheck[];
  infrastructureError?: string;
  sourceHash?: string;
  recordedAt: string;
}

export interface SharedFactBoardData {
  schemaVersion: 1;
  projectId: string;
  packId: string;
  packVersion: string;
  packHash: string;
  status: string;
  currentNodeId: string;
  updatedAt: string;
  approvedDecisions: FactBoardDecision[];
  sourceIndex: FactBoardSourceEntry[];
  activeDefects: FactBoardDefect[];
  artifactManifest: FactBoardArtifactEntry[];
  blackBoxProbe?: FactBoardBlackBoxProbe;
}

function assertProjectId(projectId: string): void {
  if (!SAFE_PROJECT_ID.test(projectId)) throw new Error('FACT_BOARD_PROJECT_ID_UNSAFE');
}

function boundedText(value: string, maxChars: number): string {
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1))}…`;
}

function sanitizeAnswers(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(key) || typeof value !== 'string') continue;
    result[key] = boundedText(redactSandboxFailureExcerpt(value, [], 300), 300);
    if (Object.keys(result).length >= 16) break;
  }
  return result;
}

export function sharedFactBoardPath(repoRoot: string, projectId: string): string {
  assertProjectId(projectId);
  return path.join(repoRoot, 'workspace', projectId, 'context', 'board.json');
}

function enforceBoardByteLimit(board: SharedFactBoardData): SharedFactBoardData {
  const fits = (candidate: SharedFactBoardData) =>
    Buffer.byteLength(JSON.stringify(candidate, null, 2), 'utf8') <= SHARED_FACT_BOARD_MAX_BYTES;
  if (fits(board)) return board;

  const trimmed: SharedFactBoardData = structuredClone(board);
  for (const source of trimmed.sourceIndex) source.summary = boundedText(source.summary, 80);
  if (fits(trimmed)) return trimmed;

  for (const defect of trimmed.activeDefects) {
    defect.summary = boundedText(defect.summary, 140);
    if (defect.reproduction) defect.reproduction = boundedText(defect.reproduction, 100);
  }
  if (fits(trimmed)) return trimmed;

  if (trimmed.blackBoxProbe) trimmed.blackBoxProbe.checks = trimmed.blackBoxProbe.checks.slice(0, 8);
  trimmed.sourceIndex = trimmed.sourceIndex.slice(0, 8);
  trimmed.approvedDecisions = trimmed.approvedDecisions.slice(-6);
  if (fits(trimmed)) return trimmed;

  for (const source of trimmed.sourceIndex) source.summary = '';
  trimmed.activeDefects = trimmed.activeDefects.slice(0, 8);
  return trimmed;
}

export function buildSharedFactBoardSync(
  db: CrewDb,
  repoRoot: string,
  projectId: string,
  pack?: CrewPack,
): SharedFactBoardData {
  assertProjectId(projectId);
  const project = db.getProject(projectId);
  if (!project) throw new Error('PROJECT_NOT_FOUND');

  const gateRows = db.raw.prepare(`SELECT seq,payload_json,created_at FROM project_events
    WHERE project_id=? AND kind='gate_decision' ORDER BY seq ASC`)
    .all(projectId) as Array<{ seq: number; payload_json: string; created_at: string }>;
  const decisionByGate = new Map<string, FactBoardDecision>();
  for (const row of gateRows) {
    let payload: { nodeId?: unknown; actorId?: unknown; decision?: unknown; answers?: unknown };
    try { payload = JSON.parse(row.payload_json) as typeof payload; } catch { continue; }
    if (typeof payload.nodeId !== 'string' || !payload.nodeId) continue;
    if (payload.actorId !== project.owner_union_id) continue;
    if (payload.decision === 'approve') {
      decisionByGate.delete(payload.nodeId);
      decisionByGate.set(payload.nodeId, {
        gateId: payload.nodeId,
        seq: row.seq,
        decision: 'approve',
        actorId: project.owner_union_id,
        answers: sanitizeAnswers(payload.answers),
        decidedAt: row.created_at,
      });
    } else if (payload.decision === 'reject') {
      decisionByGate.delete(payload.nodeId);
    }
  }
  const approvedDecisions = [...decisionByGate.values()].slice(-12);

  const sourceRows = db.raw.prepare(`SELECT l.source_id,l.original_name,l.locator,l.content_sha256,l.detected_mime,c.parsed_markdown
    FROM source_ledger l LEFT JOIN media_parse_cache c ON c.cache_key=l.cache_key
    WHERE l.project_id=? AND l.status='ready'
    ORDER BY l.fetched_at DESC,l.rowid DESC LIMIT 16`)
    .all(projectId) as Array<{
      source_id: string;
      original_name: string | null;
      locator: string;
      content_sha256: string;
      detected_mime: string | null;
      parsed_markdown: string | null;
    }>;
  const sourceIndex: FactBoardSourceEntry[] = sourceRows.map((row) => ({
    sourceId: row.source_id,
    filename: boundedText(row.original_name ?? row.locator ?? 'attachment', 120),
    sha256: row.content_sha256,
    ...(row.detected_mime ? { mimeType: row.detected_mime } : {}),
    summary: row.parsed_markdown
      ? boundedText(redactSandboxFailureExcerpt(row.parsed_markdown, [], 240), 240)
      : '',
  }));

  const reviewNodeIds = new Set(
    (pack?.workflow.nodes ?? []).filter((node) => node.type === 'review').map((node) => node.id),
  );
  const reviewOnPass = new Map(
    (pack?.workflow.nodes ?? [])
      .filter((node) => node.type === 'review' && node.onPass)
      .map((node) => [node.id, node.onPass!]),
  );
  const auditEvents = db.raw.prepare(`SELECT seq,kind,payload_json FROM project_events
    WHERE project_id=? AND kind IN ('audit_blocked','audit_passed','audit_p2_converged','step_completed')
    ORDER BY seq ASC`)
    .all(projectId) as Array<{ seq: number; kind: string; payload_json: string }>;
  let activeDefects: FactBoardDefect[] = [];
  for (const ev of auditEvents) {
    let payload: Record<string, unknown>;
    try { payload = JSON.parse(ev.payload_json) as Record<string, unknown>; } catch { continue; }
    if (ev.kind === 'audit_blocked') {
      const nodeId = typeof payload.nodeId === 'string' ? payload.nodeId : 'independent_audit';
      const rawDefects = Array.isArray(payload.defects) ? payload.defects : [];
      const normalized: FactBoardDefect[] = [];
      for (const item of rawDefects) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const d = item as Record<string, unknown>;
        const severity = d.severity === 'P0' || d.severity === 'P1' ? d.severity : undefined;
        const summary = typeof d.summary === 'string' ? boundedText(d.summary, 320) : '';
        if (!severity || !summary) continue;
        normalized.push({
          id: typeof d.id === 'string' && d.id ? d.id.slice(0, 40) : `${severity}-${normalized.length + 1}`,
          severity,
          summary,
          ...(typeof d.path === 'string' && d.path ? { path: d.path.slice(0, 160) } : {}),
          ...(typeof d.reproduction === 'string' && d.reproduction ? { reproduction: boundedText(d.reproduction, 240) } : {}),
          reportedAtSeq: ev.seq,
          nodeId,
        });
        if (normalized.length >= 16) break;
      }
      if (!normalized.length) {
        const fallbackSummary = typeof payload.summary === 'string' && payload.summary.trim()
          ? boundedText(payload.summary, 320)
          : 'Independent audit blocked; review audit report for blocking defects.';
        normalized.push({
          id: 'P1-1',
          severity: 'P1',
          summary: fallbackSummary,
          reportedAtSeq: ev.seq,
          nodeId,
        });
      }
      activeDefects = normalized;
    } else if (ev.kind === 'audit_passed' || ev.kind === 'audit_p2_converged') {
      activeDefects = [];
    } else if (ev.kind === 'step_completed') {
      const nodeId = typeof payload.nodeId === 'string' ? payload.nodeId : '';
      const next = typeof payload.next === 'string' ? payload.next : '';
      if (reviewNodeIds.has(nodeId) && reviewOnPass.get(nodeId) === next) {
        activeDefects = [];
      }
    }
  }

  const revisionRows = db.raw.prepare(`SELECT a.artifact_id,a.rel_path,a.version,a.content_sha256,a.created_by_agent
    FROM artifact_revisions a
    INNER JOIN (
      SELECT artifact_id, MAX(version) AS max_ver
      FROM artifact_revisions
      WHERE project_id=?
      GROUP BY artifact_id
    ) latest ON a.artifact_id=latest.artifact_id AND a.version=latest.max_ver
    WHERE a.project_id=?
    ORDER BY a.artifact_id ASC`)
    .all(projectId, projectId) as Array<{
      artifact_id: string;
      rel_path: string;
      version: number;
      content_sha256: string;
      created_by_agent: string;
    }>;
  const artifactsDir = path.join(repoRoot, 'workspace', projectId, 'artifacts');
  const artifactManifest: FactBoardArtifactEntry[] = revisionRows.map((row) => {
    let bytes = 0;
    try {
      const realArtifacts = realpathSync(artifactsDir);
      const candidate = path.resolve(realArtifacts, row.rel_path);
      if (candidate.startsWith(`${realArtifacts}${path.sep}`)) {
        const info = statSync(candidate);
        if (info.isFile()) bytes = info.size;
      }
    } catch { /* artifact file may not exist on disk in synthetic DB-only fixtures */ }
    return {
      id: row.artifact_id,
      path: row.rel_path,
      revision: row.version,
      sha256: row.content_sha256,
      bytes,
      createdByAgent: row.created_by_agent,
    };
  });

  const probeRow = db.raw.prepare(`SELECT payload_json,created_at FROM project_events
    WHERE project_id=? AND kind='blackbox_acceptance_probe' ORDER BY seq DESC LIMIT 1`)
    .get(projectId) as { payload_json: string; created_at: string } | undefined;
  let blackBoxProbe: FactBoardBlackBoxProbe | undefined;
  if (probeRow) {
    try {
      const payload = JSON.parse(probeRow.payload_json) as Record<string, unknown>;
      const verdict = payload.verdict === 'passed' || payload.verdict === 'failed' || payload.verdict === 'unevaluable'
        ? payload.verdict : undefined;
      if (verdict) {
        const checks = (Array.isArray(payload.checks) ? payload.checks : [])
          .slice(0, 20)
          .flatMap((raw) => {
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
            const item = raw as Record<string, unknown>;
            const status: FactBoardBlackBoxProbeCheck['status'] | undefined =
              item.status === 'passed' || item.status === 'failed' || item.status === 'unevaluable' ? item.status : undefined;
            if (!status || typeof item.id !== 'string') return [];
            const observed = item.observed && typeof item.observed === 'object'
              ? item.observed as Record<string, unknown> : undefined;
            return [{
              id: item.id.slice(0, 80),
              phase: typeof item.phase === 'string' ? item.phase.slice(0, 80) : 'default',
              status,
              reasonCode: typeof item.reasonCode === 'string' ? item.reasonCode.slice(0, 80) : 'UNKNOWN',
              method: typeof observed?.method === 'string' ? observed.method : (typeof item.method === 'string' ? item.method : 'GET'),
              path: typeof observed?.path === 'string' ? observed.path.slice(0, 200) : (typeof item.path === 'string' ? item.path.slice(0, 200) : '/'),
              ...(typeof observed?.status === 'number' ? { httpStatus: observed.status }
                : typeof item.httpStatus === 'number' ? { httpStatus: item.httpStatus } : {}),
            }];
          });
        blackBoxProbe = {
          specId: typeof payload.specId === 'string' ? payload.specId.slice(0, 80) : 'acceptance',
          verdict,
          failedRequired: (Array.isArray(payload.failedRequired) ? payload.failedRequired : [])
            .filter((v): v is string => typeof v === 'string')
            .slice(0, 20),
          checks,
          ...(typeof payload.infrastructureError === 'string' ? { infrastructureError: payload.infrastructureError.slice(0, 120) } : {}),
          ...(typeof payload.sourceHash === 'string' ? { sourceHash: payload.sourceHash } : {}),
          recordedAt: probeRow.created_at,
        };
      }
    } catch { /* ignore malformed historical event */ }
  }

  return enforceBoardByteLimit({
    schemaVersion: SHARED_FACT_BOARD_SCHEMA_VERSION,
    projectId: project.id,
    packId: project.pack_id,
    packVersion: project.pack_version,
    packHash: project.pack_hash,
    status: project.status,
    currentNodeId: project.current_node_id,
    updatedAt: new Date().toISOString(),
    approvedDecisions,
    sourceIndex,
    activeDefects,
    artifactManifest,
    ...(blackBoxProbe ? { blackBoxProbe } : {}),
  });
}

export function syncSharedFactBoardSync(
  db: CrewDb,
  repoRoot: string,
  projectId: string,
  pack?: CrewPack,
): SharedFactBoardData {
  assertProjectId(projectId);
  const board = buildSharedFactBoardSync(db, repoRoot, projectId, pack);
  const workspaceRoot = path.join(repoRoot, 'workspace');
  mkdirSync(workspaceRoot, { recursive: true });
  const realWorkspace = realpathSync(workspaceRoot);
  const projectDir = path.join(realWorkspace, projectId);
  try {
    if (lstatSync(projectDir).isSymbolicLink()) throw new Error('FACT_BOARD_SYMLINK');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  mkdirSync(projectDir, { recursive: true });
  const contextDir = path.join(projectDir, 'context');
  try {
    if (lstatSync(contextDir).isSymbolicLink()) throw new Error('FACT_BOARD_SYMLINK');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  mkdirSync(contextDir, { recursive: true });
  const targetFile = path.join(contextDir, 'board.json');
  try {
    if (lstatSync(targetFile).isSymbolicLink()) throw new Error('FACT_BOARD_SYMLINK');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const tempFile = path.join(contextDir, `.board.${randomUUID()}.tmp`);
  const payload = `${JSON.stringify(board, null, 2)}\n`;
  if (Buffer.byteLength(payload, 'utf8') > SHARED_FACT_BOARD_MAX_BYTES) {
    throw new Error('FACT_BOARD_TOO_LARGE');
  }
  try {
    writeFileSync(tempFile, payload, { encoding: 'utf8', mode: 0o600 });
    renameSync(tempFile, targetFile);
  } catch (error) {
    try { unlinkSync(tempFile); } catch { /* ignore */ }
    throw error;
  }
  return board;
}

export async function syncSharedFactBoard(
  db: CrewDb,
  repoRoot: string,
  projectId: string,
  pack?: CrewPack,
): Promise<SharedFactBoardData> {
  return syncSharedFactBoardSync(db, repoRoot, projectId, pack);
}

export async function readSharedFactBoard(
  repoRoot: string,
  projectId: string,
): Promise<SharedFactBoardData | undefined> {
  assertProjectId(projectId);
  if (typeof constants.O_NOFOLLOW !== 'number' || typeof constants.O_NONBLOCK !== 'number') {
    throw new Error('FACT_BOARD_NOFOLLOW_UNAVAILABLE');
  }
  const workspaceRoot = path.join(repoRoot, 'workspace');
  let targetFile: string;
  try {
    targetFile = await assertSafePath(workspaceRoot, path.join(projectId, 'context', 'board.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let handle;
  try {
    handle = await open(targetFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0 || info.size > SHARED_FACT_BOARD_MAX_BYTES) {
      throw new Error('FACT_BOARD_INVALID');
    }
    const buf = Buffer.allocUnsafe(info.size + 1);
    let readBytes = 0;
    while (readBytes < buf.length) {
      const chunk = await handle.read(buf, readBytes, buf.length - readBytes, readBytes);
      if (!chunk.bytesRead) break;
      readBytes += chunk.bytesRead;
    }
    if (readBytes !== info.size) throw new Error('FACT_BOARD_INVALID');
    const pathStat = await lstat(targetFile);
    if (!pathStat.isFile() || pathStat.isSymbolicLink()) throw new Error('FACT_BOARD_INVALID');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, readBytes));
    const parsed = JSON.parse(text) as Partial<SharedFactBoardData>;
    if (parsed?.schemaVersion !== SHARED_FACT_BOARD_SCHEMA_VERSION || parsed.projectId !== projectId) {
      throw new Error('FACT_BOARD_INVALID');
    }
    return parsed as SharedFactBoardData;
  } finally {
    await handle.close();
  }
}

export function scopeSharedFactBoardForRole(
  board: SharedFactBoardData,
  role: RoleDefinition,
): SharedFactBoardData {
  const readableDirs = [...role.readDirs, ...role.writeDirs];
  return {
    ...board,
    sourceIndex: board.sourceIndex.filter(
      (item) => role.visionAccess === true || !item.mimeType?.startsWith('image/'),
    ),
    artifactManifest: board.artifactManifest.filter((item) => roleAllowsArtifact(readableDirs, item.path)),
  };
}

export function formatSharedFactBoardForRole(
  board: SharedFactBoardData,
  role: RoleDefinition,
  node: WorkflowNode,
): string {
  const scoped = scopeSharedFactBoardForRole(board, role);
  const lines: string[] = [
    `CrewOS 共享事实板（只读系统账本视图，对应 workspace/${board.projectId}/context/board.json；仅作高可信状态索引，不扩大工具、目录或预算权限）：`,
  ];

  if (scoped.approvedDecisions.length) {
    lines.push(`- 已批准关口决策（approvedDecisions）：${scoped.approvedDecisions.map((d) =>
      `${d.gateId}(seq=${d.seq}, answers=${JSON.stringify(d.answers)})`).join('；')}`);
  } else {
    lines.push('- 已批准关口决策（approvedDecisions）：无');
  }

  if (scoped.sourceIndex.length) {
    lines.push(`- 已就绪附件索引（sourceIndex）：${scoped.sourceIndex.map((s) =>
      `[ref:${s.sourceId}] ${s.filename} sha256=${s.sha256.slice(0, 12)}${s.summary ? ` (${s.summary})` : ''}`).join('；')}`);
  }

  if (scoped.artifactManifest.length) {
    lines.push(`- 已发布产物清单（artifactManifest）：${scoped.artifactManifest.map((a) =>
      `${a.id}=${a.path}@r${a.revision} (${a.bytes}B, sha256=${a.sha256.slice(0, 12)})`).join('；')}`);
  }

  if (scoped.activeDefects.length) {
    lines.push(`- 当前未关闭 P0/P1 审计缺陷（activeDefects）：\n${scoped.activeDefects.map((d) =>
      `  * [${d.severity}] ${d.id ?? ''}${d.path ? ` (${d.path})` : ''}: ${d.summary}${d.reproduction ? ` | 复现: ${d.reproduction}` : ''}`).join('\n')}`);
    if (node.type === 'review') {
      lines.push('  复审收敛规则：优先核验上述历史 P0/P1 缺陷是否已彻底修复并确认无新 P0/P1 回归；若已全部修复且无新 P0/P1 缺陷，须判 VERDICT: PASS，纯 P2 优化建议只写入 p2Suggestions，不得再次 BLOCK。');
    }
  }

  if (scoped.blackBoxProbe) {
    const p = scoped.blackBoxProbe;
    const failedDetail = p.checks
      .filter((c) => c.status !== 'passed')
      .map((c) => `${c.id}[${c.method} ${c.path} -> ${c.httpStatus ?? 'err'} ${c.reasonCode}]`)
      .join('；');
    lines.push(`- 独立黑盒验收探针客观回执（blackBoxProbe）：specId=${p.specId}, verdict=${p.verdict}, checks=${p.checks.length}, failedRequired=[${p.failedRequired.join(', ')}]${p.infrastructureError ? `, infrastructureError=${p.infrastructureError}` : ''}${p.sourceHash ? `, sourceHash=${p.sourceHash}` : ''}${failedDetail ? `\n  失败/不可评估项：${failedDetail}` : ''}`);
    if (node.type === 'review' && p.verdict === 'failed') {
      lines.push('  客观运行事实：黑盒探针存在必选项失败（failedRequired 非空），对应契约/安全/持久化行为未通过实测，不得忽略此证据判 PASS。');
    }
  }

  return lines.join('\n');
}
