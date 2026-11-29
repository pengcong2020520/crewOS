import { cp, lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type { CrewDb, ProjectRow } from '../store/db.js';
import { loadCrewPack, type CrewPack } from '../../../../packages/protocol/src/crew.js';
import { hashPack } from '../../../../packages/protocol/src/hash.js';
import { doctorCheckExecution, validatePackAssets } from '../../../../packages/cli/src/doctor.js';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import type { RuntimeTestPolicy } from '../ops/runtime-test-policy.js';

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

// The canonical crews/ directory may change after a release. Active projects
// always resolve their pinned pack from a checked local snapshot instead.
export class PackRuntimeRegistry<T> {
  private readonly runners = new Map<string, PackRuntime<T>>();
  constructor(readonly db: CrewDb, readonly repoRoot: string, readonly createRunner: (pack: CrewPack) => T,
    private readonly testPolicy?: RuntimeTestPolicy) {}

  private requireTestChat(chatId: string): void {
    if (this.testPolicy && chatId !== this.testPolicy.chatId) throw new Error('RUNTIME_TEST_CHAT_SCOPE_INVALID');
  }

  seedChannel(chatId: string, domain: 'feishu' | 'lark', name: string, defaultPackId: string,
    projectBudgetUsd: number, stepBudgetUsd: number): void {
    this.requireTestChat(chatId);
    if (!chatId || !packIdPattern.test(defaultPackId) || !Number.isFinite(projectBudgetUsd) || projectBudgetUsd <= 0
      || !Number.isFinite(stepBudgetUsd) || stepBudgetUsd <= 0) throw new Error('CHANNEL_CONFIG_INVALID');
    this.db.raw.prepare(`INSERT INTO channels
      (chat_id,feishu_domain,name,default_pack_id,default_budget_usd,step_budget_usd,created_at)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(chat_id) DO NOTHING`)
      .run(chatId, domain, name, defaultPackId, projectBudgetUsd, stepBudgetUsd, new Date().toISOString());
  }

  getChannel(chatId: string): ChannelSettings {
    this.requireTestChat(chatId);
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
    this.requireTestChat(project.feishu_chat_id);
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
    const execution = doctorCheckExecution(pack, this.testPolicy
      ? { purpose: 'runtime-test', availableRuntimes: this.testPolicy.availableRuntimes }
      : { purpose: 'publish' });
    if (!execution.ok) throw new Error(`PACK_NOT_EXECUTABLE: ${execution.issues.join('; ')}`);
  }

  private async requireAssets(pack: CrewPack): Promise<void> {
    const assets = await validatePackAssets(pack);
    if (!assets.ok) throw new Error(`PACK_ASSETS_INVALID: ${assets.issues.join('; ')}`);
  }

  private async installCanonical(packId: string): Promise<PackRuntime<T>> {
    if (!packIdPattern.test(packId)) throw new Error('PACK_ID_INVALID');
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
    this.db.raw.prepare(`INSERT OR IGNORE INTO crew_packs
      (pack_id,version,pack_hash,storage_dir,manifest_json,env_contract_json,anti_hollow_passed,eval_passed,status)
      VALUES (?,?,?,?,?,?,1,0,'canary')`).run(
        pack.manifest.id, pack.manifest.version, packHash, snapshotDir,
        JSON.stringify(pack.manifest), JSON.stringify(pack.manifest.environmentContract),
      );
    return this.runtime(pack, packHash);
  }
}
