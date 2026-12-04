import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { unzipSync } from 'fflate';
import type { CrewDb, ProjectRow } from '../store/db.js';
import { loadCrewPack, type CrewPack } from '../../../../packages/protocol/src/crew.js';
import { hashPack } from '../../../../packages/protocol/src/hash.js';
import { doctorArchiveBytes } from '../../../../packages/cli/src/archive-doctor.js';
import { doctorCheckExecution, validatePackAssets, type HostEnvironment } from '../../../../packages/cli/src/doctor.js';
import { evaluationScope, type EvalReport } from '../../../../packages/cli/src/eval.js';
import { collectPackFiles, packContentHash, sha256 } from '../../../../packages/cli/src/pack.js';
import { installCrewPackBytes } from '../../../../packages/cli/src/release.js';
import { serviceRuntimeCapabilities } from '../agents/runtime-admission.js';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import { sharePreviewSnapshot } from './share-preview-snapshot.js';

export interface ChannelSettings {
  chat_id: string;
  feishu_domain: 'feishu' | 'lark';
  name: string;
  default_pack_id: string;
  default_budget_usd: number;
  step_budget_usd: number;
  channel_context: string;
}
export interface PackRuntime<T> { pack: CrewPack; packHash: string; runner: T }
export interface ChannelRuntime<T> extends PackRuntime<T> { channel: ChannelSettings }

const packIdPattern = /^[a-z][a-z0-9-]*$/;
const hashPattern = /^[a-f0-9]{64}$/;
const sessionIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
interface ForgePublication {
  id: string; stage: string; pack_hash: string | null; eval_json: string | null; release_json: string | null;
}
interface ReleaseRecord { archivePath: string; archiveSha256: string; evalPassed: boolean; evaluationScope: string }
interface TrialRecord { source: string; packHash: string; reportSha256: string; evaluationScope: string; providerId: string;
  total: number; passed: number; failures: number; errors: number; modelRequests?: { dispatched: number; limit: number } }

// The canonical crews/ directory may change after a release. Active projects
// always resolve their pinned pack from a checked local snapshot instead.
export class PackRuntimeRegistry<T> {
  private readonly runners = new Map<string, PackRuntime<T>>();
  constructor(readonly db: CrewDb, readonly repoRoot: string, readonly createRunner: (pack: CrewPack) => T,
    readonly host?: HostEnvironment, readonly availableRuntimes?: ReadonlySet<string>) {}

  // New channels need the same approved manifest that their first project will
  // run; reading a mutable Forge draft for its budget would break this rule.
  async forPackId(packId: string): Promise<PackRuntime<T>> { return this.installCanonical(packId); }

  seedChannel(chatId: string, domain: 'feishu' | 'lark', name: string, defaultPackId: string,
    projectBudgetUsd: number, stepBudgetUsd: number): void {
    if (!chatId || !packIdPattern.test(defaultPackId) || !Number.isFinite(projectBudgetUsd) || projectBudgetUsd <= 0
      || !Number.isFinite(stepBudgetUsd) || stepBudgetUsd <= 0) throw new Error('CHANNEL_CONFIG_INVALID');
    this.db.raw.prepare(`INSERT INTO channels
      (chat_id,feishu_domain,name,default_pack_id,default_budget_usd,step_budget_usd,created_at)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(chat_id) DO NOTHING`)
      .run(chatId, domain, name, defaultPackId, projectBudgetUsd, stepBudgetUsd, new Date().toISOString());
  }

  getChannel(chatId: string): ChannelSettings {
    const row = this.db.raw.prepare('SELECT * FROM channels WHERE chat_id=?').get(chatId) as unknown as ChannelSettings | undefined;
    if (!row) throw new Error(`CHANNEL_NOT_CONFIGURED: ${chatId}`);
    if (!packIdPattern.test(row.default_pack_id) || !Number.isFinite(row.default_budget_usd) || row.default_budget_usd <= 0
      || !Number.isFinite(row.step_budget_usd) || row.step_budget_usd <= 0) throw new Error(`CHANNEL_CONFIG_INVALID: ${chatId}`);
    return row;
  }

  async forChat(chatId: string): Promise<ChannelRuntime<T>> {
    const channel = this.getChannel(chatId);
    return { channel, ...await this.installCanonical(channel.default_pack_id) };
  }

  async forProject(projectId: string): Promise<PackRuntime<T>> {
    const project = this.db.getProject(projectId);
    if (!project) throw new Error('PROJECT_NOT_FOUND');
    const key = this.key(project.pack_id, project.pack_version, project.pack_hash);
    const cached = this.runners.get(key);
    if (cached) {
      await this.verifyPinned(cached.pack, project);
      return cached;
    }
    let registered = this.db.raw.prepare(`SELECT storage_dir FROM crew_packs
      WHERE pack_id=? AND version=? AND pack_hash=?`)
      .get(project.pack_id, project.pack_version, project.pack_hash) as { storage_dir: string } | undefined;
    // Projects created before the registry existed have no snapshot yet. They
    // may migrate only if the current canonical directory still matches exactly.
    if (!registered) {
      const current = await this.installCanonical(project.pack_id);
      if (current.pack.manifest.version !== project.pack_version || current.packHash !== project.pack_hash) throw new Error('PACK_PIN_UNAVAILABLE');
      registered = this.db.raw.prepare(`SELECT storage_dir FROM crew_packs WHERE pack_id=? AND version=? AND pack_hash=?`)
        .get(project.pack_id, project.pack_version, project.pack_hash) as { storage_dir: string } | undefined;
    }
    if (!registered) throw new Error('PACK_PIN_UNAVAILABLE');
    const snapshotRoot = path.resolve(this.repoRoot, 'data', 'pack-snapshots');
    const storageDir = path.resolve(registered.storage_dir);
    if (!storageDir.startsWith(`${snapshotRoot}${path.sep}`)) throw new Error('PACK_STORAGE_PATH_INVALID');
    await assertSafePath(this.repoRoot, path.relative(this.repoRoot, storageDir));
    const pack = await loadCrewPack(storageDir).catch(() => { throw new Error('PACK_SNAPSHOT_MISSING'); });
    await this.verifyPinned(pack, project);
    await this.requireAssets(pack);
    return this.runtime(pack, project.pack_hash);
  }

  private async verifyPinned(pack: CrewPack, project: ProjectRow): Promise<void> {
    await assertSafePath(this.repoRoot, path.relative(this.repoRoot, pack.dir));
    if (pack.manifest.id !== project.pack_id || pack.manifest.version !== project.pack_version
      || await hashPack(pack.dir) !== project.pack_hash) throw new Error('PACK_PIN_MISMATCH');
    this.requireRunnable(pack);
  }

  private key(id: string, version: string, hash: string): string { return `${id}@${version}#${hash}`; }

  private runtime(pack: CrewPack, packHash: string): PackRuntime<T> {
    const key = this.key(pack.manifest.id, pack.manifest.version, packHash);
    let resolved = this.runners.get(key);
    if (!resolved) {
      resolved = { pack, packHash, runner: this.createRunner(pack) };
      this.runners.set(key, resolved);
    }
    return resolved;
  }

  private requireRunnable(pack: CrewPack): void {
    const execution = doctorCheckExecution(pack, serviceRuntimeCapabilities(this.host, this.availableRuntimes));
    if (!execution.ok) throw new Error(`PACK_NOT_EXECUTABLE: ${execution.issues.join('; ')}`);
  }

  private async requireAssets(pack: CrewPack): Promise<void> {
    const assets = await validatePackAssets(pack);
    if (!assets.ok) throw new Error(`PACK_ASSETS_INVALID: ${assets.issues.join('; ')}`);
  }

  private async installCanonical(packId: string): Promise<PackRuntime<T>> {
    if (!packIdPattern.test(packId)) throw new Error('PACK_ID_INVALID');
    const sessions = this.db.raw.prepare(`SELECT id,stage,pack_hash,eval_json,release_json FROM crewforge_sessions WHERE pack_id=?`)
      .all(packId) as unknown as ForgePublication[];
    if (sessions.length > 1) throw new Error('PACK_FORGE_SESSION_CONFLICT');
    if (sessions[0]) return this.installPublished(packId, sessions[0]);
    const sourceDir = await assertSafePath(this.repoRoot, path.join('crews', packId));
    if ((await lstat(sourceDir)).isSymbolicLink()) throw new Error('PACK_SYMLINK_FORBIDDEN');
    const source = await loadCrewPack(sourceDir);
    if (source.manifest.id !== packId) throw new Error('PACK_ID_MISMATCH');
    this.requireRunnable(source);
    await this.requireAssets(source);
    const packHash = await hashPack(sourceDir);
    if (!hashPattern.test(packHash)) throw new Error('PACK_HASH_INVALID');
    const base = path.resolve(this.repoRoot, 'data', 'pack-snapshots', packId);
    const snapshotDir = path.join(base, packHash);
    await mkdir(base, { recursive: true, mode: 0o700 });
    let existing = false;
    try {
      const stat = await lstat(snapshotDir);
      if (stat.isSymbolicLink()) throw new Error('PACK_SYMLINK_FORBIDDEN');
      existing = stat.isDirectory();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (!existing) {
      const temp = await mkdtemp(path.join(base, '.staging-'));
      try {
        await rm(temp, { recursive: true });
        await cp(sourceDir, temp, { recursive: true, errorOnExist: true, force: false });
        if (await hashPack(temp) !== packHash) throw new Error('PACK_CHANGED_DURING_SNAPSHOT');
        try { await rename(temp, snapshotDir); }
        catch (error) {
          if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        }
      } finally { await rm(temp, { recursive: true, force: true }); }
    }
    const pack = await loadCrewPack(snapshotDir);
    if (pack.manifest.id !== source.manifest.id || pack.manifest.version !== source.manifest.version
      || await hashPack(snapshotDir) !== packHash) throw new Error('PACK_SNAPSHOT_MISMATCH');
    this.requireRunnable(pack);
    await this.requireAssets(pack);
    await sharePreviewSnapshot(this.repoRoot, snapshotDir);
    this.db.raw.prepare(`INSERT OR IGNORE INTO crew_packs
      (pack_id,version,pack_hash,storage_dir,manifest_json,env_contract_json,anti_hollow_passed,eval_passed,status)
      VALUES (?,?,?,?,?,?,1,0,'canary')`).run(
        pack.manifest.id, pack.manifest.version, packHash, snapshotDir,
        JSON.stringify(pack.manifest), JSON.stringify(pack.manifest.environmentContract),
      );
    return this.runtime(pack, packHash);
  }

  private async installPublished(packId: string, session: ForgePublication): Promise<PackRuntime<T>> {
    if (session.stage !== 'published') throw new Error('PACK_FORGE_DRAFT_UNRELEASED');
    if (!sessionIdPattern.test(session.id) || !session.pack_hash || !hashPattern.test(session.pack_hash) ||
      !session.eval_json || !session.release_json)
      throw new Error('PACK_RELEASE_RECORD_INVALID');
    if (!this.host) throw new Error('PACK_HOST_ENVIRONMENT_REQUIRED');
    let release: ReleaseRecord;
    let trial: TrialRecord;
    try {
      release = JSON.parse(session.release_json) as ReleaseRecord;
      trial = JSON.parse(session.eval_json) as TrialRecord;
    } catch { throw new Error('PACK_RELEASE_RECORD_INVALID'); }
    const archivePath = path.resolve(this.repoRoot, 'data', 'forge-releases', `${session.id}.crew.zip`);
    if (!release || !trial || release.archivePath !== archivePath || !hashPattern.test(release.archiveSha256) ||
      release.evalPassed !== true || release.evaluationScope !== evaluationScope ||
      trial.source !== 'crewpack-eval' || trial.evaluationScope !== evaluationScope ||
      trial.packHash !== session.pack_hash || !hashPattern.test(trial.reportSha256) ||
      trial.total < 5 || trial.passed !== trial.total ||
      trial.failures !== 0 || trial.errors !== 0 || !trial.modelRequests ||
      trial.modelRequests.dispatched !== trial.total || trial.modelRequests.limit !== trial.total)
      throw new Error('PACK_RELEASE_RECORD_INVALID');
    await assertSafePath(this.repoRoot, path.relative(this.repoRoot, archivePath));
    let archive: Buffer;
    try {
      const info = await lstat(archivePath);
      if (!info.isFile() || info.size > 10_000_000) throw new Error('PACK_RELEASE_ARCHIVE_INVALID');
      archive = await readFile(archivePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('PACK_RELEASE_ARCHIVE_MISSING');
      throw error;
    }
    if (sha256(archive) !== release.archiveSha256) throw new Error('PACK_RELEASE_ARCHIVE_HASH_MISMATCH');
    const diagnosis = await doctorArchiveBytes(archive, this.host,
      serviceRuntimeCapabilities(this.host, this.availableRuntimes));
    if (!diagnosis.ok || !diagnosis.evalPassed || diagnosis.packId !== packId || !diagnosis.version)
      throw new Error(`PACK_RELEASE_ARCHIVE_INVALID: ${diagnosis.issues.join('; ')}`);
    const entries = unzipSync(archive);
    const lock = JSON.parse(Buffer.from(entries['crewpack.lock.json']!).toString('utf8')) as { packContentHash: string };
    const report = JSON.parse(Buffer.from(entries['crewpack.eval.json']!).toString('utf8')) as EvalReport;
    if (lock.packContentHash !== session.pack_hash || report.packHash !== session.pack_hash ||
      sha256(entries['crewpack.eval.json']!) !== trial.reportSha256 ||
      report.providerId !== trial.providerId || report.total !== trial.total || report.passed !== trial.passed ||
      report.failures !== trial.failures || report.errors !== trial.errors ||
      report.modelRequests.dispatched !== trial.modelRequests.dispatched ||
      report.modelRequests.limit !== trial.modelRequests.limit) throw new Error('PACK_RELEASE_EVAL_MISMATCH');

    const snapshotDir = path.resolve(this.repoRoot, 'data', 'pack-snapshots', 'formal', session.id, 'crews', packId);
    const crewsRoot = path.dirname(snapshotDir);
    await assertSafePath(this.repoRoot, path.relative(this.repoRoot, snapshotDir));
    await mkdir(path.dirname(crewsRoot), { recursive: true, mode: 0o700 });
    await assertSafePath(this.repoRoot, path.relative(this.repoRoot, crewsRoot));
    try { await installCrewPackBytes(archive, this.host, crewsRoot,
      serviceRuntimeCapabilities(this.host, this.availableRuntimes)); }
    catch (error) { if (!(error instanceof Error) || error.message !== 'CREWPACK_ALREADY_EXISTS') throw error; }
    await assertSafePath(this.repoRoot, path.relative(this.repoRoot, snapshotDir));
    await this.verifyArchiveSnapshot(snapshotDir, entries);
    const pack = await loadCrewPack(snapshotDir);
    if (pack.manifest.id !== packId || pack.manifest.version !== diagnosis.version ||
      packContentHash(await collectPackFiles(snapshotDir)) !== session.pack_hash) throw new Error('PACK_RELEASE_SNAPSHOT_MISMATCH');
    this.requireRunnable(pack);
    await this.requireAssets(pack);
    const runtimeHash = await hashPack(snapshotDir);
    if (!hashPattern.test(runtimeHash)) throw new Error('PACK_HASH_INVALID');
    await sharePreviewSnapshot(this.repoRoot, snapshotDir);
    this.db.raw.prepare(`INSERT OR IGNORE INTO crew_packs
      (pack_id,version,pack_hash,storage_dir,manifest_json,env_contract_json,anti_hollow_passed,eval_passed,eval_report_json,status,published_at)
      VALUES (?,?,?,?,?,?,1,1,?,'active',?)`).run(packId, pack.manifest.version, runtimeHash, snapshotDir,
        JSON.stringify(pack.manifest), JSON.stringify(pack.manifest.environmentContract),
        JSON.stringify({ sessionId: session.id, archiveSha256: release.archiveSha256,
          providerId: report.providerId, modelRequests: report.modelRequests }), new Date().toISOString());
    const registered = this.db.raw.prepare(`SELECT storage_dir,eval_passed,status FROM crew_packs
      WHERE pack_id=? AND version=? AND pack_hash=?`).get(packId, pack.manifest.version, runtimeHash) as
      { storage_dir: string; eval_passed: number; status: string } | undefined;
    if (registered?.storage_dir !== snapshotDir || registered.eval_passed !== 1 || registered.status !== 'active')
      throw new Error('PACK_RELEASE_REGISTRY_CONFLICT');
    return this.runtime(pack, runtimeHash);
  }

  private async verifyArchiveSnapshot(snapshotDir: string, entries: Record<string, Uint8Array>): Promise<void> {
    const expected = new Map(Object.entries(entries));
    const expectedDirectories = new Set<string>();
    for (const name of expected.keys()) {
      const parts = name.split('/');
      for (let index = 1; index < parts.length; index++) expectedDirectories.add(parts.slice(0, index).join('/'));
    }
    const actual = new Map<string, Buffer>();
    const visit = async (directory: string): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isSymbolicLink()) throw new Error('PACK_RELEASE_SNAPSHOT_MISMATCH');
        if (entry.isDirectory()) {
          if (!expectedDirectories.has(path.relative(snapshotDir, full).split(path.sep).join('/')))
            throw new Error('PACK_RELEASE_SNAPSHOT_MISMATCH');
          await visit(full);
        }
        else if (entry.isFile()) actual.set(path.relative(snapshotDir, full).split(path.sep).join('/'), await readFile(full));
        else throw new Error('PACK_RELEASE_SNAPSHOT_MISMATCH');
      }
    };
    try { await visit(snapshotDir); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('PACK_RELEASE_SNAPSHOT_MISSING'); throw error; }
    if (actual.size !== expected.size || [...expected].some(([name, bytes]) =>
      !actual.has(name) || sha256(actual.get(name)!) !== sha256(bytes))) throw new Error('PACK_RELEASE_SNAPSHOT_MISMATCH');
  }
}
