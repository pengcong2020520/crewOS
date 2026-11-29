import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Client } from '@larksuiteoapi/node-sdk';
import type { CrewPack } from '../../../../packages/protocol/src/crew.js';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import type { CrewDb } from '../store/db.js';
import type { RoleVisual } from './feishu-gate-cards.js';

export class FeishuRoleImages {
  private readonly inFlight = new Map<string, Promise<string | undefined>>();
  constructor(private readonly db: CrewDb, private readonly appId: string, private readonly domain: 'feishu' | 'lark',
    private readonly client: Pick<Client, 'im'>) {}

  async forRole(pack: CrewPack, visual: RoleVisual): Promise<string | undefined> {
    if (!visual.avatar || !/^[a-z0-9-]+\/[a-z0-9-]+\.png$/.test(visual.avatar)) return undefined;
    const roleDir = path.join(pack.dir, 'roles', visual.roleId);
    let bytes: Buffer;
    try { bytes = await readFile(await assertSafePath(roleDir, visual.avatar)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    const digest = createHash('sha256').update(bytes).digest('hex');
    const key = `${this.appId}:${this.domain}:${digest}`;
    const cached = this.db.raw.prepare('SELECT image_key FROM feishu_role_images WHERE app_id=? AND feishu_domain=? AND asset_sha256=?')
      .get(this.appId, this.domain, digest) as { image_key: string } | undefined;
    if (cached) return cached.image_key;
    let pending = this.inFlight.get(key);
    if (!pending) {
      pending = (async () => {
        const response = await this.client.im.image.create({ data: { image_type: 'message', image: bytes } });
        if (!response?.image_key) throw new Error('FEISHU_ROLE_IMAGE_UPLOAD_FAILED');
        this.db.raw.prepare(`INSERT OR IGNORE INTO feishu_role_images(app_id,feishu_domain,asset_sha256,image_key,created_at)
          VALUES(?,?,?,?,?)`).run(this.appId, this.domain, digest, response.image_key, new Date().toISOString());
        return response.image_key;
      })().finally(() => { this.inFlight.delete(key); });
      this.inFlight.set(key, pending);
    }
    return pending;
  }
}
