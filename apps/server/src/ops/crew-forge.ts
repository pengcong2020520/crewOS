import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { assertOntologyOnlyMutation } from '../../../../packages/core-guard/src/ontology-fence.js';
import { loadCrewPack } from '../../../../packages/protocol/src/crew.js';
import { doctorCheckExecution, validatePackAssets } from '../../../../packages/cli/src/doctor.js';
import { evaluationScope } from '../../../../packages/cli/src/eval.js';
import { collectPackFiles, packContentHash } from '../../../../packages/cli/src/pack.js';
import { initCrewPackLocal } from '../../../../packages/cli/src/release.js';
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
export interface ForgeAssetChange {
  relativePath: string; beforeSha256: string | null; afterSha256: string | null; content: string | null;
}
export interface ForgeAssetReceipt {
  sessionId: string; relativePath: string; beforeSha256: string | null; afterSha256: string | null;
  previousPackHash: string; nextPackHash: string; diff: string;
}
export interface ForgeReviewEvidence {
  label: string; packId: string; packHash: string; environmentContract: Record<string, unknown>;
  initialFiles: string[]; changes: ForgeAssetReceipt[]; evaluation: VerifiedEval;
}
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
const maxAssetBytes = 128_000;
function changeDiff(relativePath: string, before: string, after: string): string {
  const oldLines = before.split('\n');
  const newLines = after.split('\n');
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (suffix < oldLines.length - prefix && suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]) suffix++;
  const removed = oldLines.slice(prefix, oldLines.length - suffix).map((line) => `-${line}`);
  const added = newLines.slice(prefix, newLines.length - suffix).map((line) => `+${line}`);
  return [`--- a/${relativePath}`, `+++ b/${relativePath}`, `@@ -${prefix + 1} +${prefix + 1} @@`, ...removed, ...added]
    .join('\n').slice(0, 12_000);
}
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
      !Array.isArray(role.skills) || !role.skills.length || new Set(role.skills).size !== role.skills.length ||
      role.skills.some((item) => !packIdPattern.test(item)) ||
      !Array.isArray(role.wikiTopics) || !role.wikiTopics.length || role.wikiTopics.some((item) => !item.trim())) {
      throw new Error('FORGE_ROLE_INVALID');
    }
    ids.add(role.id);
  }
  if (!workflow || !Array.isArray(workflow.nodes) || !workflow.nodes.length ||
    !Array.isArray(workflow.humanGates) || !workflow.humanGates.length ||
    workflow.nodes.some((item) => !packIdPattern.test(item.replaceAll('_', '-'))) ||
    new Set(workflow.nodes).size !== workflow.nodes.length ||
    new Set(workflow.humanGates).size !== workflow.humanGates.length ||
    workflow.humanGates.some((item) => !workflow.nodes.includes(item)) ||
    !environmentContract || typeof environmentContract !== 'object' || Array.isArray(environmentContract)) {
    throw new Error('FORGE_WORKFLOW_INVALID');
  }
}

export class CrewForge {
  constructor(private readonly db: CrewDb, private readonly repoRoot: string, private readonly adapters: ForgeAdapters = {},
    private readonly allowedAdminUnionIds: ReadonlySet<string> = new Set(),
    private readonly now: () => Date = () => new Date(),
    private readonly allowPreexistingPackFixture = false) {}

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
      const prior = this.db.raw.prepare('SELECT result_json,actor_union_id,chat_id,action_kind FROM admin_action_receipts WHERE idempotency_key=?')
        .get(idempotencyKey) as { result_json: string; actor_union_id: string; chat_id: string; action_kind: string } | undefined;
      if (prior) {
        if (prior.actor_union_id !== actor.unionId || prior.chat_id !== actor.chatId || prior.action_kind !== 'forge_start') {
          throw new Error('FORGE_REPLAY_IDENTITY_CONFLICT');
        }
        const previous = this.get((JSON.parse(prior.result_json) as { sessionId: string }).sessionId, actor);
        if (previous.pack_id !== packId || previous.goal !== goal.trim()) throw new Error('FORGE_REPLAY_CONFLICT');
        return previous;
      }
      if (this.db.raw.prepare("SELECT 1 FROM crewforge_sessions WHERE pack_id=? AND stage NOT IN ('published','publish_failed')")
        .get(packId)) throw new Error('FORGE_PACK_IN_USE');
      const nextNo = (this.db.raw.prepare('SELECT coalesce(max(display_no),0)+1 AS n FROM crewforge_sessions').get() as { n: number }).n;
      this.db.raw.prepare(`INSERT INTO crewforge_sessions(id,display_no,actor_union_id,chat_id,pack_id,goal,stage,created_at,updated_at)
        VALUES(?,?,?,?,?,?,'deconstruct',?,?)`).run(id, nextNo, actor.unionId, actor.chatId, packId, goal.trim(), at, at);
      this.db.raw.prepare(`INSERT INTO admin_action_receipts(idempotency_key,actor_union_id,chat_id,action_kind,result_json,created_at)
        VALUES(?,?,?,?,?,?)`).run(idempotencyKey, actor.unionId, actor.chatId, 'forge_start', JSON.stringify({ sessionId: id }), at);
      return this.get(id, actor);
    });
  }

  recordDeconstruction(id: string, actor: ForgeActor, proposal: ForgeProposal): ForgeSession {
    const row = this.get(id, actor);
    if (row.stage !== 'deconstruct') throw new Error('FORGE_STAGE_CONFLICT');
    validateProposal(proposal);
    if (proposal.source.kind === 'goal' && proposal.source.contentSha256 !== hash(row.goal)) throw new Error('FORGE_SOURCE_MISMATCH');
    const changed = this.db.raw.prepare("UPDATE crewforge_sessions SET stage='scaffold',proposal_json=?,updated_at=? WHERE id=? AND stage='deconstruct'")
      .run(JSON.stringify(proposal), this.now().toISOString(), id);
    if (!changed.changes) throw new Error('FORGE_STAGE_CONFLICT');
    return this.get(id, actor);
  }

  async initScaffold(id: string, actor: ForgeActor): Promise<ForgeSession> {
    const row = this.get(id, actor);
    if (row.stage !== 'scaffold' || !row.proposal_json) throw new Error('FORGE_STAGE_CONFLICT');
    if ((JSON.parse(row.proposal_json) as ForgeProposal).source.kind === 'github') {
      throw new Error('FORGE_GITHUB_SOURCE_UNVERIFIED');
    }
    const packDir = path.join(this.repoRoot, 'crews', row.pack_id);
    // The platform's starter is always local; a GitHub source is evidence, never an executable template.
    await initCrewPackLocal(row.pack_id, path.join(this.repoRoot, 'crews'));
    try {
      const files = await collectPackFiles(packDir);
      for (const file of files) await assertOntologyOnlyMutation(this.repoRoot, row.pack_id, file.path);
      const at = this.now().toISOString();
      const packHash = packContentHash(files);
      this.db.transaction(() => {
        if (this.get(id, actor).stage !== 'scaffold') throw new Error('FORGE_STAGE_CONFLICT');
        this.db.raw.prepare(`INSERT INTO admin_action_receipts
          (idempotency_key,actor_union_id,chat_id,action_kind,result_json,created_at) VALUES(?,?,?,?,?,?)`)
          .run(`forge:init:${id}`, actor.unionId, actor.chatId, 'forge_init',
            JSON.stringify({ sessionId: id, files: files.map((file) => file.path), packHash }), at);
        this.db.raw.prepare(`INSERT INTO ontology_tuning_commits
          (commit_id,pack_id,source_channel,operator_id,touched_files_json,prev_pack_hash,next_pack_hash,smoke_eval_passed,created_at)
          VALUES(?,?,?,?,?,?,?,?,?)`).run(randomUUID(), row.pack_id, 'admin_bot_online', actor.unionId,
            JSON.stringify(files.map((file) => file.path)), '', packHash, 0, at);
      });
    } catch (error) {
      // Only the directory created above is removed; an existing pack is never adopted or removed.
      await rm(packDir, { recursive: true, force: true });
      throw error;
    }
    return this.get(id, actor);
  }

  async applyAssetChange(id: string, actor: ForgeActor, change: ForgeAssetChange,
    idempotencyKey: string): Promise<ForgeAssetReceipt> {
    const row = this.get(id, actor);
    if (row.stage !== 'scaffold' || !row.proposal_json) throw new Error('FORGE_STAGE_CONFLICT');
    const initialized = this.db.raw.prepare("SELECT 1 FROM admin_action_receipts WHERE idempotency_key=? AND action_kind='forge_init'")
      .get(`forge:init:${id}`);
    if (!initialized) throw new Error('FORGE_DRAFT_NOT_INITIALIZED');
    if (!idempotencyKey || (change.content !== null && typeof change.content !== 'string') ||
      (change.content !== null && (Buffer.byteLength(change.content) > maxAssetBytes || change.content.includes('\0'))) ||
      (change.content === null && (change.beforeSha256 === null || change.afterSha256 !== null)) ||
      (change.content !== null && (!change.afterSha256 || !shaPattern.test(change.afterSha256) ||
        hash(change.content) !== change.afterSha256)) ||
      (change.beforeSha256 !== null && !shaPattern.test(change.beforeSha256))) throw new Error('FORGE_CHANGE_INVALID');
    const requestHash = hash(JSON.stringify({ id, change }));
    const existing = this.db.raw.prepare('SELECT * FROM admin_action_receipts WHERE idempotency_key=?')
      .get(idempotencyKey) as { actor_union_id: string; chat_id: string; action_kind: string; result_json: string } | undefined;
    if (existing) {
      const saved = JSON.parse(existing.result_json) as { requestHash: string; receipt: ForgeAssetReceipt };
      if (existing.actor_union_id !== actor.unionId || existing.chat_id !== actor.chatId ||
        existing.action_kind !== 'forge_asset_write' || saved.requestHash !== requestHash) throw new Error('FORGE_REPLAY_CONFLICT');
      return saved.receipt;
    }
    if (!/\.(?:md|ya?ml)$/.test(change.relativePath) || change.relativePath.includes('\\')) {
      throw new Error('FORGE_CHANGE_INVALID');
    }
    const file = await assertOntologyOnlyMutation(this.repoRoot, row.pack_id, change.relativePath);
    let before: string | null;
    try {
      const stat = await lstat(file);
      if (!stat.isFile()) throw new Error('FORGE_CHANGE_INVALID');
      before = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      before = null;
    }
    if ((before === null ? null : hash(before)) !== change.beforeSha256) throw new Error('FORGE_PREIMAGE_CHANGED');
    if (before === change.content) throw new Error('FORGE_CHANGE_NOOP');
    const packDir = path.join(this.repoRoot, 'crews', row.pack_id);
    const previousPackHash = await releaseContentHash(packDir);
    const at = this.now().toISOString();
    if (change.content !== null) await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.pending`);
    let replaced = false;
    try {
      if (change.content === null) {
        await rm(file);
        if (change.relativePath.includes('/')) {
          try { await rmdir(path.dirname(file)); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error; }
        }
      }
      else {
        await writeFile(temp, change.content, { flag: 'wx', mode: 0o600 });
        await rename(temp, file);
      }
      replaced = true;
      const nextPackHash = await releaseContentHash(packDir);
      const receipt: ForgeAssetReceipt = { sessionId: id, relativePath: change.relativePath,
        beforeSha256: change.beforeSha256, afterSha256: change.afterSha256,
        previousPackHash, nextPackHash, diff: changeDiff(change.relativePath, before ?? '', change.content ?? '') };
      this.db.transaction(() => {
        if (this.get(id, actor).stage !== 'scaffold') throw new Error('FORGE_STAGE_CONFLICT');
        this.db.raw.prepare(`INSERT INTO ontology_tuning_commits
          (commit_id,pack_id,source_channel,operator_id,touched_files_json,prev_pack_hash,next_pack_hash,smoke_eval_passed,created_at)
          VALUES(?,?,?,?,?,?,?,?,?)`).run(randomUUID(), row.pack_id, 'admin_bot_online', actor.unionId,
            JSON.stringify([change.relativePath]), previousPackHash, nextPackHash, 0, at);
        this.db.raw.prepare(`INSERT INTO admin_action_receipts
          (idempotency_key,actor_union_id,chat_id,action_kind,result_json,created_at) VALUES(?,?,?,?,?,?)`)
          .run(idempotencyKey, actor.unionId, actor.chatId, 'forge_asset_write',
            JSON.stringify({ requestHash, receipt }), at);
      });
      return receipt;
    } catch (error) {
      if (replaced) {
        if (before === null) await rm(file, { force: true });
        else {
          const rollback = `${temp}.rollback`;
          await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
          await writeFile(rollback, before, { flag: 'wx', mode: 0o600 });
          await rename(rollback, file);
        }
      }
      throw error;
    } finally { await rm(temp, { force: true }); }
  }

  async recordScaffold(id: string, actor: ForgeActor): Promise<ForgeSession> {
    const row = this.get(id, actor);
    if (row.stage !== 'scaffold' || !row.proposal_json) throw new Error('FORGE_STAGE_CONFLICT');
    const packDir = path.join(this.repoRoot, 'crews', row.pack_id);
    const pack = await loadCrewPack(packDir);
    if (pack.manifest.id !== row.pack_id || pack.dir !== path.resolve(packDir)) throw new Error('FORGE_PACK_MISMATCH');
    const initialized = this.db.raw.prepare("SELECT 1 FROM admin_action_receipts WHERE idempotency_key=? AND action_kind='forge_init'")
      .get(`forge:init:${id}`);
    // Manual packs have no per-file fence/audit trail. The resident admin service
    // always uses the default false; old test fixtures may opt in explicitly.
    if (!initialized && !this.allowPreexistingPackFixture) throw new Error('FORGE_DRAFT_NOT_INITIALIZED');
    if (initialized) {
      const proposal = JSON.parse(row.proposal_json) as ForgeProposal;
      const actualRoles = new Map(pack.manifest.roles.map((role) => [role.id, role]));
      const expectedNodes = new Set(proposal.workflow.nodes);
      const actualNodes = new Set(pack.workflow.nodes.map((node) => node.id));
      const actualGates = pack.workflow.nodes.filter((node) => node.type === 'human_gate').map((node) => node.id);
      if (actualRoles.size !== proposal.roles.length || proposal.roles.some((role) => {
        const actual = actualRoles.get(role.id);
        return !actual || [...(actual.skills ?? [])].sort().join(',') !== [...role.skills].sort().join(',');
      }) || actualNodes.size !== expectedNodes.size || [...expectedNodes].some((node) => !actualNodes.has(node)) ||
        actualGates.length !== proposal.workflow.humanGates.length ||
        proposal.workflow.humanGates.some((node) => !actualGates.includes(node)) ||
        !isDeepStrictEqual(pack.manifest.environmentContract, proposal.environmentContract)) {
        throw new Error('FORGE_PROPOSAL_PACK_MISMATCH');
      }
    }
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

  async reviewEvidence(id: string, actor: ForgeActor): Promise<ForgeReviewEvidence> {
    const row = this.get(id, actor);
    if (row.stage !== 'review' || !row.pack_hash || !row.eval_json) throw new Error('FORGE_STAGE_CONFLICT');
    const packDir = path.join(this.repoRoot, 'crews', row.pack_id);
    if (!equalHash(await releaseContentHash(packDir), row.pack_hash)) throw new Error('FORGE_PACK_CHANGED');
    const evaluation = JSON.parse(row.eval_json) as VerifiedEval;
    if (!this.adapters.verifyEval) throw new Error('FORGE_EVAL_ADAPTER_UNAVAILABLE');
    const fresh = await this.adapters.verifyEval(evaluation.reportPath);
    if (!equalHash(fresh.reportSha256, evaluation.reportSha256) || !equalHash(fresh.packHash, row.pack_hash)) {
      throw new Error('FORGE_EVAL_CHANGED');
    }
    const pack = await loadCrewPack(packDir);
    const initialization = this.db.raw.prepare("SELECT result_json FROM admin_action_receipts WHERE idempotency_key=? AND action_kind='forge_init'")
      .get(`forge:init:${id}`) as { result_json: string } | undefined;
    const initialFiles = initialization ? (JSON.parse(initialization.result_json) as { files: string[] }).files : [];
    const changes = (this.db.raw.prepare("SELECT result_json FROM admin_action_receipts WHERE action_kind='forge_asset_write' AND actor_union_id=? AND chat_id=? ORDER BY rowid")
      .all(actor.unionId, actor.chatId) as Array<{ result_json: string }>).map((receipt) =>
      (JSON.parse(receipt.result_json) as { receipt: ForgeAssetReceipt }).receipt).filter((receipt) => receipt.sessionId === id);
    return { label: forgeLabel(row), packId: row.pack_id, packHash: row.pack_hash,
      environmentContract: pack.manifest.environmentContract, initialFiles, changes, evaluation };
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
