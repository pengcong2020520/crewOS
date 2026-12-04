import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import YAML from 'yaml';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import { assertOntologyOnlyMutation } from '../../../../packages/core-guard/src/ontology-fence.js';
import { loadCrewPack } from '../../../../packages/protocol/src/crew.js';
import { hashPack } from '../../../../packages/protocol/src/hash.js';
import { doctorCheckExecution, validatePackAssets, type HostEnvironment } from '../../../../packages/cli/src/doctor.js';
import { doctorCheckEvalDraft, evaluationScope } from '../../../../packages/cli/src/eval.js';
import { collectPackFiles, packContentHash, type PackFile } from '../../../../packages/cli/src/pack.js';
import { initCrewPackLocal, starterPackFiles } from '../../../../packages/cli/src/release.js';
import { runPackHarness } from '../../../../packages/cli/src/pack-harness.js';
import { candidateEvalConfig, generatedPackFiles, proposalSamples, type ForgeSample } from './forge-generator.js';
import type { CrewDb } from '../store/db.js';
import { serviceRuntimeCapabilities } from '../agents/runtime-admission.js';

export type ForgeStage = 'deconstruct' | 'scaffold' | 'trial' | 'review' | 'publishing' | 'published';
export interface ForgeActor { unionId: string; chatId: string }
export interface ForgeRole { id: string; purpose: string; skills: string[]; wikiTopics: string[]; duty: 'coordinate' | 'produce' | 'audit' }
export interface ForgeProposal {
  source: { kind: 'goal' | 'github' | 'registered'; locator: string; revision: string; contentSha256: string };
  roles: ForgeRole[];
  workflow: { nodes: string[]; humanGates: string[] };
  environmentContract: Record<string, unknown>;
}
export type ForgeGoalProposal = Pick<ForgeProposal, 'roles' | 'workflow' | 'environmentContract'>;
export interface ForgeDraftAsset { relativePath: string; sha256: string; size: number }
export interface ForgeRegisteredSource { packId: string; version: string; packHash: string }
export interface VerifiedEval {
  source: 'crewpack-eval'; packHash: string; reportPath: string; reportSha256: string;
  evaluationScope: typeof evaluationScope; total: number; passed: number; failures: number; errors: number;
  providerId: string; costUsd: number | null; modelRequests?: { dispatched: number; limit: number };
}
export interface ForgeRelease { archivePath: string; archiveSha256: string; evalPassed: true;
  evaluationScope: typeof evaluationScope }
export interface ForgeAssetChange {
  relativePath: string; beforeSha256: string | null; afterSha256: string | null; content: string | null;
  expectedPackHash?: string;
}
export interface ForgeAssetReceipt {
  sessionId: string; relativePath: string; beforeSha256: string | null; afterSha256: string | null;
  previousPackHash: string; nextPackHash: string; diff: string;
}
export interface ForgeReviewEvidence {
  label: string; packId: string; packHash: string; environmentContract: Record<string, unknown>;
  initialFiles: string[]; changes: ForgeAssetReceipt[]; evaluation: VerifiedEval;
}
interface MutationIntentRow {
  idempotency_key: string; session_id: string; actor_union_id: string; chat_id: string;
  kind: 'init' | 'asset'; payload_json: string; created_at: string;
}
interface InitIntentPayload { files: Record<string, string>; packHash: string; commitId: string;
  binaryFiles?: Record<string, string>; variant?: 'starter' | 'generated' | 'clone' }
interface AssetIntentPayload {
  requestHash: string; change: ForgeAssetChange; beforeContent: string | null;
  previousPackHash: string; nextPackHash: string; commitId: string;
}
interface ForgeAuditRow {
  commit_id: string; pack_id: string; source_channel: string; operator_id: string;
  touched_files_json: string; prev_pack_hash: string; next_pack_hash: string; smoke_eval_passed: number;
}
export interface ForgeAdapters {
  // The evaluator must verify the signed PR09 report, not accept values from chat.
  verifyEval?(reportPath: string, options?: { allowExpiredReport?: boolean }): Promise<VerifiedEval>;
  publish?(packDir: string, reportPath: string, sessionId: string,
    options?: { allowExpiredReport?: boolean; expectedReportSha256?: string }): Promise<ForgeRelease>;
}
export interface ForgeSession {
  id: string; display_no: number; actor_union_id: string; chat_id: string; origin_root_id: string | null;
  pack_id: string; goal: string; stage: ForgeStage;
  proposal_json: string | null; pack_hash: string | null; eval_json: string | null; release_json: string | null;
  approval_token_sha: string | null; approval_card_id: string | null; approval_channel: string | null;
  approval_expires_at: string | null; created_at: string; updated_at: string;
}

const packIdPattern = /^[a-z][a-z0-9-]*$/;
const shaPattern = /^[0-9a-f]{64}$/;
const hash = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');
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
    .join('\n');
}
async function assertPackRoot(packDir: string): Promise<void> {
  const absolute = path.resolve(packDir);
  if (path.basename(path.dirname(absolute)) !== 'crews') throw new Error('ONTOLOGY_FENCE_DENIED');
  await assertOntologyOnlyMutation(path.dirname(path.dirname(absolute)), path.basename(absolute), 'crew.yaml');
}
async function releaseContentHash(packDir: string): Promise<string> {
  await assertPackRoot(packDir);
  return packContentHash(await collectPackFiles(packDir));
}
function contentHashWithChange(files: PackFile[], change: ForgeAssetChange): string {
  const next = files.filter((file) => file.path !== change.relativePath);
  if (change.content !== null) {
    next.push({ path: change.relativePath, bytes: Buffer.from(change.content), sha256: hash(change.content) });
  }
  next.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  return packContentHash(next);
}
async function existingPackFiles(packDir: string): Promise<string[]> {
  const files: string[] = [];
  async function visit(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error('FORGE_INIT_RECOVERY_CONFLICT');
      if (entry.isDirectory()) await visit(file);
      else if (entry.isFile()) files.push(path.relative(packDir, file).split(path.sep).join('/'));
      else throw new Error('FORGE_INIT_RECOVERY_CONFLICT');
    }
  }
  await visit(packDir);
  return files;
}
export function forgeLabel(session: Pick<ForgeSession, 'display_no'>): string { return `F-${String(session.display_no).padStart(4, '0')}`; }
function equalHash(left: string, right: string): boolean {
  if (!shaPattern.test(left) || !shaPattern.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}
function validateProposal(proposal: ForgeProposal): void {
  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal) ||
    Buffer.byteLength(JSON.stringify(proposal)) > 16_000) throw new Error('FORGE_PROPOSAL_INVALID');
  const { source, roles, workflow, environmentContract } = proposal;
  if (!source || typeof source !== 'object' || !['goal', 'github', 'registered'].includes(source.kind) ||
    typeof source.locator !== 'string' || !source.locator.trim() ||
    typeof source.revision !== 'string' || !source.revision.trim() ||
    !shaPattern.test(source.contentSha256)) throw new Error('FORGE_SOURCE_INVALID');
  if (source.kind === 'github') {
    let url: URL;
    try { url = new URL(source.locator); } catch { throw new Error('FORGE_SOURCE_INVALID'); }
    if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.username || url.password ||
      url.search || url.hash || url.pathname.split('/').filter(Boolean).length !== 2 ||
      !/^[0-9a-f]{40}$/.test(source.revision)) throw new Error('FORGE_SOURCE_INVALID');
  }
  if (source.kind === 'registered' && (!packIdPattern.test(source.locator) || !source.revision ||
    source.revision.length > 100)) throw new Error('FORGE_SOURCE_INVALID');
  if (!Array.isArray(roles) || roles.length < 3 || roles.length > 5 ||
    roles.filter((role) => role?.duty === 'coordinate').length !== 1 ||
    roles.filter((role) => role?.duty === 'audit').length !== 1) throw new Error('FORGE_ROLE_TOPOLOGY_INVALID');
  const ids = new Set<string>();
  for (const role of roles) {
    if (!role || typeof role !== 'object' || typeof role.id !== 'string' ||
      !packIdPattern.test(role.id) || ids.has(role.id) || typeof role.purpose !== 'string' || !role.purpose.trim() ||
      !['coordinate', 'produce', 'audit'].includes(role.duty) ||
      !Array.isArray(role.skills) || !role.skills.length || new Set(role.skills).size !== role.skills.length ||
      role.skills.some((item) => typeof item !== 'string' || !packIdPattern.test(item)) ||
      !Array.isArray(role.wikiTopics) || !role.wikiTopics.length ||
      role.wikiTopics.some((item) => typeof item !== 'string' || !item.trim())) {
      throw new Error('FORGE_ROLE_INVALID');
    }
    ids.add(role.id);
  }
  if (!workflow || !Array.isArray(workflow.nodes) || !workflow.nodes.length ||
    !Array.isArray(workflow.humanGates) || !workflow.humanGates.length ||
    workflow.nodes.some((item) => typeof item !== 'string' || !packIdPattern.test(item.replaceAll('_', '-'))) ||
    new Set(workflow.nodes).size !== workflow.nodes.length ||
    new Set(workflow.humanGates).size !== workflow.humanGates.length ||
    workflow.humanGates.some((item) => typeof item !== 'string' || !workflow.nodes.includes(item)) ||
    !environmentContract || typeof environmentContract !== 'object' || Array.isArray(environmentContract)) {
    throw new Error('FORGE_WORKFLOW_INVALID');
  }
}

export class CrewForge {
  private readonly publishingInFlight = new Set<string>();
  constructor(private readonly db: CrewDb, private readonly repoRoot: string, private readonly adapters: ForgeAdapters = {},
    private readonly allowedAdminUnionIds: ReadonlySet<string> = new Set(),
    private readonly now: () => Date = () => new Date(),
    private readonly allowPreexistingPackFixture = false,
    private readonly host?: HostEnvironment,
    private readonly configuredAdapters?: ReadonlySet<string>) {}

  private executionCheck(pack: Awaited<ReturnType<typeof loadCrewPack>>) {
    return doctorCheckExecution(pack, serviceRuntimeCapabilities(this.host, this.configuredAdapters));
  }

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

  listOwned(actor: ForgeActor): ForgeSession[] {
    if (!this.allowedAdminUnionIds.has(actor.unionId)) throw new Error('FORGE_FORBIDDEN');
    return this.db.raw.prepare('SELECT * FROM crewforge_sessions WHERE actor_union_id=? AND chat_id=? ORDER BY updated_at DESC LIMIT 100')
      .all(actor.unionId, actor.chatId) as unknown as ForgeSession[];
  }

  registeredVersions(actor: ForgeActor): Array<ForgeRegisteredSource & { name: string }> {
    if (!this.allowedAdminUnionIds.has(actor.unionId)) throw new Error('FORGE_FORBIDDEN');
    const rows = this.db.raw.prepare(`SELECT pack_id,version,pack_hash,manifest_json FROM crew_packs
      WHERE status IN ('active','canary','archived') ORDER BY published_at DESC,rowid DESC LIMIT 100`)
      .all() as Array<{ pack_id: string; version: string; pack_hash: string; manifest_json: string }>;
    return rows.map((row) => ({ packId: row.pack_id, version: row.version, packHash: row.pack_hash,
      name: (JSON.parse(row.manifest_json) as { name?: string }).name ?? row.pack_id }));
  }

  async cloneRegisteredScaffold(id: string, actor: ForgeActor, source: ForgeRegisteredSource): Promise<ForgeSession> {
    const row = this.get(id, actor);
    if (row.stage !== 'deconstruct' && row.stage !== 'scaffold') throw new Error('FORGE_STAGE_CONFLICT');
    if (!packIdPattern.test(source.packId) || !source.version || source.version.length > 100 ||
      !shaPattern.test(source.packHash) || source.packId === row.pack_id) throw new Error('FORGE_SOURCE_INVALID');
    const registered = this.db.raw.prepare(`SELECT storage_dir FROM crew_packs
      WHERE pack_id=? AND version=? AND pack_hash=? AND status IN ('active','canary','archived')`)
      .get(source.packId, source.version, source.packHash) as { storage_dir: string } | undefined;
    if (!registered) throw new Error('FORGE_SOURCE_NOT_REGISTERED');
    const snapshots = path.resolve(this.repoRoot, 'data', 'pack-snapshots');
    const sourceDir = path.resolve(registered.storage_dir);
    if (!sourceDir.startsWith(`${snapshots}${path.sep}`)) throw new Error('FORGE_SOURCE_PATH_INVALID');
    await assertSafePath(this.repoRoot, path.relative(this.repoRoot, sourceDir));
    if ((await lstat(sourceDir)).isSymbolicLink() || await hashPack(sourceDir) !== source.packHash) {
      throw new Error('FORGE_SOURCE_CHANGED');
    }
    const pack = await loadCrewPack(sourceDir);
    if (pack.manifest.id !== source.packId || pack.manifest.version !== source.version) throw new Error('FORGE_SOURCE_CHANGED');
    if (!this.executionCheck(pack).ok) throw new Error('FORGE_SOURCE_EXECUTION_UNSUPPORTED');
    const files = await collectPackFiles(sourceDir);
    if (await hashPack(sourceDir) !== source.packHash) throw new Error('FORGE_SOURCE_CHANGED');
    const coordinator = pack.workflow.coordinator;
    const auditRole = pack.workflow.nodes.find((node) => node.type === 'review')?.role;
    if (!auditRole || auditRole === coordinator || pack.manifest.roles.length < 3 || pack.manifest.roles.length > 5 ||
      pack.manifest.roles.some((role) => !role.skills?.length)) throw new Error('FORGE_SOURCE_TOPOLOGY_UNSUPPORTED');
    const proposal: ForgeProposal = {
      source: { kind: 'registered', locator: source.packId, revision: source.version, contentSha256: source.packHash },
      roles: pack.manifest.roles.map((role) => ({ id: role.id, purpose: `${role.id} 源团队角色`, skills: role.skills!,
        wikiTopics: ['源团队知识库'], duty: role.id === coordinator ? 'coordinate' : role.id === auditRole ? 'audit' : 'produce' })),
      workflow: { nodes: pack.workflow.nodes.map((node) => node.id),
        humanGates: pack.workflow.nodes.filter((node) => node.type === 'human_gate').map((node) => node.id) },
      environmentContract: pack.manifest.environmentContract,
    };
    const current = row.stage === 'deconstruct'
      ? this.recordDeconstruction(id, actor, proposal, `forge:clone-proposal:${id}`) : row;
    const recorded = JSON.parse(current.proposal_json ?? 'null') as ForgeProposal | null;
    if (!recorded || !isDeepStrictEqual(recorded.source, proposal.source)) throw new Error('FORGE_SOURCE_CHANGED');
    const textFiles: Record<string, string> = {};
    const binaryFiles: Record<string, string> = {};
    for (const file of files) {
      if (/\.(?:md|ya?ml)$/.test(file.path)) {
        const content = Buffer.from(file.bytes).toString('utf8');
        if (!Buffer.from(content).equals(Buffer.from(file.bytes))) throw new Error('FORGE_SOURCE_ENCODING_INVALID');
        textFiles[file.path] = content;
      } else binaryFiles[file.path] = Buffer.from(file.bytes).toString('base64');
    }
    if (!Object.hasOwn(textFiles, 'evals/promptfooconfig.yaml')) {
      const harness = await runPackHarness(pack);
      const reachable = harness.nodes.map((item) => pack.workflow.nodes.find((node) => node.id === item.nodeId)!);
      textFiles['evals/promptfooconfig.yaml'] = YAML.stringify(candidateEvalConfig(row.pack_id, reachable));
    }
    if (await hashPack(sourceDir) !== source.packHash) throw new Error('FORGE_SOURCE_CHANGED');
    textFiles['crew.yaml'] = YAML.stringify({ ...pack.manifest, id: row.pack_id,
      name: `${pack.manifest.name} 草稿` });
    return this.initScaffold(id, actor, 'clone', textFiles, binaryFiles);
  }

  start(actor: ForgeActor, packId: string, goal: string, idempotencyKey: string,
    originRootId?: string): ForgeSession {
    if (!this.allowedAdminUnionIds.has(actor.unionId)) throw new Error('FORGE_FORBIDDEN');
    if (!actor.unionId || !actor.chatId || !packIdPattern.test(packId) || !goal.trim() || goal.length > 4000 ||
      !idempotencyKey || (originRootId !== undefined && !originRootId.trim())) {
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
        if (previous.pack_id !== packId || previous.goal !== goal.trim() ||
          (originRootId !== undefined && previous.origin_root_id !== originRootId)) throw new Error('FORGE_REPLAY_CONFLICT');
        return previous;
      }
      if (this.db.raw.prepare('SELECT 1 FROM crewforge_sessions WHERE pack_id=?')
        .get(packId)) throw new Error('FORGE_PACK_IN_USE');
      if (!this.allowPreexistingPackFixture) {
        try { lstatSync(path.join(this.repoRoot, 'crews', packId)); throw new Error('CREWPACK_ALREADY_EXISTS'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
      const nextNo = (this.db.raw.prepare('SELECT coalesce(max(display_no),0)+1 AS n FROM crewforge_sessions').get() as { n: number }).n;
      this.db.raw.prepare(`INSERT INTO crewforge_sessions(id,display_no,actor_union_id,chat_id,origin_root_id,pack_id,goal,stage,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,'deconstruct',?,?)`).run(id, nextNo, actor.unionId, actor.chatId,
          originRootId ?? null, packId, goal.trim(), at, at);
      this.db.raw.prepare(`INSERT INTO admin_action_receipts(idempotency_key,actor_union_id,chat_id,action_kind,result_json,created_at)
        VALUES(?,?,?,?,?,?)`).run(idempotencyKey, actor.unionId, actor.chatId, 'forge_start', JSON.stringify({ sessionId: id }), at);
      return this.get(id, actor);
    });
  }

  recordGoalDeconstruction(id: string, actor: ForgeActor, draft: ForgeGoalProposal,
    idempotencyKey: string): ForgeSession {
    if (!draft || typeof draft !== 'object' || Array.isArray(draft) || 'source' in draft || !idempotencyKey) {
      throw new Error('FORGE_PROPOSAL_INVALID');
    }
    const row = this.get(id, actor);
    return this.recordDeconstruction(row.id, actor, { ...draft,
      source: { kind: 'goal', locator: '管理员原始目标', revision: '1', contentSha256: hash(row.goal) } },
    idempotencyKey);
  }

  recordDeconstruction(id: string, actor: ForgeActor, proposal: ForgeProposal,
    idempotencyKey?: string): ForgeSession {
    const row = this.get(id, actor);
    validateProposal(proposal);
    if (proposal.source.kind === 'goal' && proposal.source.contentSha256 !== hash(row.goal)) throw new Error('FORGE_SOURCE_MISMATCH');
    const proposalJson = JSON.stringify(proposal);
    return this.db.transaction(() => {
      if (idempotencyKey) {
        const prior = this.db.raw.prepare('SELECT actor_union_id,chat_id,action_kind,result_json FROM admin_action_receipts WHERE idempotency_key=?')
          .get(idempotencyKey) as { actor_union_id: string; chat_id: string; action_kind: string; result_json: string } | undefined;
        if (prior) {
          const receipt = JSON.parse(prior.result_json) as { sessionId: string; proposalSha256: string };
          if (prior.actor_union_id !== actor.unionId || prior.chat_id !== actor.chatId ||
            prior.action_kind !== 'forge_proposal' || receipt.sessionId !== row.id ||
            receipt.proposalSha256 !== hash(proposalJson)) throw new Error('FORGE_REPLAY_CONFLICT');
          return this.get(row.id, actor);
        }
      }
      const changed = this.db.raw.prepare("UPDATE crewforge_sessions SET stage='scaffold',proposal_json=?,updated_at=? WHERE id=? AND stage='deconstruct'")
        .run(proposalJson, this.now().toISOString(), row.id);
      if (!changed.changes) throw new Error('FORGE_STAGE_CONFLICT');
      if (idempotencyKey) this.db.raw.prepare(`INSERT INTO admin_action_receipts
        (idempotency_key,actor_union_id,chat_id,action_kind,result_json,created_at) VALUES(?,?,?,?,?,?)`)
        .run(idempotencyKey, actor.unionId, actor.chatId, 'forge_proposal',
          JSON.stringify({ sessionId: row.id, proposalSha256: hash(proposalJson) }), this.now().toISOString());
      return this.get(row.id, actor);
    });
  }

  async initScaffold(id: string, actor: ForgeActor,
    variant: 'starter' | 'generated' | 'clone' = 'starter', cloneFiles?: Record<string, string>,
    cloneBinaryFiles?: Record<string, string>): Promise<ForgeSession> {
    const row = this.get(id, actor);
    if (row.stage !== 'scaffold' || !row.proposal_json) throw new Error('FORGE_STAGE_CONFLICT');
    const sourceKind = (JSON.parse(row.proposal_json) as ForgeProposal).source.kind;
    if (sourceKind === 'github') {
      throw new Error('FORGE_GITHUB_SOURCE_UNVERIFIED');
    }
    if ((variant === 'clone') !== (sourceKind === 'registered') || (variant === 'clone' && !cloneFiles)) {
      throw new Error('FORGE_DRAFT_VARIANT_CONFLICT');
    }
    const packDir = path.join(this.repoRoot, 'crews', row.pack_id);
    const pending = this.intentForSession(id);
    if (pending) {
      if (pending.kind !== 'init' || pending.actor_union_id !== actor.unionId || pending.chat_id !== actor.chatId) {
        throw new Error('FORGE_MUTATION_PENDING');
      }
      if (((JSON.parse(pending.payload_json) as InitIntentPayload).variant ?? 'starter') !== variant) {
        throw new Error('FORGE_DRAFT_VARIANT_CONFLICT');
      }
      return this.finishInitIntent(pending, actor);
    }
    const prior = this.db.raw.prepare("SELECT result_json FROM admin_action_receipts WHERE idempotency_key=? AND action_kind='forge_init'")
      .get(`forge:init:${row.id}`) as { result_json: string } | undefined;
    if (prior) {
      if (((JSON.parse(prior.result_json) as { variant?: string }).variant ?? 'starter') !== variant) {
        throw new Error('FORGE_DRAFT_VARIANT_CONFLICT');
      }
      if (!equalHash(await releaseContentHash(packDir), this.auditedPackHash(row.id, actor))) {
        throw new Error('FORGE_AUDIT_CHAIN_MISMATCH');
      }
      return row;
    }
    try { await lstat(packDir); throw new Error('CREWPACK_ALREADY_EXISTS'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const files = variant === 'clone' ? cloneFiles! : variant === 'generated'
      ? generatedPackFiles(row.pack_id, row.goal, JSON.parse(row.proposal_json) as ForgeProposal)
      : starterPackFiles(row.pack_id);
    const contents = [
      ...Object.entries(files).map(([name, body]) => ({ path: name, bytes: Buffer.from(body), sha256: hash(body) })),
      ...Object.entries(cloneBinaryFiles ?? {}).map(([name, body]) => {
        const bytes = Buffer.from(body, 'base64');
        return { path: name, bytes, sha256: hash(bytes) };
      }),
    ];
    contents.sort((a, b) => a.path.localeCompare(b.path, 'en'));
    const payload: InitIntentPayload = { files, ...(variant === 'clone' ? { binaryFiles: cloneBinaryFiles ?? {} } : {}),
      packHash: packContentHash(contents), commitId: randomUUID(), variant };
    const intent: MutationIntentRow = { idempotency_key: `forge:init:${id}`, session_id: id,
      actor_union_id: actor.unionId, chat_id: actor.chatId, kind: 'init',
      payload_json: JSON.stringify(payload), created_at: this.now().toISOString() };
    this.reserveIntent(intent);
    return this.finishInitIntent(intent, actor);
  }

  async generateScaffold(id: string, actor: ForgeActor): Promise<ForgeSession> {
    return this.initScaffold(id, actor, 'generated');
  }

  samplePrompts(id: string, actor: ForgeActor): [ForgeSample, ForgeSample] {
    const row = this.get(id, actor);
    if (!row.proposal_json) throw new Error('FORGE_PROPOSAL_NOT_READY');
    return proposalSamples(row.goal, JSON.parse(row.proposal_json) as ForgeProposal);
  }

  private async scaffoldSnapshot(id: string, actor: ForgeActor): Promise<PackFile[]> {
    const row = this.get(id, actor);
    if (row.stage !== 'scaffold') throw new Error('FORGE_STAGE_CONFLICT');
    if (this.intentForSession(row.id)) throw new Error('FORGE_MUTATION_PENDING');
    const receipt = this.db.raw.prepare("SELECT 1 FROM admin_action_receipts WHERE idempotency_key=? AND action_kind='forge_init'")
      .get(`forge:init:${row.id}`);
    if (!receipt) throw new Error('FORGE_DRAFT_NOT_INITIALIZED');
    const packDir = path.join(this.repoRoot, 'crews', row.pack_id);
    await assertPackRoot(packDir);
    const files = await collectPackFiles(packDir);
    if (!equalHash(packContentHash(files), this.auditedPackHash(row.id, actor))) {
      throw new Error('FORGE_AUDIT_CHAIN_MISMATCH');
    }
    return files;
  }

  async listScaffoldAssets(id: string, actor: ForgeActor): Promise<ForgeDraftAsset[]> {
    const files = await this.scaffoldSnapshot(id, actor);
    return files.filter((file) => /\.(?:md|ya?ml)$/.test(file.path))
      .map((file) => ({ relativePath: file.path, sha256: file.sha256, size: file.bytes.length }));
  }

  async scaffoldContentHash(id: string, actor: ForgeActor): Promise<string> {
    return packContentHash(await this.scaffoldSnapshot(id, actor));
  }

  async listScaffoldTree(id: string, actor: ForgeActor): Promise<Array<ForgeDraftAsset & { editable: boolean }>> {
    return (await this.scaffoldSnapshot(id, actor)).map((file) => ({ relativePath: file.path,
      sha256: file.sha256, size: file.bytes.length, editable: /\.(?:md|ya?ml)$/.test(file.path) }));
  }

  async readScaffoldAssetFull(id: string, actor: ForgeActor, relativePath: string): Promise<ForgeDraftAsset & { content: string }> {
    const files = await this.scaffoldSnapshot(id, actor);
    const file = files.find((item) => item.path === relativePath && /\.(?:md|ya?ml)$/.test(item.path));
    if (!file) throw new Error('FORGE_ASSET_NOT_FOUND');
    if (file.bytes.length > maxAssetBytes) throw new Error('FORGE_ASSET_TOO_LARGE');
    const content = Buffer.from(file.bytes).toString('utf8');
    if (!Buffer.from(content).equals(Buffer.from(file.bytes))) throw new Error('FORGE_ASSET_ENCODING_INVALID');
    return { relativePath, sha256: file.sha256, size: file.bytes.length, content };
  }

  async readScaffoldAsset(id: string, actor: ForgeActor, relativePath: string): Promise<ForgeDraftAsset & { content: string }> {
    const files = await this.scaffoldSnapshot(id, actor);
    const file = files.find((item) => item.path === relativePath && /\.(?:md|ya?ml)$/.test(item.path));
    if (!file) throw new Error('FORGE_ASSET_NOT_FOUND');
    if (file.bytes.length > 12_000) throw new Error('FORGE_ASSET_TOO_LARGE_FOR_CHAT');
    const content = Buffer.from(file.bytes).toString('utf8');
    if (!Buffer.from(content).equals(Buffer.from(file.bytes))) throw new Error('FORGE_ASSET_ENCODING_INVALID');
    return { relativePath, sha256: file.sha256, size: file.bytes.length, content };
  }

  private intentForSession(id: string): MutationIntentRow | undefined {
    return this.db.raw.prepare('SELECT * FROM forge_mutation_intents WHERE session_id=?')
      .get(id) as unknown as MutationIntentRow | undefined;
  }

  private reserveIntent(intent: MutationIntentRow): void {
    try {
      this.db.transaction(() => {
        const actor = { unionId: intent.actor_union_id, chatId: intent.chat_id };
        if (this.get(intent.session_id, actor).stage !== 'scaffold') throw new Error('FORGE_STAGE_CONFLICT');
        if (intent.kind === 'asset') {
          const payload = JSON.parse(intent.payload_json) as AssetIntentPayload;
          if (!equalHash(payload.previousPackHash, this.auditedPackHash(intent.session_id, actor))) {
            throw new Error('FORGE_PACK_CHANGED');
          }
        }
        this.db.raw.prepare(`INSERT INTO forge_mutation_intents
          (idempotency_key,session_id,actor_union_id,chat_id,kind,payload_json,created_at)
          VALUES(?,?,?,?,?,?,?)`).run(intent.idempotency_key, intent.session_id, intent.actor_union_id,
            intent.chat_id, intent.kind, intent.payload_json, intent.created_at);
      });
    } catch (error) {
      if (this.intentForSession(intent.session_id)) throw new Error('FORGE_MUTATION_PENDING');
      throw error;
    }
  }

  protected async pruneAssetDirectory(directory: string): Promise<void> {
    try { await rmdir(directory); }
    catch (error) {
      if (!['ENOTEMPTY', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }

  private async finishInitIntent(intent: MutationIntentRow, actor: ForgeActor): Promise<ForgeSession> {
    const row = this.get(intent.session_id, actor);
    if (intent.kind !== 'init' || row.stage !== 'scaffold' || intent.actor_union_id !== actor.unionId ||
      intent.chat_id !== actor.chatId) throw new Error('FORGE_INIT_RECOVERY_CONFLICT');
    const payload = JSON.parse(intent.payload_json) as InitIntentPayload;
    const binaryFiles = payload.binaryFiles ?? {};
    if (Object.keys(binaryFiles).some((name) => name in payload.files)) throw new Error('FORGE_INIT_RECOVERY_CONFLICT');
    const expected = [
      ...Object.entries(payload.files).map(([name, body]) =>
        ({ path: name, bytes: Buffer.from(body), sha256: hash(body) })),
      ...Object.entries(binaryFiles).map(([name, body]) => {
        const bytes = Buffer.from(body, 'base64');
        return { path: name, bytes, sha256: hash(bytes) };
      }),
    ];
    expected.sort((a, b) => a.path.localeCompare(b.path, 'en'));
    if (!equalHash(packContentHash(expected), payload.packHash)) throw new Error('FORGE_INIT_RECOVERY_CONFLICT');
    const packDir = path.join(this.repoRoot, 'crews', row.pack_id);
    try { await lstat(packDir); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // The creation intent was committed before mkdir. Retrying after a crash
      // can therefore create the same files without adopting another pack.
      if (['generated', 'clone'].includes(payload.variant ?? 'starter')) {
        const crewsDir = path.join(this.repoRoot, 'crews');
        await mkdir(crewsDir, { recursive: true, mode: 0o700 });
        const crewsInfo = await lstat(crewsDir);
        if (!crewsInfo.isDirectory() || crewsInfo.isSymbolicLink()) throw new Error('FORGE_INIT_RECOVERY_CONFLICT');
        await mkdir(packDir, { mode: 0o700 });
      } else await initCrewPackLocal(row.pack_id, path.join(this.repoRoot, 'crews'));
    }
    const info = await lstat(packDir);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('FORGE_INIT_RECOVERY_CONFLICT');
    await assertPackRoot(packDir);
    const existing = await existingPackFiles(packDir);
    if (existing.some((name) => !(name in payload.files) && !(name in binaryFiles))) throw new Error('FORGE_INIT_RECOVERY_CONFLICT');
    for (const name of existing) {
      const file = await assertOntologyOnlyMutation(this.repoRoot, row.pack_id, name);
      const wanted = name in binaryFiles ? Buffer.from(binaryFiles[name]!, 'base64') : Buffer.from(payload.files[name]!);
      if (!Buffer.from(await readFile(file)).equals(wanted)) throw new Error('FORGE_INIT_RECOVERY_CONFLICT');
    }
    for (const [name, body] of [...Object.entries(payload.files), ...Object.entries(binaryFiles).map(([name, body]) =>
      [name, Buffer.from(body, 'base64')] as [string, Buffer])]) {
      if (existing.includes(name)) continue;
      const file = await assertOntologyOnlyMutation(this.repoRoot, row.pack_id, name);
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(file, body, { flag: 'wx', mode: 0o600 });
    }
    const files = await collectPackFiles(packDir);
    if (!equalHash(packContentHash(files), payload.packHash) ||
      files.length !== Object.keys(payload.files).length + Object.keys(binaryFiles).length) {
      throw new Error('FORGE_INIT_RECOVERY_CONFLICT');
    }
    if ((payload.variant ?? 'starter') === 'generated') {
      const pack = await loadCrewPack(packDir);
      const assets = await validatePackAssets(pack);
      const execution = this.executionCheck(pack);
      if (!assets.ok || !execution.ok) throw new Error(`FORGE_GENERATOR_STATIC_FAILED: ${[...assets.issues, ...execution.issues].join('; ')}`);
      await runPackHarness(pack);
    }
    this.db.transaction(() => {
      const active = this.intentForSession(row.id);
      if (!active || active.idempotency_key !== intent.idempotency_key || active.payload_json !== intent.payload_json) {
        throw new Error('FORGE_INIT_RECOVERY_CONFLICT');
      }
      if (this.get(row.id, actor).stage !== 'scaffold') throw new Error('FORGE_STAGE_CONFLICT');
      this.db.raw.prepare(`INSERT INTO ontology_tuning_commits
        (commit_id,pack_id,source_channel,operator_id,touched_files_json,prev_pack_hash,next_pack_hash,smoke_eval_passed,created_at)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(payload.commitId, row.pack_id, 'admin_bot_online', actor.unionId,
          JSON.stringify(files.map((file) => file.path)), '', payload.packHash, 0, intent.created_at);
      this.db.raw.prepare(`INSERT INTO admin_action_receipts
        (idempotency_key,actor_union_id,chat_id,action_kind,result_json,created_at) VALUES(?,?,?,?,?,?)`)
        .run(intent.idempotency_key, actor.unionId, actor.chatId, 'forge_init',
          JSON.stringify({ sessionId: row.id, files: files.map((file) => file.path), packHash: payload.packHash,
            variant: payload.variant ?? 'starter',
            commitId: payload.commitId }), intent.created_at);
      this.db.raw.prepare('DELETE FROM forge_mutation_intents WHERE idempotency_key=?').run(intent.idempotency_key);
    });
    return this.get(row.id, actor);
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
      (change.expectedPackHash !== undefined && !shaPattern.test(change.expectedPackHash)) ||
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
    const pending = this.intentForSession(id);
    if (pending) {
      if (pending.idempotency_key !== idempotencyKey || pending.kind !== 'asset' ||
        pending.actor_union_id !== actor.unionId || pending.chat_id !== actor.chatId ||
        (JSON.parse(pending.payload_json) as AssetIntentPayload).requestHash !== requestHash) {
        throw new Error('FORGE_MUTATION_PENDING');
      }
      return this.finishAssetIntent(pending, actor, false);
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
    await assertPackRoot(packDir);
    const packFiles = await collectPackFiles(packDir);
    const previousPackHash = packContentHash(packFiles);
    if (change.expectedPackHash && !equalHash(previousPackHash, change.expectedPackHash)) {
      throw new Error('FORGE_PACK_CHANGED');
    }
    if (!equalHash(previousPackHash, this.auditedPackHash(row.id, actor))) {
      throw new Error('FORGE_AUDIT_CHAIN_MISMATCH');
    }
    const payload: AssetIntentPayload = { requestHash, change, beforeContent: before,
      previousPackHash, nextPackHash: contentHashWithChange(packFiles, change),
      commitId: randomUUID() };
    const intent: MutationIntentRow = { idempotency_key: idempotencyKey, session_id: id,
      actor_union_id: actor.unionId, chat_id: actor.chatId, kind: 'asset',
      payload_json: JSON.stringify(payload), created_at: this.now().toISOString() };
    this.reserveIntent(intent);
    return this.finishAssetIntent(intent, actor, true);
  }

  private async finishAssetIntent(intent: MutationIntentRow, actor: ForgeActor,
    rollbackOnError: boolean): Promise<ForgeAssetReceipt> {
    const row = this.get(intent.session_id, actor);
    if (intent.kind !== 'asset' || row.stage !== 'scaffold' || intent.actor_union_id !== actor.unionId ||
      intent.chat_id !== actor.chatId) throw new Error('FORGE_MUTATION_RECOVERY_CONFLICT');
    const payload = JSON.parse(intent.payload_json) as AssetIntentPayload;
    if (!equalHash(payload.previousPackHash, this.auditedPackHash(row.id, actor, intent.idempotency_key))) {
      throw new Error('FORGE_AUDIT_CHAIN_MISMATCH');
    }
    const { change, beforeContent } = payload;
    const file = await assertOntologyOnlyMutation(this.repoRoot, row.pack_id, change.relativePath);
    const packDir = path.join(this.repoRoot, 'crews', row.pack_id);
    const currentHash = await releaseContentHash(packDir);
    let currentContent: string | null;
    try { currentContent = await readFile(file, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      currentContent = null;
    }
    const beforeState = currentHash === payload.previousPackHash && currentContent === beforeContent;
    const afterState = currentHash === payload.nextPackHash && currentContent === change.content;
    if (!beforeState && !afterState) throw new Error('FORGE_MUTATION_RECOVERY_CONFLICT');
    const temp = path.join(path.dirname(file), `.${path.basename(file)}.${payload.commitId}.pending`);
    let mutated = false;
    try {
      if (beforeState) {
        if (change.content === null) {
          await rm(file);
          mutated = true;
          if (change.relativePath.includes('/')) await this.pruneAssetDirectory(path.dirname(file));
        } else {
          await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
          // A crash may leave this intent's ignored temporary file behind.
          try {
            const stat = await lstat(temp);
            if (!stat.isFile()) throw new Error('FORGE_MUTATION_RECOVERY_CONFLICT');
            await rm(temp);
          } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
          await writeFile(temp, change.content, { flag: 'wx', mode: 0o600 });
          await rename(temp, file);
          mutated = true;
        }
      }
      if (afterState && change.content === null && change.relativePath.includes('/')) {
        await this.pruneAssetDirectory(path.dirname(file));
      }
      if (!equalHash(await releaseContentHash(packDir), payload.nextPackHash)) {
        throw new Error('FORGE_MUTATION_RECOVERY_CONFLICT');
      }
      const receipt: ForgeAssetReceipt = { sessionId: row.id, relativePath: change.relativePath,
        beforeSha256: change.beforeSha256, afterSha256: change.afterSha256,
        previousPackHash: payload.previousPackHash, nextPackHash: payload.nextPackHash,
        diff: changeDiff(change.relativePath, beforeContent ?? '', change.content ?? '') };
      this.db.transaction(() => {
        const active = this.intentForSession(row.id);
        if (!active || active.idempotency_key !== intent.idempotency_key || active.payload_json !== intent.payload_json) {
          throw new Error('FORGE_MUTATION_RECOVERY_CONFLICT');
        }
        if (this.get(row.id, actor).stage !== 'scaffold') throw new Error('FORGE_STAGE_CONFLICT');
        this.db.raw.prepare(`INSERT INTO ontology_tuning_commits
          (commit_id,pack_id,source_channel,operator_id,touched_files_json,prev_pack_hash,next_pack_hash,smoke_eval_passed,created_at)
          VALUES(?,?,?,?,?,?,?,?,?)`).run(payload.commitId, row.pack_id, 'admin_bot_online', actor.unionId,
            JSON.stringify([change.relativePath]), payload.previousPackHash, payload.nextPackHash, 0, intent.created_at);
        this.db.raw.prepare(`INSERT INTO admin_action_receipts
          (idempotency_key,actor_union_id,chat_id,action_kind,result_json,created_at) VALUES(?,?,?,?,?,?)`)
          .run(intent.idempotency_key, actor.unionId, actor.chatId, 'forge_asset_write',
            JSON.stringify({ requestHash: payload.requestHash, receipt, commitId: payload.commitId }), intent.created_at);
        this.db.raw.prepare('DELETE FROM forge_mutation_intents WHERE idempotency_key=?').run(intent.idempotency_key);
      });
      return receipt;
    } catch (error) {
      if (rollbackOnError) {
        if (mutated) {
          if (beforeContent === null) await rm(file, { force: true });
          else {
            const rollback = `${temp}.rollback`;
            await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
            await rm(rollback, { force: true });
            await writeFile(rollback, beforeContent, { flag: 'wx', mode: 0o600 });
            await rename(rollback, file);
          }
        }
        if (equalHash(await releaseContentHash(packDir), payload.previousPackHash)) {
          this.db.raw.prepare('DELETE FROM forge_mutation_intents WHERE idempotency_key=?').run(intent.idempotency_key);
        }
      }
      throw error;
    } finally { await rm(temp, { force: true }); }
  }

  async recoverMutationIntents(): Promise<{ recovered: number; failed: number }> {
    const rows = this.db.raw.prepare('SELECT * FROM forge_mutation_intents ORDER BY created_at LIMIT 100')
      .all() as unknown as MutationIntentRow[];
    let recovered = 0;
    let failed = 0;
    for (const intent of rows) {
      try {
        const actor = { unionId: intent.actor_union_id, chatId: intent.chat_id };
        if (intent.kind === 'init') await this.finishInitIntent(intent, actor);
        else await this.finishAssetIntent(intent, actor, false);
        recovered++;
      } catch { failed++; }
    }
    return { recovered, failed };
  }

  private auditedPackHash(id: string, actor: ForgeActor, currentIntentKey?: string): string {
    const pending = this.intentForSession(id);
    if (pending && pending.idempotency_key !== currentIntentKey) throw new Error('FORGE_MUTATION_PENDING');
    const row = this.get(id, actor);
    const initial = this.db.raw.prepare("SELECT result_json FROM admin_action_receipts WHERE idempotency_key=? AND action_kind='forge_init'")
      .get(`forge:init:${id}`) as { result_json: string } | undefined;
    if (!initial) throw new Error('FORGE_DRAFT_NOT_INITIALIZED');
    const init = JSON.parse(initial.result_json) as { sessionId: string; files: string[]; packHash: string; commitId?: string };
    if (init.sessionId !== id || !init.commitId || !shaPattern.test(init.packHash)) {
      throw new Error('FORGE_AUDIT_CHAIN_MISMATCH');
    }
    const receipts = this.db.raw.prepare("SELECT result_json FROM admin_action_receipts WHERE action_kind='forge_asset_write' AND actor_union_id=? AND chat_id=? ORDER BY rowid")
      .all(actor.unionId, actor.chatId) as Array<{ result_json: string }>;
    const changes = receipts.map((item) => JSON.parse(item.result_json) as {
      receipt: ForgeAssetReceipt; commitId?: string;
    }).filter((item) => item.receipt.sessionId === id);
    const audits = this.db.raw.prepare("SELECT * FROM ontology_tuning_commits WHERE pack_id=? AND source_channel='admin_bot_online' AND operator_id=? ORDER BY rowid")
      .all(row.pack_id, actor.unionId) as unknown as ForgeAuditRow[];
    if (audits.length !== changes.length + 1) throw new Error('FORGE_AUDIT_CHAIN_MISMATCH');
    const [origin, ...edits] = audits;
    if (!origin || origin.commit_id !== init.commitId || origin.prev_pack_hash !== '' ||
      !equalHash(origin.next_pack_hash, init.packHash) || origin.smoke_eval_passed !== 0 ||
      !isDeepStrictEqual(JSON.parse(origin.touched_files_json), init.files)) throw new Error('FORGE_AUDIT_CHAIN_MISMATCH');
    let current = init.packHash;
    for (let index = 0; index < changes.length; index++) {
      const item = changes[index]!;
      const audit = edits[index];
      if (!audit || !item.commitId || audit.commit_id !== item.commitId ||
        !equalHash(item.receipt.previousPackHash, current) ||
        !equalHash(audit.prev_pack_hash, current) ||
        !equalHash(item.receipt.nextPackHash, audit.next_pack_hash) ||
        audit.smoke_eval_passed !== 0 ||
        !isDeepStrictEqual(JSON.parse(audit.touched_files_json), [item.receipt.relativePath])) {
        throw new Error('FORGE_AUDIT_CHAIN_MISMATCH');
      }
      current = item.receipt.nextPackHash;
    }
    return current;
  }

  async recordScaffold(id: string, actor: ForgeActor): Promise<ForgeSession> {
    const row = this.get(id, actor);
    if (row.stage !== 'scaffold' || !row.proposal_json) throw new Error('FORGE_STAGE_CONFLICT');
    if (this.intentForSession(id)) throw new Error('FORGE_MUTATION_PENDING');
    const packDir = path.join(this.repoRoot, 'crews', row.pack_id);
    await assertPackRoot(packDir);
    const initialFiles = await collectPackFiles(packDir);
    const pack = await loadCrewPack(packDir);
    if (pack.manifest.id !== row.pack_id || pack.dir !== path.resolve(packDir)) throw new Error('FORGE_PACK_MISMATCH');
    const initialized = this.db.raw.prepare("SELECT 1 FROM admin_action_receipts WHERE idempotency_key=? AND action_kind='forge_init'")
      .get(`forge:init:${id}`);
    // Manual packs have no per-file fence/audit trail. The resident admin service
    // always uses the default false; old test fixtures may opt in explicitly.
    if (!initialized && !this.allowPreexistingPackFixture) throw new Error('FORGE_DRAFT_NOT_INITIALIZED');
    let auditedHash: string | undefined;
    if (initialized) {
      auditedHash = this.auditedPackHash(id, actor);
      if (!equalHash(packContentHash(initialFiles), auditedHash)) throw new Error('FORGE_AUDIT_CHAIN_MISMATCH');
      const proposal = JSON.parse(row.proposal_json) as ForgeProposal;
      const actualRoles = new Map(pack.manifest.roles.map((role) => [role.id, role]));
      const expectedNodes = new Set(proposal.workflow.nodes);
      const actualNodes = new Set(pack.workflow.nodes.map((node) => node.id));
      const actualGates = pack.workflow.nodes.filter((node) => node.type === 'human_gate').map((node) => node.id);
      const coordinator = proposal.roles.find((role) => role.duty === 'coordinate')!;
      const auditor = proposal.roles.find((role) => role.duty === 'audit')!;
      if (pack.workflow.coordinator !== coordinator.id ||
        !pack.workflow.nodes.some((node) => node.type === 'review' && node.role === auditor.id) ||
        actualRoles.size !== proposal.roles.length || proposal.roles.some((role) => {
        const actual = actualRoles.get(role.id);
        return !actual || [...(actual.skills ?? [])].sort().join(',') !== [...role.skills].sort().join(',');
      }) || actualNodes.size !== expectedNodes.size || [...expectedNodes].some((node) => !actualNodes.has(node)) ||
        actualGates.length !== proposal.workflow.humanGates.length ||
        proposal.workflow.humanGates.some((node) => !actualGates.includes(node)) ||
        !isDeepStrictEqual(pack.manifest.environmentContract, proposal.environmentContract)) {
        throw new Error('FORGE_PROPOSAL_PACK_MISMATCH');
      }
    }
    const [assets, execution] = await Promise.all([validatePackAssets(pack), Promise.resolve(this.executionCheck(pack))]);
    if (!assets.ok || !execution.ok) throw new Error(`FORGE_STATIC_GATE_FAILED: ${[...assets.issues, ...execution.issues].join('; ')}`);
    if (initialized) {
      const evaluation = await doctorCheckEvalDraft(pack);
      if (!evaluation.ok) throw new Error(`FORGE_EVAL_CONFIG_INVALID: ${evaluation.issues.join('; ')}`);
    }
    const packHash = await releaseContentHash(packDir);
    return this.db.transaction(() => {
      if (auditedHash && (!equalHash(packHash, auditedHash) ||
        !equalHash(packHash, this.auditedPackHash(row.id, actor)))) {
        throw new Error('FORGE_AUDIT_CHAIN_MISMATCH');
      }
      const updated = this.db.raw.prepare("UPDATE crewforge_sessions SET stage='trial',pack_hash=?,updated_at=? WHERE id=? AND stage='scaffold'")
        .run(packHash, this.now().toISOString(), row.id);
      if (!updated.changes) throw new Error('FORGE_STAGE_CONFLICT');
      return this.get(row.id, actor);
    });
  }

  async recordTrialReportName(id: string, actor: ForgeActor, reportName: string,
    idempotencyKey: string): Promise<ForgeSession> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.json$/.test(reportName) || reportName.includes('..') ||
      !idempotencyKey) throw new Error('FORGE_REPORT_NAME_INVALID');
    return this.recordTrial(id, actor, path.join(this.repoRoot, 'data', 'forge-reports', reportName), idempotencyKey);
  }

  async recordTrial(id: string, actor: ForgeActor, reportPath: string,
    idempotencyKey?: string): Promise<ForgeSession> {
    const row = this.get(id, actor);
    if (!row.pack_hash) throw new Error('FORGE_STAGE_CONFLICT');
    if (!this.executionCheck(await loadCrewPack(path.join(this.repoRoot, 'crews', row.pack_id))).ok) {
      throw new Error('FORGE_RUNTIME_UNAVAILABLE');
    }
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
    return this.db.transaction(() => {
      if (idempotencyKey) {
        const prior = this.db.raw.prepare('SELECT actor_union_id,chat_id,action_kind,result_json FROM admin_action_receipts WHERE idempotency_key=?')
          .get(idempotencyKey) as { actor_union_id: string; chat_id: string; action_kind: string; result_json: string } | undefined;
        if (prior) {
          const receipt = JSON.parse(prior.result_json) as { sessionId: string; reportSha256: string; packHash: string };
          if (prior.actor_union_id !== actor.unionId || prior.chat_id !== actor.chatId ||
            prior.action_kind !== 'forge_trial_report' || receipt.sessionId !== row.id ||
            !equalHash(receipt.reportSha256, result.reportSha256) || !equalHash(receipt.packHash, result.packHash)) {
            throw new Error('FORGE_REPLAY_CONFLICT');
          }
          return this.get(row.id, actor);
        }
      }
      const updated = this.db.raw.prepare("UPDATE crewforge_sessions SET stage='review',eval_json=?,updated_at=? WHERE id=? AND stage='trial' AND pack_hash=?")
        .run(JSON.stringify(result), this.now().toISOString(), row.id, row.pack_hash);
      if (!updated.changes) throw new Error('FORGE_STAGE_CONFLICT');
      if (idempotencyKey) this.db.raw.prepare(`INSERT INTO admin_action_receipts
        (idempotency_key,actor_union_id,chat_id,action_kind,result_json,created_at) VALUES(?,?,?,?,?,?)`)
        .run(idempotencyKey, actor.unionId, actor.chatId, 'forge_trial_report',
          JSON.stringify({ sessionId: row.id, reportSha256: result.reportSha256, packHash: result.packHash }),
          this.now().toISOString());
      return this.get(row.id, actor);
    });
  }

  returnToScaffold(id: string, actor: ForgeActor, reason: string,
    idempotencyKey: string): ForgeSession {
    const row = this.get(id, actor);
    const note = reason.trim();
    if (!idempotencyKey || note.length < 8 || note.length > 1000 || /[\x00-\x08\x0b\x0e-\x1f]/.test(note)) {
      throw new Error('FORGE_REWORK_INVALID');
    }
    return this.db.transaction(() => {
      const prior = this.db.raw.prepare('SELECT actor_union_id,chat_id,action_kind,result_json FROM admin_action_receipts WHERE idempotency_key=?')
        .get(idempotencyKey) as { actor_union_id: string; chat_id: string; action_kind: string; result_json: string } | undefined;
      if (prior) {
        const receipt = JSON.parse(prior.result_json) as { sessionId: string; reasonSha256: string };
        if (prior.actor_union_id !== actor.unionId || prior.chat_id !== actor.chatId ||
          prior.action_kind !== 'forge_rework' || receipt.sessionId !== row.id ||
          receipt.reasonSha256 !== hash(note)) throw new Error('FORGE_REPLAY_CONFLICT');
        return this.get(row.id, actor);
      }
      if (row.stage !== 'trial' && row.stage !== 'review') throw new Error('FORGE_STAGE_CONFLICT');
      if (this.db.raw.prepare(`SELECT 1 FROM forge_eval_jobs WHERE session_id=?
        AND status IN ('queued','running','canceling') LIMIT 1`).get(row.id)) throw new Error('FORGE_EVAL_IN_PROGRESS');
      const priorEval = row.eval_json ? JSON.parse(row.eval_json) as VerifiedEval : null;
      const updated = this.db.raw.prepare(`UPDATE crewforge_sessions SET stage='scaffold',pack_hash=NULL,eval_json=NULL,
        approval_token_sha=NULL,approval_card_id=NULL,approval_channel=NULL,approval_expires_at=NULL,updated_at=? WHERE id=? AND stage=?`)
        .run(this.now().toISOString(), row.id, row.stage);
      if (!updated.changes) throw new Error('FORGE_STAGE_CONFLICT');
      this.db.raw.prepare(`INSERT INTO admin_action_receipts
        (idempotency_key,actor_union_id,chat_id,action_kind,result_json,created_at) VALUES(?,?,?,?,?,?)`)
        .run(idempotencyKey, actor.unionId, actor.chatId, 'forge_rework',
          JSON.stringify({ sessionId: row.id, reasonSha256: hash(note), reason: note,
            fromStage: row.stage, priorPackHash: row.pack_hash, priorReportSha256: priorEval?.reportSha256 ?? null }),
          this.now().toISOString());
      return this.get(row.id, actor);
    });
  }

  async armReview(id: string, actor: ForgeActor, cardId: string): Promise<{ token: string; session: ForgeSession }> {
    const row = this.get(id, actor);
    if (row.stage !== 'review' || !row.eval_json || !row.pack_hash || !cardId) throw new Error('FORGE_STAGE_CONFLICT');
    if (!equalHash(await releaseContentHash(path.join(this.repoRoot, 'crews', row.pack_id)), row.pack_hash)) throw new Error('FORGE_PACK_CHANGED');
    if (!this.executionCheck(await loadCrewPack(path.join(this.repoRoot, 'crews', row.pack_id))).ok) {
      throw new Error('FORGE_RUNTIME_UNAVAILABLE');
    }
    const token = randomBytes(24).toString('base64url');
    const updated = this.db.raw.prepare("UPDATE crewforge_sessions SET approval_token_sha=?,approval_card_id=?,approval_channel='feishu-card',approval_expires_at=NULL,updated_at=? WHERE id=? AND stage='review'")
      .run(hash(token), cardId, this.now().toISOString(), id);
    if (!updated.changes) throw new Error('FORGE_STAGE_CONFLICT');
    return { token, session: this.get(id, actor) };
  }

  async armWebReview(id: string, actor: ForgeActor, approvalId: string): Promise<{ token: string; expiresAt: string }> {
    if (!/^[a-f0-9-]{36}$/.test(approvalId)) throw new Error('FORGE_APPROVAL_INVALID');
    id = this.get(id, actor).id;
    const evidence = await this.reviewEvidence(id, actor);
    this.requireWebEvaluation(id, actor, evidence.packHash, evidence.evaluation.reportPath);
    const token = randomBytes(24).toString('base64url');
    const expiresAt = new Date(this.now().getTime() + 5 * 60_000).toISOString();
    const changed = this.db.raw.prepare(`UPDATE crewforge_sessions SET approval_token_sha=?,approval_card_id=?,
      approval_channel='web',approval_expires_at=?,updated_at=?
      WHERE id=? AND stage='review' AND pack_hash=?`)
      .run(hash(token), `web:${approvalId}`, expiresAt, this.now().toISOString(), id, evidence.packHash);
    if (!changed.changes) throw new Error('FORGE_STAGE_CONFLICT');
    return { token, expiresAt };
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
    await assertPackRoot(packDir);
    const pack = await loadCrewPack(packDir);
    if (!this.executionCheck(pack).ok) throw new Error('FORGE_RUNTIME_UNAVAILABLE');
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
      (row.approval_channel !== null && row.approval_channel !== 'feishu-card') ||
      cardId !== row.approval_card_id || !equalHash(hash(token), row.approval_token_sha)) throw new Error('FORGE_APPROVAL_INVALID');
    return this.publishApproved(row);
  }

  async publishWeb(id: string, actor: ForgeActor, approvalId: string, token: string,
    expectedPackHash: string, reportSha256: string): Promise<ForgeSession> {
    const row = this.get(id, actor);
    const expiry = row.approval_expires_at ? Date.parse(row.approval_expires_at) : NaN;
    if (row.stage !== 'review' || row.approval_channel !== 'web' ||
      row.approval_card_id !== `web:${approvalId}` || !row.approval_token_sha ||
      !equalHash(hash(token), row.approval_token_sha) || !Number.isFinite(expiry) ||
      expiry <= this.now().getTime() || !row.pack_hash ||
      !equalHash(row.pack_hash, expectedPackHash) || !row.eval_json ||
      !equalHash((JSON.parse(row.eval_json) as VerifiedEval).reportSha256, reportSha256)) {
      throw new Error('FORGE_APPROVAL_INVALID');
    }
    this.requireWebEvaluation(row.id, actor, row.pack_hash, (JSON.parse(row.eval_json) as VerifiedEval).reportPath);
    return this.publishApproved(row);
  }

  private requireWebEvaluation(id: string, actor: ForgeActor, packHash: string, reportPath: string): void {
    const row = this.db.raw.prepare(`SELECT report_name FROM forge_eval_jobs WHERE session_id=? AND actor_union_id=?
      AND chat_id=? AND pack_hash=? AND report_name=? AND status='succeeded' AND created_at > coalesce((
        SELECT max(created_at) FROM admin_action_receipts WHERE actor_union_id=? AND chat_id=?
          AND action_kind='forge_rework' AND json_extract(result_json,'$.sessionId')=?), '')
      ORDER BY updated_at DESC LIMIT 1`)
      .get(id, actor.unionId, actor.chatId, packHash, path.basename(reportPath),
        actor.unionId, actor.chatId, id) as { report_name: string | null } | undefined;
    if (!row?.report_name || path.basename(reportPath) !== row.report_name) throw new Error('FORGE_WEB_EVAL_REQUIRED');
  }

  private async publishApproved(row: ForgeSession): Promise<ForgeSession> {
    if (row.stage !== 'review' || !row.eval_json || !row.pack_hash || !row.approval_token_sha) {
      throw new Error('FORGE_APPROVAL_INVALID');
    }
    if (!this.adapters.verifyEval || !this.adapters.publish) throw new Error('FORGE_RELEASE_ADAPTER_UNAVAILABLE');
    const packDir = path.join(this.repoRoot, 'crews', row.pack_id);
    const prior = JSON.parse(row.eval_json) as VerifiedEval;
    if (!equalHash(await releaseContentHash(packDir), row.pack_hash)) throw new Error('FORGE_PACK_CHANGED');
    if (!this.executionCheck(await loadCrewPack(packDir)).ok) throw new Error('FORGE_RUNTIME_UNAVAILABLE');
    const fresh = await this.adapters.verifyEval(prior.reportPath);
    if (!equalHash(fresh.reportSha256, prior.reportSha256) || !equalHash(fresh.packHash, row.pack_hash)
      || fresh.evaluationScope !== evaluationScope) throw new Error('FORGE_EVAL_CHANGED');
    const reserved = this.db.raw.prepare("UPDATE crewforge_sessions SET stage='publishing',approval_token_sha=NULL,updated_at=? WHERE id=? AND stage='review' AND approval_token_sha=?")
      .run(this.now().toISOString(), row.id, row.approval_token_sha);
    if (!reserved.changes) throw new Error('FORGE_APPROVAL_REPLAYED');
    return this.finalizePublication(this.db.raw.prepare('SELECT * FROM crewforge_sessions WHERE id=?').get(row.id) as unknown as ForgeSession);
  }

  private async finalizePublication(row: ForgeSession): Promise<ForgeSession> {
    if (this.publishingInFlight.has(row.id)) throw new Error('FORGE_PUBLICATION_IN_PROGRESS');
    this.publishingInFlight.add(row.id);
    try { return await this.finalizePublicationOnce(row); }
    finally { this.publishingInFlight.delete(row.id); }
  }

  private async finalizePublicationOnce(row: ForgeSession): Promise<ForgeSession> {
    if (!this.allowedAdminUnionIds.has(row.actor_union_id)) throw new Error('FORGE_FORBIDDEN');
    if (row.stage !== 'publishing' || !row.pack_hash || !row.eval_json ||
      !this.adapters.verifyEval || !this.adapters.publish) throw new Error('FORGE_PUBLICATION_NOT_READY');
    const packDir = path.join(this.repoRoot, 'crews', row.pack_id);
    const prior = JSON.parse(row.eval_json) as VerifiedEval;
    if (!equalHash(await releaseContentHash(packDir), row.pack_hash)) throw new Error('FORGE_PACK_CHANGED');
    if (!this.executionCheck(await loadCrewPack(packDir)).ok) throw new Error('FORGE_RUNTIME_UNAVAILABLE');
    // The report was checked while fresh before the approval token was spent.
    // A later retry must still authenticate its signature and exact content,
    // but age alone must not strand an already-approved publication forever.
    const fresh = await this.adapters.verifyEval(prior.reportPath, { allowExpiredReport: true });
    if (!equalHash(fresh.reportSha256, prior.reportSha256) || !equalHash(fresh.packHash, row.pack_hash)
      || fresh.evaluationScope !== evaluationScope) throw new Error('FORGE_EVAL_CHANGED');
    const release = await this.adapters.publish(packDir, prior.reportPath, row.id,
      { allowExpiredReport: true, expectedReportSha256: prior.reportSha256 });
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

  async retryPublication(id: string, actor: ForgeActor): Promise<ForgeSession> {
    const row = this.get(id, actor);
    if (row.stage !== 'publishing') throw new Error('FORGE_STAGE_CONFLICT');
    return this.finalizePublication(row);
  }

  async recoverPublishing(): Promise<{ recovered: number; failed: number }> {
    const rows = this.db.raw.prepare("SELECT * FROM crewforge_sessions WHERE stage='publishing' ORDER BY updated_at LIMIT 100")
      .all() as unknown as ForgeSession[];
    let recovered = 0;
    let failed = 0;
    for (const row of rows) {
      if (this.publishingInFlight.has(row.id)) continue;
      try { await this.finalizePublication(row); recovered++; }
      catch { failed++; }
    }
    return { recovered, failed };
  }
}
