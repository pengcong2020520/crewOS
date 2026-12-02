import { readFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import type { CrewDb } from '../store/db.js';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import { hashPack } from '../../../../packages/protocol/src/hash.js';
import { loadCrewPack } from '../../../../packages/protocol/src/crew.js';
import { loadRoleProfile } from '../agents/role-profile.js';

function text(value: unknown, limit = 4000): string {
  // Bounded preview protection for known credential forms; published packs must still contain no credentials.
  return String(value ?? '').slice(0, limit + 4096)
    .replace(/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g, '[私钥已隐藏]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9_.-]{12,})/gi, '[凭据已隐藏]')
    .replace(/(["']?)(\b(?:[a-z][a-z0-9]*[_-])*(?:api[_-]?key|app[_-]?secret|client[_-]?secret|(?:access|refresh|auth)[_-]?token|private[_-]?key|password|secret|token))\1\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/gi,
      '$2: [已隐藏]').slice(0, limit);
}
function reportSummary(raw: string | null): unknown {
  try {
    const value = JSON.parse(raw ?? '{}') as Record<string, unknown>;
    const number = (key: string) => typeof value[key] === 'number' && Number.isFinite(value[key]) ? value[key] : undefined;
    return { total: number('total'), passed: number('passed'), failures: number('failures'), errors: number('errors'),
      evaluatedAt: typeof value.evaluatedAt === 'string' ? text(value.evaluatedAt, 64) : undefined,
      scope: typeof value.evaluationScope === 'string' ? text(value.evaluationScope, 160) : undefined,
      signed: typeof value.signature === 'string' && value.signature.length > 0 };
  } catch { return { status: 'unavailable' }; }
}

/** Only registered snapshots referenced by this chat; never enumerate mutable drafts. */
export async function studioSnapshot(db: CrewDb, repoRoot: string, chatId: string): Promise<unknown> {
  const channel = db.raw.prepare('SELECT default_pack_id FROM channels WHERE chat_id=?').get(chatId) as { default_pack_id: string } | undefined;
  if (!channel) return { packs: [], unavailable: '本群尚未配置团队。' };
  const projects = db.raw.prepare('SELECT DISTINCT pack_id,pack_version,pack_hash FROM projects WHERE feishu_chat_id=?')
    .all(chatId) as Array<{ pack_id: string; pack_version: string; pack_hash: string }>;
  const rows = db.raw.prepare(`SELECT pack_id,version,pack_hash,storage_dir,status,anti_hollow_passed,eval_passed,eval_report_json
    FROM crew_packs WHERE status IN ('active','canary','archived') ORDER BY published_at DESC,rowid DESC`).all() as Array<{
      pack_id: string; version: string; pack_hash: string; storage_dir: string; status: string;
      anti_hollow_passed: number; eval_passed: number; eval_report_json: string | null;
    }>;
  const visible = rows.filter((row) => row.pack_id === channel.default_pack_id || projects.some((project) =>
    project.pack_id === row.pack_id && project.pack_version === row.version && project.pack_hash === row.pack_hash)).slice(0, 12);
  const packs: unknown[] = [];
  for (const row of visible) {
    const locked = projects.some((project) => project.pack_id === row.pack_id && project.pack_version === row.version && project.pack_hash === row.pack_hash);
    const base = { id: row.pack_id, version: row.version, hash: row.pack_hash,
      objects: [row.pack_id === channel.default_pack_id ? '群默认团队的登记版本' : '', locked ? '项目锁定版本' : ''].filter(Boolean),
      release: { status: row.status, antiHollowPassed: row.anti_hollow_passed === 1, evalPassed: row.eval_passed === 1,
        report: reportSummary(row.eval_report_json), editable: false } };
    try {
      const relative = path.relative(repoRoot, path.resolve(row.storage_dir));
      if (!relative.startsWith(`data${path.sep}pack-snapshots${path.sep}`)) throw new Error('SNAPSHOT_ONLY');
      const dir = await assertSafePath(repoRoot, relative);
      if (await hashPack(dir) !== row.pack_hash) throw new Error('PACK_HASH_MISMATCH');
      const pack = await loadCrewPack(dir);
      if (pack.manifest.id !== row.pack_id || pack.manifest.version !== row.version) throw new Error('PACK_ID_MISMATCH');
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
      packs.push({ ...base, roles, workflow: pack.workflow.nodes.map((node) => ({ id: node.id, label: node.label, type: node.type, role: node.role,
        outputs: node.outputs, validators: node.validators, next: node.next, onPass: node.onPass, rejectTarget: node.rejectTarget })), cases });
    } catch { packs.push({ ...base, unavailable: '已登记快照缺失或校验不符，未读取可变目录。' }); }
  }
  return { packs, editing: { enabled: false, reason: '当前只读已登记版本；Web 草稿编辑、模型评测与发布尚未接线。' },
    ...(packs.length ? {} : { unavailable: '本群暂无已登记快照；未读取草稿或任意文件。' }) };
}
