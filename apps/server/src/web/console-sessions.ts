import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export interface ConsoleActor { actorUnionId: string; chatId: string }
export type ConsoleCommand =
  | { action: 'status' | 'budget' | 'stop' | 'retry'; projectId: string; requestId: string }
  | { action: 'preview_stop'; projectId: string; leaseId: string; requestId: string }
  | { action: 'budget_raise'; projectId: string; requestId: string; stepCents: number; totalCents: number }
  | { action: 'channel_config'; requestId: string; defaultPackId: string; defaultBudgetCents: number;
    stepBudgetCents: number; expectedConfigHash: string; context?: string };
export interface ConsoleControlResult { ok: boolean; message: string; data?: unknown }
interface Pairing { pollHash: string; expiresAt: number; actor?: ConsoleActor }
interface Session { actor: ConsoleActor; csrf: string; expiresAt: number }
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const token = () => randomBytes(32).toString('base64url');

/** Memory-only: a restart revokes every browser session and pending pairing. */
export class ConsoleSessions {
  private readonly chats: ReadonlySet<string>;
  private readonly pairings = new Map<string, Pairing>();
  private readonly issued: number[] = [];
  private readonly sessions = new Map<string, Session>();
  constructor(allowedChatIds: ReadonlySet<string>, private readonly options: {
    now?: () => number; pairingTtlMs?: number; sessionTtlMs?: number; capacity?: number;
  } = {}) { this.chats = new Set(allowedChatIds); }
  private now(): number { return (this.options.now ?? Date.now)(); }
  private clean(): void {
    const now = this.now();
    for (const [key, value] of this.pairings) if (value.expiresAt <= now) this.pairings.delete(key);
    for (const [key, value] of this.sessions) if (value.expiresAt <= now) this.sessions.delete(key);
  }
  beginPairing(): { code: string; pollToken: string; expiresAt: number } {
    this.clean();
    // Loopback clients share an address. Do not let forwarded headers split the limit.
    const now = this.now();
    while (this.issued.length && this.issued[0]! <= now - 30_000) this.issued.shift();
    if (this.issued.length >= 8) throw new Error('CONSOLE_PAIRING_RATE_LIMIT');
    if (this.pairings.size >= (this.options.capacity ?? 128)) {
      // Map order is creation order. Never discard an approved code awaiting exchange.
      const pending = [...this.pairings].find(([, row]) => !row.actor);
      if (!pending) throw new Error('CONSOLE_PAIRING_LIMIT');
      this.pairings.delete(pending[0]);
    }
    let code: string;
    do { code = randomBytes(6).toString('hex').toUpperCase(); } while (this.pairings.has(code));
    const pollToken = token();
    const expiresAt = this.now() + Math.min(this.options.pairingTtlMs ?? 300_000, 300_000);
    this.issued.push(now);
    this.pairings.set(code, { pollHash: hash(pollToken), expiresAt });
    return { code, pollToken, expiresAt };
  }
  /** Call only after the Feishu transport has authenticated the real union ID. */
  authorize(code: string, actor: ConsoleActor): boolean {
    this.clean();
    const row = this.pairings.get(code.trim().toUpperCase());
    if (!row || !this.chats.has(actor.chatId) || !actor.actorUnionId || actor.actorUnionId.length > 256) return false;
    if (row.actor) return row.actor.actorUnionId === actor.actorUnionId && row.actor.chatId === actor.chatId;
    row.actor = { ...actor };
    return true;
  }
  exchange(pollToken: string): { status: 'pending' | 'invalid' } | {
    status: 'authorized'; sessionToken: string; csrf: string; expiresAt: number; actor: ConsoleActor;
  } {
    this.clean();
    if (!/^[A-Za-z0-9_-]{43}$/.test(pollToken)) return { status: 'invalid' };
    const pollHash = hash(pollToken);
    const found = [...this.pairings].find(([, row]) => row.pollHash === pollHash);
    if (!found) return { status: 'invalid' };
    const [code, row] = found;
    if (!row.actor) return { status: 'pending' };
    if (this.sessions.size >= (this.options.capacity ?? 128)) return { status: 'invalid' };
    this.pairings.delete(code);
    const sessionToken = token();
    const csrf = token();
    const expiresAt = this.now() + Math.min(this.options.sessionTtlMs ?? 1_800_000, 1_800_000);
    this.sessions.set(hash(sessionToken), { actor: { ...row.actor }, csrf, expiresAt });
    return { status: 'authorized', sessionToken, csrf, expiresAt, actor: { ...row.actor } };
  }
  resolve(sessionToken: string | undefined): (Session & ConsoleActor & { identityDigest: string }) | undefined {
    this.clean();
    if (!sessionToken || !/^[A-Za-z0-9_-]{43}$/.test(sessionToken)) return undefined;
    const row = this.sessions.get(hash(sessionToken));
    return row && this.chats.has(row.actor.chatId) ? { ...row, actor: { ...row.actor }, ...row.actor, identityDigest: hash(sessionToken) } : undefined;
  }
  verifyCsrf(sessionToken: string | undefined, csrf: string | undefined): boolean {
    const row = this.resolve(sessionToken);
    if (!row || !csrf) return false;
    const a = Buffer.from(row.csrf), b = Buffer.from(csrf);
    return a.length === b.length && timingSafeEqual(a, b);
  }
  revoke(sessionToken: string | undefined): void { if (sessionToken) this.sessions.delete(hash(sessionToken)); }
}
