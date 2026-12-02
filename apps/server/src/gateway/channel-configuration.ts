import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import type { CrewDb } from '../store/db.js';
import type { PackRuntimeRegistry } from '../engine/pack-runtime-registry.js';

export interface ChannelConfigSnapshot {
  chatId: string; domain: 'feishu' | 'lark'; name: string; defaultPackId: string;
  projectBudgetUsd: number; stepBudgetUsd: number; context: string; version: number; configHash: string;
}
export function channelConfigHash(value: Omit<ChannelConfigSnapshot, 'configHash'>): string {
  return createHash('sha256').update(JSON.stringify([value.chatId, value.domain, value.name, value.defaultPackId,
    value.projectBudgetUsd, value.stepBudgetUsd, value.context, value.version])).digest('hex');
}
export function channelConfigSnapshot(db: CrewDb, chatId: string): ChannelConfigSnapshot {
  const row = db.raw.prepare('SELECT * FROM channels WHERE chat_id=?').get(chatId) as {
    chat_id: string; feishu_domain: 'feishu' | 'lark'; name: string; default_pack_id: string;
    default_budget_usd: number; step_budget_usd: number; channel_context: string;
  } | undefined;
  if (!row) throw new Error('CHANNEL_NOT_CONFIGURED');
  const hasVersions = db.raw.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='channel_config_versions'").get();
  const version = hasVersions ? Number((db.raw.prepare('SELECT version FROM channel_config_versions WHERE chat_id=?')
    .get(chatId) as { version: number } | undefined)?.version ?? 0) : 0;
  const value = { chatId, domain: row.feishu_domain, name: row.name, defaultPackId: row.default_pack_id,
    projectBudgetUsd: row.default_budget_usd, stepBudgetUsd: row.step_budget_usd,
    context: row.channel_context ?? '', version };
  return { ...value, configHash: channelConfigHash(value) };
}

export interface UpdateChannelConfig {
  chatId: string; actorUnionId: string; requestId: string; expectedConfigHash: string;
  defaultPackId: string; defaultBudgetCents: number; stepBudgetCents: number; context?: string;
}

export class ChannelConfiguration<T> {
  constructor(private readonly db: CrewDb, private readonly runtimes: PackRuntimeRegistry<T>,
    private readonly policy: { allowedChatIds: ReadonlySet<string>; adminUnionIds: ReadonlySet<string> }) {
    db.raw.exec(`CREATE TABLE IF NOT EXISTS channel_config_versions (
      chat_id TEXT PRIMARY KEY REFERENCES channels(chat_id), version INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS channel_config_changes (
      request_id TEXT PRIMARY KEY,chat_id TEXT NOT NULL REFERENCES channels(chat_id),actor_union_id TEXT NOT NULL,
      payload_sha256 TEXT NOT NULL,previous_json TEXT NOT NULL,result_json TEXT NOT NULL,created_at TEXT NOT NULL);`);
  }
  canConfigure(chatId: string, actorUnionId: string): boolean {
    return this.policy.allowedChatIds.has(chatId) && this.policy.adminUnionIds.has(actorUnionId);
  }
  snapshot(chatId: string): ChannelConfigSnapshot {
    if (!this.policy.allowedChatIds.has(chatId)) throw new Error('CHANNEL_NOT_ALLOWED');
    return channelConfigSnapshot(this.db, chatId);
  }
  async packs(): Promise<Array<{ id: string; name: string }>> {
    const entries = await readdir(path.join(this.runtimes.repoRoot, 'crews'), { withFileTypes: true });
    const packs: Array<{ id: string; name: string }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-z][a-z0-9-]*$/.test(entry.name)) continue;
      try {
        const { pack } = await this.runtimes.forPackId(entry.name);
        if (pack.manifest.roles.some((role) => String(role.runtime).includes('harness'))) continue;
        packs.push({ id: pack.manifest.id, name: pack.manifest.name });
      } catch { /* Reference assets and unpublished drafts are not executable teams. */ }
    }
    return packs.sort((a, b) => a.name.localeCompare(b.name)).slice(0, 100);
  }
  async update(input: UpdateChannelConfig): Promise<{ snapshot: ChannelConfigSnapshot; duplicate: boolean }> {
    if (!this.canConfigure(input.chatId, input.actorUnionId)) throw new Error('CHANNEL_CONFIG_FORBIDDEN');
    if (!/^[a-z][a-z0-9-]*$/.test(input.defaultPackId) || !/^[a-f0-9]{64}$/.test(input.expectedConfigHash)
      || !/^[A-Za-z0-9:_-]{1,160}$/.test(input.requestId)
      || !Number.isSafeInteger(input.defaultBudgetCents) || input.defaultBudgetCents < 1 || input.defaultBudgetCents > 1000
      || !Number.isSafeInteger(input.stepBudgetCents) || input.stepBudgetCents < 1 || input.stepBudgetCents > 200
      || input.stepBudgetCents > input.defaultBudgetCents || (input.context !== undefined
        && (typeof input.context !== 'string' || input.context.length > 1000 || input.context.includes('\0')))) {
      throw new Error('CHANNEL_CONFIG_INVALID');
    }
    const payloadHash = createHash('sha256').update(JSON.stringify([input.chatId, input.actorUnionId,
      input.expectedConfigHash, input.defaultPackId, input.defaultBudgetCents, input.stepBudgetCents, input.context ?? null])).digest('hex');
    const duplicate = () => {
      const receipt = this.db.raw.prepare('SELECT payload_sha256 FROM channel_config_changes WHERE request_id=?')
        .get(input.requestId) as { payload_sha256: string } | undefined;
      if (receipt && receipt.payload_sha256 !== payloadHash) throw new Error('CHANNEL_CONFIG_REPLAY_CONFLICT');
      return Boolean(receipt);
    };
    if (duplicate()) return { snapshot: this.snapshot(input.chatId), duplicate: true };
    const runtime = await this.runtimes.forPackId(input.defaultPackId);
    if (runtime.pack.manifest.roles.some((role) => String(role.runtime).includes('harness'))) {
      throw new Error('CHANNEL_CONFIG_PACK_UNAVAILABLE');
    }
    return this.db.transaction(() => {
      if (!this.canConfigure(input.chatId, input.actorUnionId)) throw new Error('CHANNEL_CONFIG_FORBIDDEN');
      if (duplicate()) return { snapshot: this.snapshot(input.chatId), duplicate: true };
      const previous = this.snapshot(input.chatId);
      if (previous.configHash !== input.expectedConfigHash) throw new Error('CHANNEL_CONFIG_CHANGED');
      this.db.raw.prepare(`UPDATE channels SET default_pack_id=?,default_budget_usd=?,step_budget_usd=?,channel_context=?
        WHERE chat_id=?`).run(input.defaultPackId, input.defaultBudgetCents / 100, input.stepBudgetCents / 100,
        input.context ?? previous.context, input.chatId);
      this.db.raw.prepare(`INSERT INTO channel_config_versions(chat_id,version) VALUES(?,?)
        ON CONFLICT(chat_id) DO UPDATE SET version=excluded.version`).run(input.chatId, previous.version + 1);
      const snapshot = this.snapshot(input.chatId);
      this.db.raw.prepare(`INSERT INTO channel_config_changes
        (request_id,chat_id,actor_union_id,payload_sha256,previous_json,result_json,created_at) VALUES(?,?,?,?,?,?,?)`)
        .run(input.requestId, input.chatId, input.actorUnionId, payloadHash, JSON.stringify(previous),
          JSON.stringify(snapshot), new Date().toISOString());
      return { snapshot, duplicate: false };
    });
  }
}
