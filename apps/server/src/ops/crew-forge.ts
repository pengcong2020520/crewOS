import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { loadCrewPack } from '../../../../packages/protocol/src/crew.js';
import { doctorCheckExecution, validatePackAssets } from '../../../../packages/cli/src/doctor.js';
import { evaluationScope } from '../../../../packages/cli/src/eval.js';
import { collectPackFiles, packContentHash } from '../../../../packages/cli/src/pack.js';
import type { CrewDb } from '../store/db.js';

export type ForgeStage = 'deconstruct' | 'scaffold' | 'trial' | 'review' | 'publishing' | 'published' | 'publish_failed';
export interface ForgeActor { unionId: string; chatId: string }
export interface ForgeRole { id: string; purpose: string; skills: string[]; wikiTopics: string[]; duty: 'coordinate' | 'produce' | 'audit' }
export interface ForgeProposal {
  source: { kind: 'goal' | 'github'; locator: string; revision: string; contentSha256: string };
  roles: ForgeRole[];
  workflow: { nodes: string[]; humanGates: string[] };
  environmentContract: Record<string, unknown>;
}
export interface VerifiedEval {
  source: 'crewpack-eval'; packHash: string; reportPath: string; reportSha256: string;
  evaluationScope: typeof evaluationScope; total: number; passed: number; failures: number; errors: number;
  providerId: string; costUsd: number | null;
}
export interface ForgeRelease { archivePath: string; archiveSha256: string; evalPassed: true;
  evaluationScope: typeof evaluationScope }
export interface ForgeAdapters {
  // The evaluator must verify the signed PR09 report, not accept values from chat.
  verifyEval?(reportPath: string): Promise<VerifiedEval>;
  publish?(packDir: string, reportPath: string, sessionId: string): Promise<ForgeRelease>;
}
export interface ForgeSession {
  id: string; display_no: number; actor_union_id: string; chat_id: string; pack_id: string; goal: string; stage: ForgeStage;
  proposal_json: string | null; pack_hash: string | null; eval_json: string | null; release_json: string | null;
  approval_token_sha: string | null; approval_card_id: string | null; created_at: string; updated_at: string;
}

const packIdPattern = /^[a-z][a-z0-9-]*$/;
const shaPattern = /^[0-9a-f]{64}$/;
const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
async function releaseContentHash(packDir: string): Promise<string> {
  return packContentHash(await collectPackFiles(packDir));
}
export function forgeLabel(session: Pick<ForgeSession, 'display_no'>): string { return `F-${String(session.display_no).padStart(4, '0')}`; }
function equalHash(left: string, right: string): boolean {
  if (!shaPattern.test(left) || !shaPattern.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}
function validateProposal(proposal: ForgeProposal): void {
  const { source, roles, workflow, environmentContract } = proposal;
  if (!source || !['goal', 'github'].includes(source.kind) || !source.locator || !source.revision ||
    !shaPattern.test(source.contentSha256)) throw new Error('FORGE_SOURCE_INVALID');
  if (source.kind === 'github') {
    let url: URL;
    try { url = new URL(source.locator); } catch { throw new Error('FORGE_SOURCE_INVALID'); }
    if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.username || url.password ||
      url.search || url.hash || url.pathname.split('/').filter(Boolean).length !== 2 ||
      !/^[0-9a-f]{40}$/.test(source.revision)) throw new Error('FORGE_SOURCE_INVALID');
  }
  if (!Array.isArray(roles) || roles.length < 3 || roles.length > 5 ||
    roles.filter((role) => role.duty === 'coordinate').length !== 1 ||
    roles.filter((role) => role.duty === 'audit').length !== 1) throw new Error('FORGE_ROLE_TOPOLOGY_INVALID');
  const ids = new Set<string>();
  for (const role of roles) {
    if (!packIdPattern.test(role.id) || ids.has(role.id) || !role.purpose?.trim() ||
      !Array.isArray(role.skills) || !role.skills.length || role.skills.some((item) => !packIdPattern.test(item)) ||
      !Array.isArray(role.wikiTopics) || !role.wikiTopics.length || role.wikiTopics.some((item) => !item.trim())) {
      throw new Error('FORGE_ROLE_INVALID');
    }
    ids.add(role.id);
  }
  if (!workflow || !Array.isArray(workflow.nodes) || !workflow.nodes.length ||
    !Array.isArray(workflow.humanGates) || !workflow.humanGates.length ||
    workflow.humanGates.some((item) => !workflow.nodes.includes(item)) ||
    !environmentContract || typeof environmentContract !== 'object' || Array.isArray(environmentContract)) {
    throw new Error('FORGE_WORKFLOW_INVALID');
  }
}

export class CrewForge {
  constructor(private readonly db: CrewDb, private readonly repoRoot: string, private readonly adapters: ForgeAdapters = {},
    private readonly allowedAdminUnionIds: ReadonlySet<string> = new Set(),
    private readonly now: () => Date = () => new Date()) {}

  get(id: string, actor: ForgeActor): ForgeSession {
    if (!this.allowedAdminUnionIds.has(actor.unionId)) throw new Error('FORGE_FORBIDDEN');
    const number = /^F-(\d{4,})$/i.exec(id)?.[1];
    const row = number
      ? this.db.raw.prepare('SELECT * FROM crewforge_sessions WHERE display_no=?').get(Number(number)) as unknown as ForgeSession | undefined
      : this.db.raw.prepare('SELECT * FROM crewforge_sessions WHERE id=?').get(id) as unknown as ForgeSession | undefined;
    if (!row) throw new Error('FORGE_SESSION_NOT_FOUND');
    if (row.actor_union_id !== actor.unionId || row.chat_id !== actor.chatId) throw new Error('FORGE_FORBIDDEN');
    return row;
  }

  start(actor: ForgeActor, packId: string, goal: string, idempotencyKey: string): ForgeSession {
    if (!this.allowedAdminUnionIds.has(actor.unionId)) throw new Error('FORGE_FORBIDDEN');
    if (!actor.unionId || !actor.chatId || !packIdPattern.test(packId) || !goal.trim() || goal.length > 4000 || !idempotencyKey) {
      throw new Error('FORGE_START_INVALID');
    }
    const at = this.now().toISOString();
    const id = randomUUID();
    return this.db.transaction(() => {
      const prior = this.db.raw.prepare('SELECT result_json,actor_union_id,chat_id FROM admin_action_receipts WHERE idempotency_key=?')
        .get(idempotencyKey) as { result_json: string; actor_union_id: string; chat_id: string } | undefined;
      if (prior) {
        if (prior.actor_union_id !== actor.unionId || prior.chat_id !== actor.chatId) throw new Error('FORGE_REPLAY_IDENTITY_CONFLICT');
        return this.get((JSON.parse(prior.result_json) as { sessionId: string }).sessionId, actor);
      }
      const nextNo = (this.db.raw.prepare('SELECT coalesce(max(display_no),0)+1 AS n FROM crewforge_sessions').get() as { n: number }).n;
      this.db.raw.prepare(`INSERT INTO crewforge_sessions(id,display_no,actor_union_id,chat_id,pack_id,goal,stage,created_at,updated_at)
        VALUES(?,?,?,?,?,?,'deconstruct',?,?)`).run(id, nextNo, actor.unionId, actor.chatId, packId, goal.trim(), at, at);
      this.db.raw.prepare(`INSERT INTO admin_action_receipts(idempotency_key,actor_union_id,chat_id,action_kind,result_json,created_at)
        VALUES(?,?,?,?,?,?)`).run(idempotencyKey, actor.unionId, actor.chatId, 'forge_start', JSON.stringify({ sessionId: id }), at);
      return this.get(id, actor);
    });
  }

  recordDeconstruction(id: string, actor: ForgeActor, proposal: ForgeProposal): ForgeSession {
    validateProposal(proposal);
    const row = this.get(id, actor);
    if (row.stage !== 'deconstruct') throw new Error('FORGE_STAGE_CONFLICT');
    if (proposal.source.kind === 'goal' && proposal.source.contentSha256 !== hash(row.goal)) throw new Error('FORGE_SOURCE_MISMATCH');
    this.db.raw.prepare("UPDATE crewforge_sessions SET stage='scaffold',proposal_json=?,updated_at=? WHERE id=? AND stage='deconstruct'")
      .run(JSON.stringify(proposal), this.now().toISOString(), id);
    return this.get(id, actor);
  }

  async recordScaffold(id: string, actor: ForgeActor): Promise<ForgeSession> {
    const row = this.get(id, actor);
    if (row.stage !== 'scaffold' || !row.proposal_json) throw new Error('FORGE_STAGE_CONFLICT');
    const packDir = path.join(this.repoRoot, 'crews', row.pack_id);
    const pack = await loadCrewPack(packDir);
    if (pack.manifest.id !== row.pack_id || pack.dir !== path.resolve(packDir)) throw new Error('FORGE_PACK_MISMATCH');
    const [assets, execution] = await Promise.all([validatePackAssets(pack), Promise.resolve(doctorCheckExecution(pack))]);
    if (!assets.ok || !execution.ok) throw new Error(`FORGE_STATIC_GATE_FAILED: ${[...assets.issues, ...execution.issues].join('; ')}`);
    const packHash = await releaseContentHash(packDir);
    const updated = this.db.raw.prepare("UPDATE crewforge_sessions SET stage='trial',pack_hash=?,updated_at=? WHERE id=? AND stage='scaffold'")
      .run(packHash, this.now().toISOString(), id);
    if (!updated.changes) throw new Error('FORGE_STAGE_CONFLICT');
    return this.get(id, actor);
  }

  async recordTrial(id: string, actor: ForgeActor, reportPath: string): Promise<ForgeSession> {
    const row = this.get(id, actor);
    if (row.stage !== 'trial' || !row.pack_hash) throw new Error('FORGE_STAGE_CONFLICT');
    if (!this.adapters.verifyEval) throw new Error('FORGE_EVAL_ADAPTER_UNAVAILABLE');
    const result = await this.adapters.verifyEval(reportPath);
    if (result.source !== 'crewpack-eval' || result.evaluationScope !== evaluationScope ||
      !shaPattern.test(result.reportSha256) ||
      result.total < 5 || result.passed !== result.total || result.failures !== 0 || result.errors !== 0 ||
      !result.providerId || (result.costUsd !== null && (!Number.isFinite(result.costUsd) || result.costUsd < 0)) ||
      !equalHash(result.packHash, row.pack_hash) ||
      !equalHash(await releaseContentHash(path.join(this.repoRoot, 'crews', row.pack_id)), row.pack_hash)) {
      throw new Error('FORGE_EVAL_GATE_FAILED');
    }
    const updated = this.db.raw.prepare("UPDATE crewforge_sessions SET stage='review',eval_json=?,updated_at=? WHERE id=? AND stage='trial' AND pack_hash=?")
      .run(JSON.stringify(result), this.now().toISOString(), id, row.pack_hash);
    if (!updated.changes) throw new Error('FORGE_STAGE_CONFLICT');
    return this.get(id, actor);
  }

  async armReview(id: string, actor: ForgeActor, cardId: string): Promise<{ token: string; session: ForgeSession }> {
    const row = this.get(id, actor);
    if (row.stage !== 'review' || !row.eval_json || !row.pack_hash || !cardId) throw new Error('FORGE_STAGE_CONFLICT');
    if (!equalHash(await releaseContentHash(path.join(this.repoRoot, 'crews', row.pack_id)), row.pack_hash)) throw new Error('FORGE_PACK_CHANGED');
    const token = randomBytes(24).toString('base64url');
    const updated = this.db.raw.prepare("UPDATE crewforge_sessions SET approval_token_sha=?,approval_card_id=?,updated_at=? WHERE id=? AND stage='review'")
      .run(hash(token), cardId, this.now().toISOString(), id);
    if (!updated.changes) throw new Error('FORGE_STAGE_CONFLICT');
    return { token, session: this.get(id, actor) };
  }

  async publish(id: string, actor: ForgeActor, cardId: string, token: string): Promise<ForgeSession> {
    const row = this.get(id, actor);
    if (row.stage !== 'review' || !row.eval_json || !row.pack_hash || !row.approval_token_sha ||
      cardId !== row.approval_card_id || !equalHash(hash(token), row.approval_token_sha)) throw new Error('FORGE_APPROVAL_INVALID');
    if (!this.adapters.verifyEval || !this.adapters.publish) throw new Error('FORGE_RELEASE_ADAPTER_UNAVAILABLE');
    const packDir = path.join(this.repoRoot, 'crews', row.pack_id);
    const prior = JSON.parse(row.eval_json) as VerifiedEval;
    if (!equalHash(await releaseContentHash(packDir), row.pack_hash)) throw new Error('FORGE_PACK_CHANGED');
    const fresh = await this.adapters.verifyEval(prior.reportPath);
    if (!equalHash(fresh.reportSha256, prior.reportSha256) || !equalHash(fresh.packHash, row.pack_hash)
      || fresh.evaluationScope !== evaluationScope) throw new Error('FORGE_EVAL_CHANGED');
    const reserved = this.db.raw.prepare("UPDATE crewforge_sessions SET stage='publishing',approval_token_sha=NULL,updated_at=? WHERE id=? AND stage='review' AND approval_token_sha=?")
      .run(this.now().toISOString(), id, row.approval_token_sha);
    if (!reserved.changes) throw new Error('FORGE_APPROVAL_REPLAYED');
    return this.finalizePublication(this.get(id, actor));
  }

  private async finalizePublication(row: ForgeSession): Promise<ForgeSession> {
    if (!this.allowedAdminUnionIds.has(row.actor_union_id)) throw new Error('FORGE_FORBIDDEN');
    if (row.stage !== 'publishing' || !row.pack_hash || !row.eval_json ||
      !this.adapters.verifyEval || !this.adapters.publish) throw new Error('FORGE_PUBLICATION_NOT_READY');
    const packDir = path.join(this.repoRoot, 'crews', row.pack_id);
    const prior = JSON.parse(row.eval_json) as VerifiedEval;
    if (!equalHash(await releaseContentHash(packDir), row.pack_hash)) throw new Error('FORGE_PACK_CHANGED');
    const fresh = await this.adapters.verifyEval(prior.reportPath);
    if (!equalHash(fresh.reportSha256, prior.reportSha256) || !equalHash(fresh.packHash, row.pack_hash)
      || fresh.evaluationScope !== evaluationScope) throw new Error('FORGE_EVAL_CHANGED');
    const release = await this.adapters.publish(packDir, prior.reportPath, row.id);
    if (!release.evalPassed || release.evaluationScope !== evaluationScope ||
      !shaPattern.test(release.archiveSha256) || !release.archivePath) throw new Error('FORGE_RELEASE_INVALID');
    this.db.transaction(() => {
      const changed = this.db.raw.prepare("UPDATE crewforge_sessions SET stage='published',release_json=?,updated_at=? WHERE id=? AND stage='publishing'")
        .run(JSON.stringify(release), this.now().toISOString(), row.id);
      if (!changed.changes) throw new Error('FORGE_PUBLICATION_REPLAYED');
      this.db.raw.prepare(`INSERT INTO ontology_tuning_commits
        (commit_id,pack_id,source_channel,operator_id,touched_files_json,prev_pack_hash,next_pack_hash,smoke_eval_passed,created_at)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(randomUUID(), row.pack_id, 'admin_bot_online', row.actor_union_id,
          '[]', '', row.pack_hash, 1, this.now().toISOString());
    });
    const published = this.db.raw.prepare('SELECT * FROM crewforge_sessions WHERE id=?').get(row.id) as unknown as ForgeSession | undefined;
    if (!published || published.stage !== 'published') throw new Error('FORGE_PUBLICATION_NOT_COMMITTED');
    return published;
  }

  async recoverPublishing(): Promise<{ recovered: number; failed: number }> {
    const rows = this.db.raw.prepare("SELECT * FROM crewforge_sessions WHERE stage='publishing' ORDER BY updated_at LIMIT 100")
      .all() as unknown as ForgeSession[];
    let recovered = 0;
    let failed = 0;
    for (const row of rows) {
      try { await this.finalizePublication(row); recovered++; }
      catch { failed++; }
    }
    return { recovered, failed };
  }
}
