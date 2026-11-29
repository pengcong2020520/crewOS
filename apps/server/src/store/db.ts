import { readFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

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

export class CrewDb {
  readonly raw: DatabaseSync;
  private transactionDepth = 0;
  private readonly eventListeners = new Set<() => void>();
  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.raw = new DatabaseSync(file);
    this.raw.exec('PRAGMA busy_timeout = 5000');
    const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
    this.raw.exec(schema);
    const columns = this.raw.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === 'active_card_token')) {
      this.raw.exec('ALTER TABLE projects ADD COLUMN active_card_token TEXT');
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
    this.raw.exec(`INSERT INTO project_refs(project_id)
      SELECT p.id FROM projects p
      WHERE NOT EXISTS (SELECT 1 FROM project_refs r WHERE r.project_id=p.id)
      ORDER BY p.created_at,p.id`);
  }
  close(): void { this.raw.close(); }
  subscribeEvents(listener: () => void): () => void {
    this.eventListeners.add(listener);
    return () => { this.eventListeners.delete(listener); };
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
  selectedRole(id: string, fallback: string): string {
    const row = this.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='role_selected' ORDER BY seq DESC LIMIT 1")
      .get(id) as { payload_json: string } | undefined;
    return row ? (JSON.parse(row.payload_json) as { roleId: string }).roleId : fallback;
  }
  modelUsage(id: string): { inputTokens: number; outputTokens: number; replies: number } {
    const rows = this.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind IN ('agent_reply','agent_execution','agent_execution_failed','agent_execution_budget_paused','agent_execution_cancelled','role_chat_usage')").all(id) as Array<{ payload_json: string }>;
    return rows.reduce((usage, row) => {
      const payload = JSON.parse(row.payload_json) as { inputTokens?: number; outputTokens?: number };
      usage.inputTokens += payload.inputTokens ?? 0;
      usage.outputTokens += payload.outputTokens ?? 0;
      usage.replies++;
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
    if (result.changes > 0) queueMicrotask(() => {
      for (const listener of this.eventListeners) {
        try { listener(); } catch (error) { console.error('CrewOS event listener failed:', error); }
      }
    });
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
}
