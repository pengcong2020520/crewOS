import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { CrewDb, ProjectRow } from '../store/db.js';
import { loadCrewPack, type CrewPack } from '../../../../packages/protocol/src/crew.js';
import { hashPack } from '../../../../packages/protocol/src/hash.js';
import type { Lanes } from '../engine/lanes.js';
import { PreviewLeaseStore } from '../preview/lease-store.js';
import { readArtifactRevision } from '../engine/artifact-revisions.js';

interface ChannelView {
  chatId: string;
  name: string;
  packId: string;
  defaultBudgetUsd: number;
}

interface ProjectView {
  id: string;
  code: string;
  chatId: string;
  title: string;
  status: string;
  nodeId: string;
  packId: string;
  packVersion: string;
  spentUsd: number;
  budgetUsd: number;
  updatedAt: string;
}

// Until a real user identity is bound to requests, loopback alone is not authorization.
export function consoleEnabled(value: string | undefined): boolean { return value === '1'; }

export interface ConsoleOptions {
  db: CrewDb;
  repoRoot: string;
  allowedChatIds: ReadonlySet<string>;
  lanes?: Lanes;
  host?: '127.0.0.1';
  port?: number;
}

export interface ConsoleHandle {
  server: Server;
  address: string;
  close(): Promise<void>;
}

const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-src http://*.localhost:4871; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

function respond(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function maxSeq(db: CrewDb): number {
  return Number((db.raw.prepare('SELECT coalesce(max(seq),0) AS n FROM project_events').get() as { n: number }).n);
}

function minSeq(db: CrewDb): number {
  return Number((db.raw.prepare('SELECT coalesce(min(seq),0) AS n FROM project_events').get() as { n: number }).n);
}

function listChannels(options: ConsoleOptions): ChannelView[] {
  const rows = options.db.raw.prepare('SELECT chat_id,name,default_pack_id,default_budget_usd FROM channels ORDER BY name').all() as
    Array<{ chat_id: string; name: string; default_pack_id: string; default_budget_usd: number }>;
  return rows.filter((row) => options.allowedChatIds.has(row.chat_id)).map((row) => ({
    chatId: row.chat_id, name: row.name, packId: row.default_pack_id, defaultBudgetUsd: row.default_budget_usd,
  }));
}

function projectView(db: CrewDb, row: Record<string, unknown>): ProjectView {
  return {
    id: String(row.id), code: db.projectCode(String(row.id)), chatId: String(row.feishu_chat_id),
    title: String(row.title), status: String(row.status),
    nodeId: String(row.current_node_id), packId: String(row.pack_id), packVersion: String(row.pack_version),
    spentUsd: Number(row.spent_usd), budgetUsd: Number(row.budget_limit_usd), updatedAt: String(row.updated_at),
  };
}

function listProjects(options: ConsoleOptions): ProjectView[] {
  const chatIds = [...options.allowedChatIds];
  if (!chatIds.length) return [];
  const placeholders = chatIds.map(() => '?').join(',');
  const rows = options.db.raw.prepare(`SELECT id,title,feishu_chat_id,status,current_node_id,pack_id,pack_version,
    spent_usd,budget_limit_usd,updated_at FROM projects WHERE feishu_chat_id IN (${placeholders})
    ORDER BY updated_at DESC LIMIT 200`).all(...chatIds) as Record<string, unknown>[];
  return rows.map((row) => projectView(options.db, row));
}

async function pinnedPack(options: ConsoleOptions, project: ProjectRow): Promise<CrewPack | undefined> {
  const row = options.db.raw.prepare('SELECT storage_dir FROM crew_packs WHERE pack_id=? AND version=? AND pack_hash=?')
    .get(project.pack_id, project.pack_version, project.pack_hash) as { storage_dir: string } | undefined;
  const snapshots = path.resolve(options.repoRoot, 'data', 'pack-snapshots') + path.sep;
  const directories = [
    ...(row && path.resolve(row.storage_dir).startsWith(snapshots) ? [path.resolve(row.storage_dir)] : []),
    ...(/^[a-z][a-z0-9-]*$/.test(project.pack_id) ? [path.resolve(options.repoRoot, 'crews', project.pack_id)] : []),
  ];
  for (const dir of directories) {
    try {
      const pack = await loadCrewPack(dir);
      if (pack.manifest.id === project.pack_id && pack.manifest.version === project.pack_version
        && await hashPack(dir) === project.pack_hash) return pack;
    } catch { /* The next candidate may still match the pinned version. */ }
  }
  return undefined;
}

async function projectDetail(options: ConsoleOptions, projectId: string): Promise<unknown | undefined> {
  const project = options.db.getProject(projectId);
  if (!project || !options.allowedChatIds.has(project.feishu_chat_id)) return undefined;
  const steps = options.db.raw.prepare(`SELECT node_id,status,agent_id,runtime_kind,model_used,input_tokens,cache_read_tokens,
    output_tokens,cost_usd,duration_ms,updated_at FROM step_checkpoints WHERE project_id=? ORDER BY updated_at`)
    .all(projectId);
  const artifacts = options.db.raw.prepare(`SELECT artifact_id,version,rel_path,content_sha256,created_by_agent,trigger_reason,created_at
    FROM artifact_revisions WHERE project_id=? ORDER BY artifact_id,version DESC`).all(projectId);
  const documents = options.db.raw.prepare('SELECT artifact_id,feishu_doc_id,last_synced_ver FROM feishu_doc_bindings WHERE project_id=?')
    .all(projectId);
  let workflow: unknown = { status: 'unavailable' };
  let roles: unknown[] = [];
  const pack = await pinnedPack(options, project);
  if (pack) {
    workflow = pack.workflow;
    roles = pack.manifest.roles.map((role) => ({ id: role.id, runtime: role.runtime }));
  }
  const previewStore = new PreviewLeaseStore(options.db);
  const previewLease = previewStore.activeForProject(projectId).find((lease) =>
    previewStore.resolve(projectId, lease.lease_id));
  const preview = previewLease ? {
    url: `http://${previewLease.lease_id}.localhost:4871/`,
    expiresAt: previewLease.expires_at,
  } : null;
  return { project: projectView(options.db, project as unknown as Record<string, unknown>),
    workflow, roles, steps, artifacts, documents, preview };
}

function validOrigin(req: IncomingMessage, port: number): boolean {
  const host = req.headers.host;
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false;
  const origin = req.headers.origin;
  return !origin || origin === `http://${host}`;
}

function cursorFrom(req: IncomingMessage, url: URL): number | undefined {
  // EventSource retains the initial URL when reconnecting but updates this header.
  const raw = req.headers['last-event-id'] ?? url.searchParams.get('sinceSeq');
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== 'string' || !/^(0|[1-9]\d{0,15})$/.test(raw)) return NaN;
  return Number(raw);
}

function stream(options: ConsoleOptions, req: IncomingMessage, res: ServerResponse, url: URL): void {
  const parsed = cursorFrom(req, url);
  if (Number.isNaN(parsed)) { respond(res, 400, { error: 'INVALID_CURSOR' }); return; }
  const current = maxSeq(options.db);
  let cursor = parsed ?? current;
  res.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' });
  res.write('retry: 1500\n\n');
  const emit = (event: string, id: number, payload: unknown) => {
    res.write(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  };
  if (cursor > current || (cursor < minSeq(options.db) - 1)) {
    cursor = current;
    emit('reset', current, { reason: 'cursor_unavailable', seq: current });
  }
  let closed = false;
  let pumping = false;
  let again = false;
  const pump = () => {
    if (closed) return;
    if (pumping) { again = true; return; }
    pumping = true;
    try {
      do {
        again = false;
        let rows;
        do {
          rows = options.db.eventsAfter(cursor);
          for (const row of rows) {
            cursor = row.seq;
            const project = options.db.getProject(row.project_id);
            if (project && options.allowedChatIds.has(project.feishu_chat_id)) {
              emit('project_event', row.seq, { seq: row.seq, projectId: row.project_id, kind: row.kind });
            }
          }
        } while (rows.length === 100);
      } while (again);
    } finally { pumping = false; }
  };
  const unsubscribe = options.db.subscribeEvents(pump);
  const unsubscribeLanes = options.lanes?.subscribe(() => emit('lane_snapshot', cursor, options.lanes!.snapshot()));
  pump();
  if (options.lanes) emit('lane_snapshot', cursor, options.lanes.snapshot());
  const heartbeat = setInterval(() => { if (!closed) res.write(': heartbeat\n\n'); }, 15_000);
  heartbeat.unref();
  const cleanup = () => { if (closed) return; closed = true; unsubscribe(); unsubscribeLanes?.(); clearInterval(heartbeat); };
  res.on('close', cleanup);
}

async function route(options: ConsoleOptions, port: number, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!validOrigin(req, port)) { respond(res, 403, { error: 'LOCAL_ORIGIN_REQUIRED' }); return; }
  if (req.method !== 'GET') { respond(res, 405, { error: 'READ_ONLY' }); return; }
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
  if (url.pathname === '/api/snapshot') {
    respond(res, 200, { seq: maxSeq(options.db), channels: listChannels(options), projects: listProjects(options),
      lanes: options.lanes?.snapshot() ?? null });
    return;
  }
  if (url.pathname === '/api/stream') { stream(options, req, res, url); return; }
  const revision = /^\/api\/projects\/([a-f0-9-]{36})\/artifacts\/([a-zA-Z0-9][a-zA-Z0-9_-]*)\/revisions\/([1-9]\d{0,8})$/.exec(url.pathname);
  if (revision) {
    const project = options.db.getProject(revision[1]!);
    if (!project || !options.allowedChatIds.has(project.feishu_chat_id)) {
      respond(res, 404, { error: 'PROJECT_NOT_FOUND' }); return;
    }
    try {
      const pack = await pinnedPack(options, project);
      const declaration = pack?.manifest.artifacts.find((item) => item.id === revision[2]);
      if (!declaration) { respond(res, 404, { error: 'ARTIFACT_NOT_DECLARED' }); return; }
      const content = await readArtifactRevision(options.db, options.repoRoot, project.id, revision[2]!, Number(revision[3]));
      if (content && content.relPath !== declaration.path) { respond(res, 409, { error: 'REVISION_DECLARATION_MISMATCH' }); return; }
      respond(res, content ? 200 : 404, content ?? { error: 'REVISION_NOT_FOUND' });
    } catch { respond(res, 409, { error: 'REVISION_SNAPSHOT_INVALID' }); }
    return;
  }
  const match = /^\/api\/projects\/([a-f0-9-]{36})$/.exec(url.pathname);
  if (match) {
    const detail = await projectDetail(options, match[1]!);
    respond(res, detail ? 200 : 404, detail ?? { error: 'PROJECT_NOT_FOUND' });
    return;
  }
  const asset = url.pathname === '/' ? 'index.html' : url.pathname === '/console.css' ? 'console.css'
    : url.pathname === '/console.js' ? 'console.js' : url.pathname === '/refresh-coordinator.js' ? 'refresh-coordinator.js'
    : url.pathname === '/revision-diff.js' ? 'revision-diff.js'
      : url.pathname === '/revision-selection.js' ? 'revision-selection.js' : undefined;
  if (asset) {
    const contents = await readFile(new URL(`./public/${asset}`, import.meta.url));
    const contentType = asset.endsWith('.html') ? 'text/html' : asset.endsWith('.css') ? 'text/css' : 'text/javascript';
    res.writeHead(200, { ...headers, 'Content-Type': `${contentType}; charset=utf-8` });
    res.end(contents);
    return;
  }
  respond(res, 404, { error: 'NOT_FOUND' });
}

export async function startConsoleServer(options: ConsoleOptions): Promise<ConsoleHandle> {
  const host = options.host ?? '127.0.0.1';
  const server = createServer((req, res) => {
    void route(options, Number((server.address() as { port: number }).port), req, res)
      .catch(() => { if (!res.headersSent) respond(res, 500, { error: 'CONSOLE_INTERNAL_ERROR' }); else res.end(); });
  });
  server.listen(options.port ?? 4870, host);
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  return { server, address: `http://${host}:${port}`, close: async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  } };
}
