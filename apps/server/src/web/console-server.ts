import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { CrewDb, ProjectRow } from '../store/db.js';
import { loadCrewPack, type CrewPack } from '../../../../packages/protocol/src/crew.js';
import { hashPack } from '../../../../packages/protocol/src/hash.js';
import type { Lanes } from '../engine/lanes.js';
import { budgetNotice } from '../engine/budget-state.js';
import { compareAttention, elapsedWait, projectAttention, type ProjectAttention } from '../engine/project-attention.js';
import { PreviewLeaseStore } from '../preview/lease-store.js';
import { readArtifactRevision } from '../engine/artifact-revisions.js';
import { ConsoleSessions, type ConsoleActor, type ConsoleCommand, type ConsoleControlResult } from './console-sessions.js';
import { channelConfigSnapshot } from '../gateway/channel-configuration.js';
import { studioSnapshot } from './studio-snapshot.js';
import { readProjectBillingSnapshot } from './project-billing.js';

interface ChannelView {
  chatId: string;
  name: string;
  packId: string;
  defaultBudgetUsd: number;
  stepBudgetUsd: number;
  configHash: string;
  context: string;
}

interface ProjectView extends ProjectAttention {
  id: string;
  code: string;
  chatId: string;
  title: string;
  nodeId: string;
  packId: string;
  packVersion: string;
  spentUsd: number;
  budgetUsd: number;
  waitLabel: string;
  budgetWarning: boolean;
}

// Until a real user identity is bound to requests, loopback alone is not authorization.
export function consoleEnabled(value: string | undefined): boolean { return value === '1'; }

export function resolveConsolePort(enabled: string | undefined, value: string | undefined): number | undefined {
  if (!consoleEnabled(enabled)) return undefined;
  if (value === undefined) return 4870;
  const port = Number(value);
  if (!Number.isInteger(port) || String(port) !== value || port < 1024 || port > 65535) {
    throw new Error('CREWOS_CONSOLE_PORT_INVALID');
  }
  return port;
}

export interface ConsoleOptions {
  db: CrewDb;
  repoRoot: string;
  allowedChatIds: ReadonlySet<string>;
  lanes?: Lanes;
  host?: '127.0.0.1';
  port?: number;
  sessions?: ConsoleSessions;
  executeControl?: (actor: ConsoleActor, command: ConsoleCommand) => Promise<ConsoleControlResult>;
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

function listChannels(options: ConsoleOptions, actor?: ConsoleActor): ChannelView[] {
  return options.db.transaction(() => {
    const rows = options.db.raw.prepare('SELECT chat_id FROM channels ORDER BY name').all() as Array<{ chat_id: string }>;
    return rows.filter((row) => options.allowedChatIds.has(row.chat_id)).map((row) => {
      const config = channelConfigSnapshot(options.db, row.chat_id);
      return { chatId: config.chatId, name: config.name, packId: config.defaultPackId, defaultBudgetUsd: config.projectBudgetUsd,
        stepBudgetUsd: config.stepBudgetUsd, configHash: config.configHash, context: actor?.chatId === row.chat_id ? config.context : '' };
    });
  });
}

type SummaryRow = Pick<ProjectRow, 'id' | 'title' | 'status' | 'current_node_id' | 'feishu_chat_id' | 'owner_union_id'
  | 'pack_id' | 'pack_version' | 'spent_usd' | 'budget_limit_usd' | 'budget_warned_80' | 'updated_at' | 'waiting_since'>;

function projectView(options: ConsoleOptions, row: SummaryRow, actor?: ConsoleActor): ProjectView {
  const attention = projectAttention(row, options.lanes, actor?.chatId === row.feishu_chat_id ? actor.actorUnionId : undefined);
  return {
    id: row.id, code: options.db.projectCode(row.id), chatId: row.feishu_chat_id, title: row.title,
    ...attention, waitLabel: attention.waitingSince ? elapsedWait(attention.waitingSince) : '',
    nodeId: row.current_node_id, packId: row.pack_id, packVersion: row.pack_version,
    spentUsd: row.spent_usd, budgetUsd: row.budget_limit_usd, budgetWarning: Boolean(row.budget_warned_80),
  };
}

function listProjects(options: ConsoleOptions, actor?: ConsoleActor): ProjectView[] {
  const chatIds = [...options.allowedChatIds];
  if (!chatIds.length) return [];
  const placeholders = chatIds.map(() => '?').join(',');
  // Bound history only. Even a chat with more than 200 open waits must
  // retain its oldest decisions, scoped to the authenticated pairing.
  const rows = options.db.raw.prepare(`WITH visible AS (
      SELECT id,title,feishu_chat_id,owner_union_id,status,current_node_id,pack_id,pack_version,
        spent_usd,budget_limit_usd,budget_warned_80,updated_at,waiting_since FROM projects WHERE feishu_chat_id IN (${placeholders})
    ), history AS (
      SELECT * FROM visible WHERE status IN ('done','stopped') ORDER BY updated_at DESC,id LIMIT 200
    ) SELECT * FROM visible WHERE status NOT IN ('done','stopped') UNION ALL SELECT * FROM history`)
    .all(...chatIds) as unknown as SummaryRow[];
  return rows.map(row => projectView(options, row, actor)).sort(compareAttention);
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

async function projectDetail(options: ConsoleOptions, projectId: string, actor?: ConsoleActor): Promise<unknown | undefined> {
  const snapshot = readProjectBillingSnapshot(options.db, projectId);
  if (!snapshot || !options.allowedChatIds.has(snapshot.project.feishu_chat_id)) return undefined;
  const { project, billing } = snapshot;
  const notice = budgetNotice(options.db, project, billing.unsettledRuntime.attempts > 0);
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
    leaseId: previewLease.lease_id,
    url: `http://${previewLease.lease_id}.localhost:4871/`,
    expiresAt: previewLease.expires_at,
  } : null;
  return { project: projectView(options, project, actor),
    workflow, roles, steps, artifacts, documents, preview, billing, budgetNotice: notice, stepBudgetUsd: project.step_limit_usd,
    controls: { available: Boolean(options.executeControl), owner: Boolean(actor && actor.chatId === project.feishu_chat_id
      && actor.actorUnionId === project.owner_union_id) } };
}

const cookieName = 'crewos_console_session';
function sessionToken(req: IncomingMessage): string | undefined {
  const matches = (req.headers.cookie ?? '').split(';').map((item) => item.trim())
    .filter((item) => item.startsWith(`${cookieName}=`));
  return matches.length === 1 ? matches[0]!.slice(cookieName.length + 1) : undefined;
}
async function jsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new Error('JSON_REQUIRED');
  const chunks: Buffer[] = [];
  let size = 0;
  req.setTimeout(5000, () => req.destroy());
  try {
    for await (const chunk of req) {
      const bytes = Buffer.from(chunk); size += bytes.length;
      if (size > 8192) throw new Error('BODY_TOO_LARGE');
      chunks.push(bytes);
    }
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('JSON_OBJECT_REQUIRED');
    return value as Record<string, unknown>;
  } finally { req.setTimeout(0); }
}
function commandFrom(value: Record<string, unknown>): ConsoleCommand | undefined {
  const action = value.action;
  if (typeof value.requestId !== 'string' || !/^[A-Za-z0-9:_-]{8,120}$/.test(value.requestId)) return;
  const common = ['action', 'requestId'];
  if (['status', 'budget', 'stop', 'retry', 'budget_raise', 'preview_stop'].includes(String(action))) {
    if (typeof value.projectId !== 'string' || !/^[a-f0-9-]{36}$/.test(value.projectId)) return;
    const keys = [...common, 'projectId', ...(action === 'budget_raise' ? ['stepCents', 'totalCents'] : []), ...(action === 'preview_stop' ? ['leaseId'] : [])];
    if (Object.keys(value).some((key) => !keys.includes(key))) return;
    if (action === 'preview_stop' && (typeof value.leaseId !== 'string' || !/^[a-f0-9-]{36}$/.test(value.leaseId))) return;
    if (action === 'budget_raise' && (![value.stepCents, value.totalCents].every((item) =>
      typeof item === 'number' && Number.isSafeInteger(item) && item > 0 && item <= 1000)
      || Number(value.stepCents) > 200 || Number(value.stepCents) > Number(value.totalCents))) return;
    return value as unknown as ConsoleCommand;
  }
  if (action === 'channel_config') {
    if (Object.keys(value).some((key) => ![...common, 'defaultPackId', 'defaultBudgetCents', 'stepBudgetCents', 'expectedConfigHash', 'context'].includes(key))
      || typeof value.defaultPackId !== 'string' || !/^[a-z][a-z0-9-]{0,79}$/.test(value.defaultPackId)
      || typeof value.expectedConfigHash !== 'string' || !/^[a-f0-9]{64}$/.test(value.expectedConfigHash)
      || ![value.defaultBudgetCents, value.stepBudgetCents].every((item) => typeof item === 'number'
        && Number.isSafeInteger(item) && item > 0 && item <= 1000)
      || Number(value.stepBudgetCents) > 200 || Number(value.stepBudgetCents) > Number(value.defaultBudgetCents)
      || (value.context !== undefined && (typeof value.context !== 'string' || value.context.length > 1000 || value.context.includes('\0')))) return;
    return value as unknown as ConsoleCommand;
  }
  return;
}

async function post(options: ConsoleOptions, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  if (!options.sessions) { respond(res, 405, { error: 'READ_ONLY' }); return; }
  if (req.headers.origin !== `http://${req.headers.host}`) { respond(res, 403, { error: 'SAME_ORIGIN_REQUIRED' }); return; }
  let body: Record<string, unknown>;
  try { body = await jsonBody(req); } catch { respond(res, 400, { error: 'INVALID_REQUEST' }); return; }
  if (url.pathname === '/api/pairing') {
    if (Object.keys(body).length) { respond(res, 400, { error: 'INVALID_REQUEST' }); return; }
    try { respond(res, 201, options.sessions.beginPairing()); }
    catch (error) {
      if (error instanceof Error && error.message === 'CONSOLE_PAIRING_RATE_LIMIT') res.setHeader('Retry-After', '30');
      respond(res, 429, { error: 'PAIRING_LIMIT' });
    }
    return;
  }
  if (url.pathname === '/api/pairing/exchange') {
    if (Object.keys(body).some((key) => key !== 'pollToken') || typeof body.pollToken !== 'string') {
      respond(res, 400, { error: 'INVALID_REQUEST' }); return;
    }
    const result = options.sessions.exchange(body.pollToken);
    if (result.status !== 'authorized') { respond(res, result.status === 'pending' ? 202 : 400, { status: result.status }); return; }
    res.setHeader('Set-Cookie', `${cookieName}=${result.sessionToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.max(0, Math.floor((result.expiresAt - Date.now()) / 1000))}`);
    respond(res, 200, { paired: true, csrf: result.csrf, chatId: result.actor.chatId, expiresAt: result.expiresAt });
    return;
  }
  const token = sessionToken(req);
  const session = options.sessions.resolve(token);
  if (!session || !options.allowedChatIds.has(session.chatId)) { respond(res, 401, { error: 'PAIRING_REQUIRED' }); return; }
  const csrf = req.headers['x-csrf-token'];
  if (typeof csrf !== 'string' || !options.sessions.verifyCsrf(token, csrf)) { respond(res, 403, { error: 'CSRF_REQUIRED' }); return; }
  if (url.pathname === '/api/logout') {
    if (Object.keys(body).length) { respond(res, 400, { error: 'INVALID_REQUEST' }); return; }
    options.sessions.revoke(token);
    res.setHeader('Set-Cookie', `${cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
    respond(res, 200, { paired: false }); return;
  }
  if (url.pathname !== '/api/control') { respond(res, 404, { error: 'NOT_FOUND' }); return; }
  if (!options.executeControl) { respond(res, 503, { error: 'CONTROLS_UNAVAILABLE' }); return; }
  const command = commandFrom(body);
  if (!command) { respond(res, 400, { error: 'INVALID_COMMAND' }); return; }
  if ('projectId' in command) {
    const project = options.db.getProject(command.projectId);
    if (!project || project.feishu_chat_id !== session.chatId) { respond(res, 404, { error: 'PROJECT_NOT_FOUND' }); return; }
    if (!['status', 'budget'].includes(command.action) && project.owner_union_id !== session.actorUnionId) {
      respond(res, 403, { error: 'PROJECT_OWNER_REQUIRED' }); return;
    }
  }
  try {
    const result = await options.executeControl({ actorUnionId: session.actorUnionId, chatId: session.chatId }, command);
    respond(res, result.ok ? 200 : 409, result);
  } catch { respond(res, 503, { ok: false, uncertain: true, requestId: command.requestId,
    message: '操作结果尚未确认；请保留原操作编号并刷新状态。' }); }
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

function stream(options: ConsoleOptions, req: IncomingMessage, res: ServerResponse, url: URL,
  authorized: () => boolean): void {
  const parsed = cursorFrom(req, url);
  if (Number.isNaN(parsed)) { respond(res, 400, { error: 'INVALID_CURSOR' }); return; }
  const current = maxSeq(options.db);
  let cursor = parsed ?? current;
  res.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' });
  res.write('retry: 1500\n\n');
  const canSend = () => {
    if (res.writableEnded || res.destroyed) return false;
    if (authorized()) return true;
    res.end();
    return false;
  };
  const emit = (event: string, id: number, payload: unknown) => {
    if (!canSend()) return;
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
    if (closed || !canSend()) return;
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
  const heartbeat = setInterval(() => { if (!closed && canSend()) res.write(': heartbeat\n\n'); }, 15_000);
  heartbeat.unref();
  const cleanup = () => { if (closed) return; closed = true; unsubscribe(); unsubscribeLanes?.(); clearInterval(heartbeat); };
  res.on('close', cleanup);
}

export async function routeConsoleRequest(options: ConsoleOptions, port: number, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!validOrigin(req, port)) { respond(res, 403, { error: 'LOCAL_ORIGIN_REQUIRED' }); return; }
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
  if (req.method === 'POST') { await post(options, req, res, url); return; }
  if (req.method !== 'GET') { respond(res, 405, { error: 'READ_ONLY' }); return; }
  const session = options.sessions?.resolve(sessionToken(req));
  const allowed = options.allowedChatIds;
  const authorized = () => {
    if (!options.sessions) return true;
    const current = options.sessions.resolve(sessionToken(req));
    return Boolean(current && current.identityDigest === session?.identityDigest && allowed.has(current.chatId));
  };
  const requireAccess = () => {
    if (authorized()) return true;
    respond(res, 401, { error: 'PAIRING_REQUIRED' });
    return false;
  };
  if (url.pathname === '/api/session') {
    const active = session && allowed.has(session.chatId) ? session : undefined;
    respond(res, 200, { enabled: Boolean(options.sessions), controlsAvailable: Boolean(options.executeControl), paired: Boolean(active),
      ...(active ? { csrf: active.csrf, chatId: active.chatId, expiresAt: active.expiresAt, identityDigest: active.identityDigest } : {}) }); return;
  }
  if (url.pathname.startsWith('/api/') && !requireAccess()) return;
  // Scope every existing allowlist-based reader, including the SSE replay cursor, to this pairing.
  if (session) options = { ...options, allowedChatIds: new Set([session.chatId]) };
  if (url.pathname === '/api/studio') {
    if (!session) { respond(res, 401, { error: 'PAIRING_REQUIRED' }); return; }
    const snapshot = await studioSnapshot(options.db, options.repoRoot, session.chatId);
    if (requireAccess()) respond(res, 200, snapshot);
    return;
  }
  if (url.pathname === '/api/snapshot') {
    respond(res, 200, { seq: maxSeq(options.db), channels: listChannels(options, session), projects: listProjects(options, session),
      lanes: options.lanes?.snapshot() ?? null });
    return;
  }
  if (url.pathname === '/api/stream') { stream(options, req, res, url, authorized); return; }
  const revision = /^\/api\/projects\/([a-f0-9-]{36})\/artifacts\/([a-zA-Z0-9][a-zA-Z0-9_-]*)\/revisions\/([1-9]\d{0,8})$/.exec(url.pathname);
  if (revision) {
    const project = options.db.getProject(revision[1]!);
    if (!project || !options.allowedChatIds.has(project.feishu_chat_id)) {
      respond(res, 404, { error: 'PROJECT_NOT_FOUND' }); return;
    }
    try {
      const pack = await pinnedPack(options, project);
      if (!requireAccess()) return;
      const declaration = pack?.manifest.artifacts.find((item) => item.id === revision[2]);
      if (!declaration) { respond(res, 404, { error: 'ARTIFACT_NOT_DECLARED' }); return; }
      const content = await readArtifactRevision(options.db, options.repoRoot, project.id, revision[2]!, Number(revision[3]));
      if (!requireAccess()) return;
      if (content && content.relPath !== declaration.path) { respond(res, 409, { error: 'REVISION_DECLARATION_MISMATCH' }); return; }
      respond(res, content ? 200 : 404, content ?? { error: 'REVISION_NOT_FOUND' });
    } catch { respond(res, 409, { error: 'REVISION_SNAPSHOT_INVALID' }); }
    return;
  }
  const match = /^\/api\/projects\/([a-f0-9-]{36})$/.exec(url.pathname);
  if (match) {
    const detail = await projectDetail(options, match[1]!, session);
    if (!requireAccess()) return;
    respond(res, detail ? 200 : 404, detail ?? { error: 'PROJECT_NOT_FOUND' });
    return;
  }
  const asset = url.pathname === '/' ? 'index.html' : url.pathname === '/console.css' ? 'console.css'
    : url.pathname === '/console.js' ? 'console.js' : url.pathname === '/refresh-coordinator.js' ? 'refresh-coordinator.js'
    : url.pathname === '/revision-diff.js' ? 'revision-diff.js'
    : url.pathname === '/private-state.js' ? 'private-state.js'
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
    void routeConsoleRequest(options, Number((server.address() as { port: number }).port), req, res)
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
