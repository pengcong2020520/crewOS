import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { assertOntologyOnlyMutation } from '../../../../packages/core-guard/src/ontology-fence.js';
import { hashPack } from '../../../../packages/protocol/src/hash.js';
import type { CrewDb } from '../store/db.js';

interface Alert { fingerprint: string; pack_id: string; sample_project_id: string; window_start_at: string;
  heal_status: string; proposed_patch_json: string | null }
export interface HotfixChange { relativePath: string; beforeSha256: string; afterSha256: string; replacement: string }
export interface HotfixProposal {
  fingerprint: string; windowStartAt: string; packId: string; packHash: string;
  blockedProjectIds: string[]; changes: HotfixChange[]; regressionCasePath: string;
  regressionCaseDescription: string; diagnosis: string; rollbackPackHash: string;
}
export interface HotfixActor { unionId: string; chatId: string }
export interface HotfixReview { proposal: HotfixProposal; notifyCardId: string | null }
const hex64 = /^[0-9a-f]{64}$/;
const digest = (input: string): string => createHash('sha256').update(input).digest('hex');
function same(left: string, right: string): boolean {
  if (!hex64.test(left) || !hex64.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}

// Approval deliberately stops before mutation. The current single-directory
// CrewPack layout cannot preserve in-flight projects' pinned historical hash.
// A later immutable publisher consumes approved_pending_release after full eval.
export class HotfixApproval {
  constructor(private readonly db: CrewDb, private readonly repoRoot: string, private readonly allowedAdminUnionIds: ReadonlySet<string>,
    private readonly now: () => Date = () => new Date()) {}

  private alert(fingerprint: string, windowStartAt: string): Alert {
    const row = this.db.raw.prepare('SELECT * FROM incident_alerts WHERE fingerprint=? AND window_start_at=?')
      .get(fingerprint, windowStartAt) as unknown as Alert | undefined;
    if (!row) throw new Error('HOTFIX_ALERT_NOT_FOUND');
    return row;
  }

  async review(fingerprint: string, actor: HotfixActor): Promise<HotfixReview> {
    if (!this.allowedAdminUnionIds.has(actor.unionId)) throw new Error('HOTFIX_FORBIDDEN');
    const alert = this.db.raw.prepare('SELECT * FROM incident_alerts WHERE fingerprint=?')
      .get(fingerprint) as (Alert & { notify_card_id: string | null }) | undefined;
    if (!alert || alert.heal_status !== 'patch_ready' || !alert.proposed_patch_json) {
      throw new Error('HOTFIX_APPROVAL_NOT_READY');
    }
    const proposal = JSON.parse(alert.proposed_patch_json) as HotfixProposal;
    await assertOntologyOnlyMutation(this.repoRoot, proposal.packId, 'crew.yaml');
    if (proposal.fingerprint !== fingerprint || proposal.windowStartAt !== alert.window_start_at ||
      proposal.packId !== alert.pack_id ||
      !same(await hashPack(path.join(this.repoRoot, 'crews', proposal.packId)), proposal.packHash)) {
      throw new Error('HOTFIX_PACK_CHANGED');
    }
    for (const projectId of proposal.blockedProjectIds) {
      const project = this.db.getProject(projectId);
      if (!project || project.status !== 'failed' || !same(project.pack_hash, proposal.packHash)) {
        throw new Error('HOTFIX_PROJECTS_CHANGED');
      }
    }
    return { proposal, notifyCardId: alert.notify_card_id };
  }

  async propose(input: HotfixProposal): Promise<void> {
    const alert = this.alert(input.fingerprint, input.windowStartAt);
    if (alert.heal_status !== 'open' || input.packId !== alert.pack_id || !input.diagnosis.trim() ||
      !same(input.packHash, input.rollbackPackHash) || !input.changes.length || input.changes.length > 12 ||
      !input.regressionCasePath.startsWith('evals/') || !input.regressionCaseDescription?.trim() ||
      !input.changes.some((item) => item.relativePath === input.regressionCasePath)) throw new Error('HOTFIX_PROPOSAL_INVALID');
    if (!Array.isArray(input.blockedProjectIds) || !input.blockedProjectIds.length) throw new Error('HOTFIX_PROJECTS_INVALID');
    const packDir = path.join(this.repoRoot, 'crews', input.packId);
    if (!same(await hashPack(packDir), input.packHash)) throw new Error('HOTFIX_PACK_CHANGED');
    const seen = new Set<string>();
    for (const change of input.changes) {
      if (seen.has(change.relativePath) || !hex64.test(change.beforeSha256) || !hex64.test(change.afterSha256) ||
        typeof change.replacement !== 'string' || change.replacement.length > 128_000 ||
        !same(digest(change.replacement), change.afterSha256)) throw new Error('HOTFIX_CHANGE_INVALID');
      seen.add(change.relativePath);
      const file = await assertOntologyOnlyMutation(this.repoRoot, input.packId, change.relativePath);
      const before = await readFile(file, 'utf8');
      if (!same(digest(before), change.beforeSha256)) throw new Error('HOTFIX_PREIMAGE_CHANGED');
      if (change.relativePath === input.regressionCasePath) {
        try {
          const oldCases = (YAML.parse(before) as { tests?: Array<{ description?: string }> }).tests;
          const newCases = (YAML.parse(change.replacement) as { tests?: Array<{ description?: string }> }).tests;
          if (!Array.isArray(oldCases) || !Array.isArray(newCases) || newCases.length <= oldCases.length ||
            oldCases.some((item) => !newCases.some((next) => next.description === item.description)) ||
            oldCases.some((item) => item.description === input.regressionCaseDescription) ||
            newCases.filter((item) => item.description === input.regressionCaseDescription).length !== 1) {
            throw new Error('HOTFIX_REGRESSION_CASE_MISSING');
          }
        } catch { throw new Error('HOTFIX_REGRESSION_CASE_MISSING'); }
      }
    }
    for (const projectId of input.blockedProjectIds) {
      const project = this.db.getProject(projectId);
      if (!project || project.pack_id !== input.packId || !same(project.pack_hash, input.packHash) ||
        project.status !== 'failed') throw new Error('HOTFIX_PROJECTS_INVALID');
    }
    this.db.transaction(() => {
      const current = this.alert(input.fingerprint, input.windowStartAt);
      if (current.heal_status !== 'open') throw new Error('HOTFIX_PROPOSAL_REPLAYED');
      const result = this.db.raw.prepare("UPDATE incident_alerts SET proposed_patch_json=?,heal_status='patch_ready',updated_at=? WHERE fingerprint=? AND window_start_at=? AND heal_status='open'")
        .run(JSON.stringify(input), this.now().toISOString(), input.fingerprint, input.windowStartAt);
      if (!result.changes) throw new Error('HOTFIX_PROPOSAL_REPLAYED');
    });
  }

  arm(fingerprint: string, windowStartAt: string, actor: HotfixActor, cardId: string): string {
    if (!this.allowedAdminUnionIds.has(actor.unionId)) throw new Error('HOTFIX_FORBIDDEN');
    const alert = this.alert(fingerprint, windowStartAt);
    if (alert.heal_status !== 'patch_ready' || !alert.proposed_patch_json || !actor.unionId || !actor.chatId || !cardId) {
      throw new Error('HOTFIX_APPROVAL_NOT_READY');
    }
    const token = randomBytes(24).toString('base64url');
    this.db.transaction(() => {
      const prior = this.db.raw.prepare(`SELECT actor_union_id,chat_id,state FROM incident_hotfix_approvals
        WHERE fingerprint=? AND window_start_at=?`).get(fingerprint, windowStartAt) as {
        actor_union_id: string; chat_id: string; state: string;
      } | undefined;
      if (prior) {
        if (prior.state !== 'open' || prior.actor_union_id !== actor.unionId || prior.chat_id !== actor.chatId) {
          throw new Error('HOTFIX_APPROVAL_ALREADY_ARMED');
        }
        const changed = this.db.raw.prepare(`UPDATE incident_hotfix_approvals SET card_id=?,token_sha256=?
          WHERE fingerprint=? AND window_start_at=? AND actor_union_id=? AND chat_id=? AND state='open'`)
          .run(cardId, digest(token), fingerprint, windowStartAt, actor.unionId, actor.chatId);
        if (!changed.changes) throw new Error('HOTFIX_APPROVAL_ALREADY_ARMED');
      } else {
        this.db.raw.prepare(`INSERT INTO incident_hotfix_approvals
          (fingerprint,window_start_at,actor_union_id,chat_id,card_id,token_sha256,state) VALUES(?,?,?,?,?,?,'open')`)
          .run(fingerprint, windowStartAt, actor.unionId, actor.chatId, cardId, digest(token));
      }
    });
    return token;
  }

  async approve(fingerprint: string, windowStartAt: string, actor: HotfixActor, cardId: string, token: string): Promise<HotfixProposal> {
    if (!this.allowedAdminUnionIds.has(actor.unionId)) throw new Error('HOTFIX_FORBIDDEN');
    const alert = this.alert(fingerprint, windowStartAt);
    const approval = this.db.raw.prepare('SELECT * FROM incident_hotfix_approvals WHERE fingerprint=? AND window_start_at=?')
      .get(fingerprint, windowStartAt) as { actor_union_id: string; chat_id: string; card_id: string; token_sha256: string; state: string } | undefined;
    if (alert.heal_status !== 'patch_ready' || !alert.proposed_patch_json || !approval || approval.state !== 'open' ||
      approval.actor_union_id !== actor.unionId || approval.chat_id !== actor.chatId || approval.card_id !== cardId ||
      !same(digest(token), approval.token_sha256)) throw new Error('HOTFIX_APPROVAL_INVALID');
    const proposal = JSON.parse(alert.proposed_patch_json) as HotfixProposal;
    await assertOntologyOnlyMutation(this.repoRoot, proposal.packId, 'crew.yaml');
    if (!same(await hashPack(path.join(this.repoRoot, 'crews', proposal.packId)), proposal.packHash)) throw new Error('HOTFIX_PACK_CHANGED');
    for (const projectId of proposal.blockedProjectIds) {
      const project = this.db.getProject(projectId);
      if (!project || project.status !== 'failed' || !same(project.pack_hash, proposal.packHash)) throw new Error('HOTFIX_PROJECTS_CHANGED');
    }
    this.db.transaction(() => {
      const used = this.db.raw.prepare("UPDATE incident_hotfix_approvals SET state='used',approved_at=? WHERE fingerprint=? AND window_start_at=? AND state='open' AND token_sha256=?")
        .run(this.now().toISOString(), fingerprint, windowStartAt, approval.token_sha256);
      if (!used.changes) throw new Error('HOTFIX_APPROVAL_REPLAYED');
      const changed = this.db.raw.prepare("UPDATE incident_alerts SET heal_status='approved_pending_release',updated_at=? WHERE fingerprint=? AND window_start_at=? AND heal_status='patch_ready'")
        .run(this.now().toISOString(), fingerprint, windowStartAt);
      if (!changed.changes) throw new Error('HOTFIX_APPROVAL_REPLAYED');
      this.db.raw.prepare(`INSERT INTO admin_action_receipts
        (idempotency_key,actor_union_id,chat_id,action_kind,result_json,created_at) VALUES(?,?,?,?,?,?)`)
        .run(`hotfix:${fingerprint}:${windowStartAt}`, actor.unionId, actor.chatId, 'hotfix_approved',
          JSON.stringify({ packId: proposal.packId, blockedProjectIds: proposal.blockedProjectIds }), this.now().toISOString());
    });
    return proposal;
  }
}
