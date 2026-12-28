import { existsSync, readFileSync, mkdirSync, watch, type FSWatcher } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { alignSqliteWalPermissions } from './sqlite-shared-permissions.js';

export type EvalCandidateTrigger = 'human_reject' | 'audit_block' | 'node_failure';

export interface RecordEvalCandidateInput {
  projectId: string;
  nodeId: string;
  roleId: string;
  packId: string;
  packVersion: string;
  triggerKind: EvalCandidateTrigger;
  demandSnapshot: string;
  failureExcerpt: string;
  reason: string;
}

export interface EvalCandidateRow {
  id: string;
  pack_id: string;
  pack_version: string;
  project_id: string;
  failed_node_id: string;
  agent_id: string;
  trigger_kind: string;
  demand_snapshot: string;
  bad_output_excerpt: string;
  human_reject_reason: string;
  exported_to_yaml: number;
  created_at: string;
}

function redactEvalField(raw: string, maxChars: number): string {
  const safe = raw
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\bAuthorization[ \t]*:[ \t]*[^\r\n]+/gi, 'Authorization: [REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b([A-Za-z0-9_-]*(?:api[_-]?key|secret|token|password))[ \t]*([=:])[ \t]*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1$2[REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[REDACTED]@')
    .replace(/\/(?:Users|home|root)\/[^\s:'"()]+/g, '[HOST_PATH]')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
  if (!safe) return '(empty)';
  return safe.length > maxChars ? `${safe.slice(0, maxChars - 1)}…` : safe;
}

export interface ProjectRow {
  id: string;
  title: string;
  demand_raw: string;
  feishu_domain: string;
  feishu_chat_id: string;
  feishu_root_id: string;
  owner_union_id: string;
  pack_id: string;
  pack_version: string;
  pack_hash: string;
  current_node_id: string;
  status: string;
  budget_limit_usd: number;
  step_limit_usd: number;
  spent_usd: number;
  budget_warned_80: number;
  error_message: string | null;
}
export interface CreateProject {
  title: string;
  demand: string;
  domain?: 'feishu' | 'lark';
  chatId: string;
  rootId: string;
  ownerId: string;
  packId: string;
  packVersion: string;
  packHash: string;
  entryNodeId: string;
  budgetLimitUsd: number;
  stepLimitUsd: number;
}

const CORE_SCHEMA_VERSION = 1;

function readSupportedVersion(db: DatabaseSync): number {
  const version = Number(db.prepare('PRAGMA user_version').get()!.user_version);
  if (version !== 0 && version !== CORE_SCHEMA_VERSION) throw new Error('SQLITE_SCHEMA_UNSUPPORTED');
  return version;
}

// Concurrent opens can race on the WAL transition or on recovery of the WAL.
// Node exposes the extended recovery code separately from SQLITE_BUSY.
// Retry only this connection setting, never a migration or a business write.
function enableWal(db: DatabaseSync): void {
  const SQLITE_BUSY = 5;
  const SQLITE_BUSY_RECOVERY = 261;
  const deadline = performance.now() + 5_000;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  db.exec('PRAGMA busy_timeout = 0');
  try {
    for (;;) {
      try {
        db.exec('PRAGMA journal_mode = WAL');
        return;
      } catch (error) {
        const left = deadline - performance.now();
        const code = (error as { errcode?: number }).errcode;
        if (left <= 0 || (code !== SQLITE_BUSY && code !== SQLITE_BUSY_RECOVERY)) throw error;
        Atomics.wait(wait, 0, 0, Math.min(20, left));
      }
    }
  } finally {
    db.exec('PRAGMA busy_timeout = 5000');
  }
}

export class CrewDb {
  readonly raw: DatabaseSync;
  private transactionDepth = 0;
  private readonly eventListeners = new Set<() => void>();
  private externalWatchers: FSWatcher[] = [];
  constructor(private readonly file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.raw = new DatabaseSync(file);
    try {
      this.raw.exec('PRAGMA busy_timeout = 5000');
      readSupportedVersion(this.raw);
      const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
      // On a fresh file WAL can create the first database page. Set auto_vacuum first.
      // Existing databases would require a separate, offline VACUUM to change layout.
      if (this.raw.prepare('PRAGMA page_count').get()!.page_count === 0) {
        this.raw.exec('PRAGMA auto_vacuum = INCREMENTAL');
      }
      enableWal(this.raw);
      this.raw.exec('PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
      this.transaction(() => {
        const version = readSupportedVersion(this.raw);
        this.ensureBaseline(schema);
        alignSqliteWalPermissions(file);
        if (version === 0) this.raw.exec(`PRAGMA user_version = ${CORE_SCHEMA_VERSION}`);
      });
    } catch (error) {
      this.raw.close();
      throw error;
    }
  }

  // Run the idempotent checks even on v1 databases repaired or imported by older tools.
  private ensureBaseline(schema: string): void {
    // The original SHA-only cache cannot prove which parser produced a row.
    // Keep it for audit, but never reuse it as a versioned parse result.
    if (this.raw.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='media_parse_cache'").get()) {
      const columns = this.raw.prepare('PRAGMA table_info(media_parse_cache)').all() as Array<{ name: string }>;
      if (!columns.some((column) => column.name === 'cache_key')) {
        this.raw.exec('ALTER TABLE media_parse_cache RENAME TO media_parse_cache_legacy');
      }
    }
    this.raw.exec(schema);
    // Retire the former external adapter's private session table on every startup.
    this.raw.exec('DROP TABLE IF EXISTS runtime_sessions');
    // Retire the removed runtime's cost top-up records; project cost and audit history stays.
    this.raw.exec('DROP TABLE IF EXISTS runtime_attempt_reconciliations');
    const columns = this.raw.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === 'active_card_token')) {
      this.raw.exec('ALTER TABLE projects ADD COLUMN active_card_token TEXT');
    }
    if (!this.raw.prepare("SELECT 1 FROM pragma_table_info('incident_alerts') WHERE name='last_occurrence_at'").get()) {
      this.raw.exec('ALTER TABLE incident_alerts ADD COLUMN last_occurrence_at TEXT');
    }
    const cardColumns = this.raw.prepare('PRAGMA table_info(feishu_gate_cards)').all() as Array<{ name: string }>;
    if (!cardColumns.some((column) => column.name === 'close_state')) {
      this.raw.exec("ALTER TABLE feishu_gate_cards ADD COLUMN close_state TEXT NOT NULL DEFAULT 'none' CHECK(close_state IN ('none','pending','applied','failed'))");
    }
    if (!cardColumns.some((column) => column.name === 'close_decision')) {
      this.raw.exec("ALTER TABLE feishu_gate_cards ADD COLUMN close_decision TEXT CHECK(close_decision IN ('approve','reject','stop'))");
    }
    if (!cardColumns.some((column) => column.name === 'close_attempts')) {
      this.raw.exec('ALTER TABLE feishu_gate_cards ADD COLUMN close_attempts INTEGER NOT NULL DEFAULT 0');
    }
    const forgeColumns = this.raw.prepare('PRAGMA table_info(crewforge_sessions)').all() as Array<{ name: string }>;
    if (!forgeColumns.some((column) => column.name === 'origin_root_id')) {
      this.raw.exec('ALTER TABLE crewforge_sessions ADD COLUMN origin_root_id TEXT');
    }
    if (!forgeColumns.some((column) => column.name === 'approval_channel')) {
      this.raw.exec('ALTER TABLE crewforge_sessions ADD COLUMN approval_channel TEXT');
    }
    if (!forgeColumns.some((column) => column.name === 'approval_expires_at')) {
      this.raw.exec('ALTER TABLE crewforge_sessions ADD COLUMN approval_expires_at TEXT');
    }
    const evalColumns = this.raw.prepare('PRAGMA table_info(forge_eval_jobs)').all() as Array<{ name: string }>;
    if (!evalColumns.some((column) => column.name === 'pricing_base_url')) {
      this.raw.exec("ALTER TABLE forge_eval_jobs ADD COLUMN pricing_base_url TEXT NOT NULL DEFAULT ''");
    }
    if (!evalColumns.some((column) => column.name === 'max_output_tokens')) {
      this.raw.exec('ALTER TABLE forge_eval_jobs ADD COLUMN max_output_tokens INTEGER NOT NULL DEFAULT 0');
    }
    this.raw.exec(`INSERT INTO project_refs(project_id)
      SELECT p.id FROM projects p
      WHERE NOT EXISTS (SELECT 1 FROM project_refs r WHERE r.project_id=p.id)
      ORDER BY p.created_at,p.id`);
    const ledgerColumns = new Set((this.raw.prepare('PRAGMA table_info(source_ledger)').all() as Array<{ name: string }>).map((column) => column.name));
    const additions: Record<string, string> = {
      message_id: 'TEXT', resource_key: 'TEXT', resource_type: 'TEXT', resource_index: 'INTEGER',
      original_name: 'TEXT', declared_mime: 'TEXT',
      detected_mime: 'TEXT', cache_key: 'TEXT', status: "TEXT NOT NULL DEFAULT 'ready'",
      locator_json: "TEXT NOT NULL DEFAULT '[]'", error_code: 'TEXT', updated_at: 'TEXT',
    };
    for (const [name, declaration] of Object.entries(additions)) {
      if (!ledgerColumns.has(name)) this.raw.exec(`ALTER TABLE source_ledger ADD COLUMN ${name} ${declaration}`);
    }
    this.raw.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_source_ledger_message_resource
      ON source_ledger(project_id,message_id,resource_key)
      WHERE message_id IS NOT NULL AND resource_key IS NOT NULL`);
    this.raw.exec(`CREATE INDEX IF NOT EXISTS idx_source_ledger_ready_cache
      ON source_ledger(cache_key) WHERE status='ready' AND cache_key IS NOT NULL`);
    const evalCandidateColumns = new Set(
      (this.raw.prepare('PRAGMA table_info(eval_candidates)').all() as Array<{ name: string }>).map((column) => column.name),
    );
    if (!evalCandidateColumns.has('pack_version')) {
      this.raw.exec("ALTER TABLE eval_candidates ADD COLUMN pack_version TEXT NOT NULL DEFAULT ''");
    }
    if (!evalCandidateColumns.has('trigger_kind')) {
      this.raw.exec("ALTER TABLE eval_candidates ADD COLUMN trigger_kind TEXT NOT NULL DEFAULT 'human_reject'");
    }
  }
  close(): void { this.stopExternalWatch(); this.raw.close(); }
  subscribeEvents(listener: () => void): () => void {
    this.eventListeners.add(listener);
    this.watchExternalWrites();
    return () => {
      this.eventListeners.delete(listener);
      if (!this.eventListeners.size) this.stopExternalWatch();
    };
  }
  private notifyEventListeners(): void {
    for (const listener of this.eventListeners) {
      try { listener(); } catch (error) { console.error('CrewOS event listener failed:', error); }
    }
  }
  // Other processes (the preview gateway) commit to the same file; change notifications on the
  // database and its WAL wake subscribers without polling while idle. File watches are used because
  // macOS directory watches miss in-place WAL writes; the WAL persists while this connection is open.
  // Listeners re-read by seq, so duplicate or coalesced notifications are harmless.
  private watchExternalWrites(): void {
    if (this.externalWatchers.length || this.file === ':memory:') return;
    try {
      for (const target of [this.file, `${this.file}-wal`].filter((item) => existsSync(item))) {
        const watcher = watch(target, { persistent: false }, () => this.notifyEventListeners());
        watcher.on('error', () => this.stopExternalWatch());
        this.externalWatchers.push(watcher);
      }
    } catch (error) {
      this.stopExternalWatch();
      console.error('CrewOS database watch unavailable; external events arrive with the next local event:', error instanceof Error ? error.message : 'unknown');
    }
  }
  private stopExternalWatch(): void {
    for (const watcher of this.externalWatchers.splice(0)) watcher.close();
  }
  transaction<T>(fn: () => T): T {
    const nested = this.transactionDepth > 0;
    const savepoint = `crewos_nested_${this.transactionDepth}`;
    this.raw.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    this.transactionDepth++;
    try {
      const result = fn();
      this.raw.exec(nested ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT');
      return result;
    } catch (error) {
      this.raw.exec(nested ? `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}` : 'ROLLBACK');
      throw error;
    } finally { this.transactionDepth--; }
  }
  createProject(input: CreateProject): ProjectRow {
    if (!input.chatId || !input.rootId || !input.ownerId || !input.demand.trim()) throw new Error('INVALID_PROJECT_INPUT');
    const id = randomUUID();
    const now = new Date().toISOString();
    return this.transaction(() => {
      this.raw.prepare(`INSERT INTO projects (
        id,title,demand_raw,feishu_domain,feishu_chat_id,feishu_root_id,owner_union_id,
        pack_id,pack_version,pack_hash,current_node_id,status,budget_limit_usd,step_limit_usd,created_at,updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(feishu_chat_id,feishu_root_id) DO NOTHING`).run(
        id, input.title, input.demand, input.domain ?? 'feishu', input.chatId, input.rootId, input.ownerId,
        input.packId, input.packVersion, input.packHash, input.entryNodeId, 'queued', input.budgetLimitUsd, input.stepLimitUsd, now, now,
      );
      const project = this.getProjectByThread(input.chatId, input.rootId)!;
      this.raw.prepare(`INSERT INTO project_refs(project_id) SELECT ?
        WHERE NOT EXISTS (SELECT 1 FROM project_refs WHERE project_id=?)`).run(project.id, project.id);
      if (project.id === id) this.emitEvent(id, 'project_created', { title: input.title }, `project:${id}`);
      return project;
    });
  }
  getProject(id: string): ProjectRow | undefined {
    return this.raw.prepare('SELECT * FROM projects WHERE id=?').get(id) as unknown as ProjectRow | undefined;
  }
  getProjectByThread(chatId: string, rootId: string): ProjectRow | undefined {
    return this.raw.prepare('SELECT * FROM projects WHERE feishu_chat_id=? AND feishu_root_id=?').get(chatId, rootId) as unknown as ProjectRow | undefined;
  }
  projectCode(projectId: string): string {
    const row = this.raw.prepare('SELECT seq FROM project_refs WHERE project_id=?').get(projectId) as { seq: number } | undefined;
    if (!row) throw new Error('PROJECT_CODE_MISSING');
    return `P-${String(row.seq).padStart(4, '0')}`;
  }
  projectLabel(project: ProjectRow): string {
    const title = project.title.replace(/\s+/g, ' ').trim();
    return `${this.projectCode(project.id)}｜${title.length > 24 ? `${title.slice(0, 24)}…` : title}`;
  }
  resolveProjectRef(ref: string): ProjectRow | undefined {
    if (/^[a-f0-9-]{36}$/i.test(ref)) return this.getProject(ref);
    const match = ref.match(/^P-(\d{1,12})$/i);
    if (!match) return undefined;
    const row = this.raw.prepare('SELECT project_id FROM project_refs WHERE seq=?').get(Number(match[1])) as { project_id: string } | undefined;
    return row ? this.getProject(row.project_id) : undefined;
  }
  listActiveProjects(chatId: string): ProjectRow[] {
    return this.raw.prepare("SELECT * FROM projects WHERE feishu_chat_id=? AND status NOT IN ('done','stopped') ORDER BY created_at DESC").all(chatId) as unknown as ProjectRow[];
  }
  recentProjectForOwner(chatId: string, ownerId: string, withinMs: number, includeFailed = false): ProjectRow | undefined {
    const cutoff = new Date(Date.now() - withinMs).toISOString();
    return this.raw.prepare(`SELECT * FROM projects WHERE feishu_chat_id=? AND owner_union_id=?
      AND status NOT IN (${includeFailed ? "'done','stopped'" : "'done','stopped','failed'"}) AND updated_at>=? ORDER BY updated_at DESC LIMIT 1`)
      .get(chatId, ownerId, cutoff) as unknown as ProjectRow | undefined;
  }
  touchProject(id: string): void {
    this.raw.prepare('UPDATE projects SET updated_at=? WHERE id=?').run(new Date().toISOString(), id);
  }
  projectConversation(id: string): Array<{ role: 'user' | 'assistant'; content: string }> {
    const rows = this.raw.prepare(`SELECT kind,payload_json FROM project_events WHERE project_id=?
      AND kind IN ('project_message','thread_message','group_message','agent_reply') ORDER BY seq DESC LIMIT 12`).all(id) as Array<{ kind: string; payload_json: string }>;
    const turns = rows.reverse().flatMap((row) => {
      const payload = JSON.parse(row.payload_json) as { text?: string };
      return payload.text ? [{ role: row.kind === 'agent_reply' ? 'assistant' as const : 'user' as const, content: payload.text }] : [];
    });
    return turns.reduce<Array<{ role: 'user' | 'assistant'; content: string }>>((joined, turn) => {
      const prior = joined.at(-1);
      if (prior?.role === turn.role) prior.content += `\n${turn.content}`;
      else joined.push({ ...turn });
      return joined;
    }, []);
  }
  projectSourceContext(id: string, includeImages = false, maxChars = 20_000): string {
    const unavailable = this.raw.prepare(`SELECT l.source_id FROM source_ledger l
      LEFT JOIN media_parse_cache c ON c.cache_key=l.cache_key
      WHERE l.project_id=? AND l.status='ready'
        AND (?=1 OR l.detected_mime IS NULL OR l.detected_mime NOT LIKE 'image/%')
        AND c.cache_key IS NULL LIMIT 1`).get(id, includeImages ? 1 : 0) as { source_id: string } | undefined;
    if (unavailable) throw new Error(`SOURCE_PARSE_CACHE_UNAVAILABLE: ${unavailable.source_id}`);
    const rows = this.raw.prepare(`SELECT l.source_id,l.original_name,l.detected_mime,c.parsed_markdown
      FROM source_ledger l JOIN media_parse_cache c ON c.cache_key=l.cache_key
      WHERE l.project_id=? AND l.status='ready'
        AND (?=1 OR l.detected_mime IS NULL OR l.detected_mime NOT LIKE 'image/%')
      ORDER BY l.fetched_at DESC,l.rowid DESC LIMIT 8`)
      .all(id, includeImages ? 1 : 0) as Array<{ source_id: string; original_name: string | null; detected_mime: string | null; parsed_markdown: string }>;
    let remaining = maxChars;
    const parts: string[] = [];
    for (const row of rows) {
      const label = (row.original_name ?? '附件').replace(/[\r\n]/g, ' ').slice(0, 120);
      const header = `来源 [ref:${row.source_id}] · ${label}\n`;
      if (remaining <= header.length) break;
      const body = row.parsed_markdown.slice(0, Math.min(remaining - header.length, 8_000));
      parts.push(header + body + (body.length < row.parsed_markdown.length ? '\n[摘录到此；完整来源仍在账本中]' : ''));
      remaining -= header.length + body.length;
    }
    return parts.join('\n\n');
  }
  selectedRole(id: string, fallback: string): string {
    const row = this.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='role_selected' ORDER BY seq DESC LIMIT 1")
      .get(id) as { payload_json: string } | undefined;
    return row ? (JSON.parse(row.payload_json) as { roleId: string }).roleId : fallback;
  }
  modelUsage(id: string): { inputTokens: number; outputTokens: number; replies: number } {
    const rows = this.raw.prepare("SELECT kind,payload_json FROM project_events WHERE project_id=? AND kind IN ('agent_reply','agent_execution','agent_execution_failed','agent_execution_budget_paused','agent_execution_cancelled','role_chat_usage','runtime_attempt_reconciled')").all(id) as Array<{ kind: string; payload_json: string }>;
    return rows.reduce((usage, row) => {
      const payload = JSON.parse(row.payload_json) as { inputTokens?: number; outputTokens?: number };
      usage.inputTokens += payload.inputTokens ?? 0;
      usage.outputTokens += payload.outputTokens ?? 0;
      if (row.kind !== 'runtime_attempt_reconciled') usage.replies++;
      return usage;
    }, { inputTokens: 0, outputTokens: 0, replies: 0 });
  }
  setProjectState(id: string, nodeId: string, status: string, errorMessage: string | null = null): void {
    this.raw.prepare('UPDATE projects SET current_node_id=?, status=?, error_message=?, updated_at=? WHERE id=?')
      .run(nodeId, status, errorMessage, new Date().toISOString(), id);
  }
  emitEvent(projectId: string, kind: string, payload: unknown, dedupKey?: string): boolean {
    const result = this.raw.prepare(`INSERT OR IGNORE INTO project_events
      (project_id,dedup_key,kind,actor_name,payload_json,created_at) VALUES (?,?,?,?,?,?)`)
      .run(projectId, dedupKey ?? null, kind, 'crewos', JSON.stringify(payload), new Date().toISOString());
    // Event listeners query SQLite after the surrounding synchronous transaction commits.
    if (result.changes > 0) queueMicrotask(() => this.notifyEventListeners());
    return result.changes > 0;
  }
  hasCheckpoint(projectId: string, nodeId: string, lineage: string): boolean {
    return Boolean(this.raw.prepare("SELECT 1 FROM step_checkpoints WHERE project_id=? AND node_id=? AND status='done' AND input_lineage_sha=?")
      .get(projectId, nodeId, lineage));
  }
  saveCheckpoint(projectId: string, nodeId: string, lineage: string, roleId: string, runtime: string, costUsd: number, durationMs: number,
    usage: { modelUsed?: string; inputTokens?: number; cacheReadTokens?: number; outputTokens?: number } = {}): void {
    this.raw.prepare(`INSERT INTO step_checkpoints
      (project_id,node_id,status,input_lineage_sha,agent_id,runtime_kind,model_used,input_tokens,cache_read_tokens,output_tokens,cost_usd,duration_ms,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(project_id,node_id) DO UPDATE SET status=excluded.status,input_lineage_sha=excluded.input_lineage_sha,
      agent_id=excluded.agent_id,runtime_kind=excluded.runtime_kind,model_used=excluded.model_used,
      input_tokens=excluded.input_tokens,cache_read_tokens=excluded.cache_read_tokens,output_tokens=excluded.output_tokens,cost_usd=excluded.cost_usd,
      duration_ms=excluded.duration_ms,updated_at=excluded.updated_at`).run(
        projectId, nodeId, 'done', lineage, roleId, runtime, usage.modelUsed ?? null,
        usage.inputTokens ?? 0, usage.cacheReadTokens ?? 0, usage.outputTokens ?? 0, costUsd, durationMs, new Date().toISOString(),
      );
  }
  addCost(projectId: string, costUsd: number): ProjectRow {
    this.raw.prepare('UPDATE projects SET spent_usd=spent_usd+?,updated_at=? WHERE id=?').run(costUsd, new Date().toISOString(), projectId);
    const project = this.getProject(projectId);
    if (!project) throw new Error('PROJECT_NOT_FOUND');
    return project;
  }
  eventsAfter(seq: number): Array<{ seq: number; project_id: string; kind: string; payload_json: string }> {
    return this.raw.prepare('SELECT seq,project_id,kind,payload_json FROM project_events WHERE seq>? ORDER BY seq LIMIT 100').all(seq) as unknown as Array<{ seq: number; project_id: string; kind: string; payload_json: string }>;
  }
  recordEvalCandidate(input: RecordEvalCandidateInput): string {
    const id = randomUUID();
    this.raw.prepare(`INSERT INTO eval_candidates
      (id,pack_id,pack_version,project_id,failed_node_id,agent_id,trigger_kind,demand_snapshot,bad_output_excerpt,human_reject_reason,exported_to_yaml,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,0,?)`).run(
      id,
      input.packId,
      input.packVersion,
      input.projectId,
      input.nodeId,
      input.roleId,
      input.triggerKind,
      redactEvalField(input.demandSnapshot, 2000),
      redactEvalField(input.failureExcerpt, 4096),
      redactEvalField(input.reason, 1000),
      new Date().toISOString(),
    );
    return id;
  }
  listEvalCandidates(projectId?: string): EvalCandidateRow[] {
    if (projectId) {
      return this.raw.prepare('SELECT * FROM eval_candidates WHERE project_id=? ORDER BY created_at ASC, rowid ASC')
        .all(projectId) as unknown as EvalCandidateRow[];
    }
    return this.raw.prepare('SELECT * FROM eval_candidates ORDER BY created_at ASC, rowid ASC')
      .all() as unknown as EvalCandidateRow[];
  }
}
