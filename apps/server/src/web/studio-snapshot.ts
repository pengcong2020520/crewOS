import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import type { CrewDb } from '../store/db.js';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import { hashPack } from '../../../../packages/protocol/src/hash.js';
import { loadCrewPack } from '../../../../packages/protocol/src/crew.js';
import { loadRoleProfile } from '../agents/role-profile.js';
import { verifyEvalReport, type EvalReport } from '../../../../packages/cli/src/eval.js';
import { collectPackFiles, packContentHash, sha256 } from '../../../../packages/cli/src/pack.js';

function text(value: unknown, limit = 4000): string {
  // Bounded preview protection for known credential forms; published packs must still contain no credentials.
  return String(value ?? '').slice(0, limit + 4096)
    .replace(/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g, '[私钥已隐藏]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9_.-]{12,})/gi, '[凭据已隐藏]')
    .replace(/(["']?)(\b(?:[a-z][a-z0-9]*[_-])*(?:api[_-]?key|app[_-]?secret|client[_-]?secret|(?:access|refresh|auth)[_-]?token|private[_-]?key|password|secret|token))\1\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/gi,
      '$2: [已隐藏]').slice(0, limit);
}
interface SafeReportSummary { status?: 'unavailable'; total?: number; passed?: number; failures?: number; errors?: number;
  evaluatedAt?: string; evaluationScope?: string; signed?: boolean }
async function snapshotJson(dir: string, file: 'crewpack.eval.json' | 'crewpack.lock.json'): Promise<Buffer> {
  const handle = await open(await assertSafePath(dir, file), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size < 1 || info.size > 256 * 1024) throw new Error('REPORT_SIZE_INVALID');
    const bytes = Buffer.alloc(info.size); let offset = 0;
    while (offset < bytes.length) {
      const chunk = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!chunk.bytesRead) throw new Error('REPORT_SIZE_CHANGED');
      offset += chunk.bytesRead;
    }
    if ((await handle.read(Buffer.alloc(1), 0, 1, offset)).bytesRead) throw new Error('REPORT_SIZE_CHANGED');
    return bytes;
  } finally { await handle.close(); }
}
async function snapshotReport(dir: string, id: string, version: string, runtimeHash: string): Promise<SafeReportSummary> {
  try {
    const reportBytes = await snapshotJson(dir, 'crewpack.eval.json'), lockBytes = await snapshotJson(dir, 'crewpack.lock.json');
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const report = JSON.parse(decoder.decode(reportBytes)) as EvalReport;
    const lock = JSON.parse(decoder.decode(lockBytes)) as { schemaVersion: number; evalPassed: boolean;
      packId: string; version: string; reportSha256: string; packContentHash: string };
    if (lock.schemaVersion !== 2 || lock.evalPassed !== true || lock.packId !== id || lock.version !== version
      || sha256(reportBytes) !== lock.reportSha256 || report.packId !== id || report.packVersion !== version) throw new Error('REPORT_BINDING_INVALID');
    const files = await collectPackFiles(dir);
    if (packContentHash(files) !== lock.packContentHash || report.packHash !== lock.packContentHash
      || report.configHash !== files.find(file => file.path === 'evals/promptfooconfig.yaml')?.sha256) throw new Error('REPORT_BINDING_INVALID');
    await verifyEvalReport(report, false);
    if (await hashPack(dir) !== runtimeHash) throw new Error('PACK_CHANGED_DURING_REPORT_READ');
    return { total: report.total, passed: report.passed, failures: report.failures, errors: report.errors,
      evaluatedAt: text(report.evaluatedAt, 64), evaluationScope: text(report.evaluationScope, 160), signed: true };
  } catch { return { status: 'unavailable' }; }
}

/** Only registered snapshots referenced by this chat; never enumerate mutable drafts. */
export async function studioSnapshot(db: CrewDb, repoRoot: string, chatId: string): Promise<unknown> {
  const channel = db.raw.prepare('SELECT default_pack_id FROM channels WHERE chat_id=?').get(chatId) as { default_pack_id: string } | undefined;
  if (!channel) return { packs: [], unavailable: '本群尚未配置团队。' };
  const projects = db.raw.prepare('SELECT DISTINCT pack_id,pack_version,pack_hash FROM projects WHERE feishu_chat_id=?')
    .all(chatId) as Array<{ pack_id: string; pack_version: string; pack_hash: string }>;
  const rows = db.raw.prepare(`SELECT pack_id,version,pack_hash,storage_dir,status,anti_hollow_passed,eval_passed
    FROM crew_packs WHERE status IN ('active','canary','archived') ORDER BY published_at DESC,rowid DESC`).all() as Array<{
      pack_id: string; version: string; pack_hash: string; storage_dir: string; status: string;
      anti_hollow_passed: number; eval_passed: number;
    }>;
  const visible = rows.filter((row) => row.pack_id === channel.default_pack_id || projects.some((project) =>
    project.pack_id === row.pack_id && project.pack_version === row.version && project.pack_hash === row.pack_hash)).slice(0, 12);
  const packs: unknown[] = [];
  for (const row of visible) {
    const locked = projects.some((project) => project.pack_id === row.pack_id && project.pack_version === row.version && project.pack_hash === row.pack_hash);
    const base = { id: row.pack_id, version: row.version, hash: row.pack_hash,
      objects: [row.pack_id === channel.default_pack_id ? '群默认团队的登记版本' : '', locked ? '项目锁定版本' : ''].filter(Boolean),
      release: { status: row.status, antiHollowPassed: row.anti_hollow_passed === 1, registryEvalPassed: row.eval_passed === 1,
        evalPassed: false, admission: 'unavailable',
        report: { status: 'unavailable' } as SafeReportSummary, editable: false } };
    try {
      const relative = path.relative(repoRoot, path.resolve(row.storage_dir));
      if (!relative.startsWith(`data${path.sep}pack-snapshots${path.sep}`)) throw new Error('SNAPSHOT_ONLY');
      const dir = await assertSafePath(repoRoot, relative);
      if (await hashPack(dir) !== row.pack_hash) throw new Error('PACK_HASH_MISMATCH');
      const pack = await loadCrewPack(dir);
      if (pack.manifest.id !== row.pack_id || pack.manifest.version !== row.version) throw new Error('PACK_ID_MISMATCH');
      base.release.report = await snapshotReport(dir, row.pack_id, row.version, row.pack_hash);
      const roles = await Promise.all(pack.manifest.roles.slice(0, 12).map(async (role) => {
        const profile = await loadRoleProfile(pack, role.id);
        return { id: role.id, name: text(profile.name, 120), runtime: role.runtime,
          identity: text(profile.identity), soul: text(profile.soul), instructions: text(profile.instructions),
          readDirs: role.readDirs, writeDirs: role.writeDirs,
          skills: profile.skills.slice(0, 8).map((skill) => ({ id: skill.id, content: text(skill.content) })),
          wiki: profile.wiki.slice(0, 12).map((page) => ({ path: page.path, content: text(page.content) })) };
      }));
      let cases: unknown[] = [];
      try {
        const body = await readFile(await assertSafePath(dir, 'evals/promptfooconfig.yaml'), 'utf8');
        if (Buffer.byteLength(body) > 200_000) throw new Error('EVAL_CONFIG_TOO_LARGE');
        const config = YAML.parse(body) as { tests?: Array<{ description?: unknown; metadata?: { crewosCase?: unknown }; vars?: { question?: unknown } }> };
        cases = (config.tests ?? []).slice(0, 30).map((item) => ({ description: text(item.description, 300),
          category: text(item.metadata?.crewosCase, 80), question: text(item.vars?.question, 2000) }));
      } catch { /* Explicit empty case list, never expose provider configuration. */ }
      // A registered runtime candidate is runnable without a formal trial. Never upgrade it from
      // the existence of a config, a copied report, or a database flag in isolation.
      if (await hashPack(dir) !== row.pack_hash) throw new Error('PACK_CHANGED_DURING_SNAPSHOT');
      const release = base.release;
      const signed = 'signed' in release.report && release.report.signed === true;
      release.evalPassed = row.status === 'active' && release.antiHollowPassed && release.registryEvalPassed && signed;
      release.admission = row.status === 'archived' ? 'archived'
        : row.status === 'canary' ? 'candidate'
        : release.evalPassed ? 'verified' : 'unverified';
      packs.push({ ...base, roles, workflow: pack.workflow.nodes.map((node) => ({ id: node.id, label: node.label, type: node.type, role: node.role,
        outputs: node.outputs, validators: node.validators, next: node.next, onPass: node.onPass, rejectTarget: node.rejectTarget })), cases });
    } catch { packs.push({ ...base, unavailable: '已登记快照缺失或校验不符，未读取可变目录。' }); }
  }
  return { packs, editing: { enabled: false, reason: '此处只读本群已登记版本；管理员可在另行启用的独立工坊完成草稿编辑、模型评测与发布。' },
    ...(packs.length ? {} : { unavailable: '本群暂无已登记快照；未读取草稿或任意文件。' }) };
}
