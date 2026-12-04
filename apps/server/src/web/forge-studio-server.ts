import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CrewDb } from '../store/db.js';
import { CrewForge, type ForgeActor, type ForgeGoalProposal, type ForgeSession,
  type ForgeRegisteredSource, type VerifiedEval } from '../ops/crew-forge.js';
import { ForgeEvalJobs } from '../ops/forge-eval-jobs.js';
import { ConsoleSessions } from './console-sessions.js';
import { ChannelConfiguration } from '../gateway/channel-configuration.js';
import { PackRuntimeRegistry } from '../engine/pack-runtime-registry.js';
import { doctorCheckEnv, doctorCheckExecution, validatePackAssets, type HostEnvironment } from '../../../../packages/cli/src/doctor.js';
import { doctorCheckEvalDraft } from '../../../../packages/cli/src/eval.js';
import { loadCrewPack } from '../../../../packages/protocol/src/crew.js';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import { evaluationScope } from '../../../../packages/cli/src/eval.js';
import { serviceRuntimeCapabilities } from '../agents/runtime-admission.js';

const cookieName = 'crewos_admin_studio_session';
const requestPattern = /^[A-Za-z0-9:_-]{8,120}$/;
const shaPattern = /^[a-f0-9]{64}$/;
const maxArchiveBytes = 10_000_000;
const headers = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};
interface WebRequestRow { request_id: string; actor_union_id: string; chat_id: string; session_id: string | null;
  kind: string; request_hash: string; state: 'pending' | 'complete'; result_json: string | null }
export interface ForgeStudioOptions {
  db: CrewDb; forge: CrewForge; jobs: ForgeEvalJobs; sessions: ConsoleSessions; repoRoot: string;
  adminUnionIds: ReadonlySet<string>; opsChatIds: ReadonlySet<string>; businessChatIds: ReadonlySet<string>;
  hostEnvironment?: HostEnvironment; configuredAdapters?: ReadonlySet<string>; port?: number;
}
export interface ForgeStudioHandle { server: Server; address: string; close(): Promise<void> }

export function resolveForgeStudioPort(enabled: string | undefined, value: string | undefined): number | undefined {
  if (enabled !== '1') return undefined;
  if (value === undefined) return 4873;
  const port = Number(value);
  if (!Number.isInteger(port) || String(port) !== value || port < 1024 || port > 65535) {
    throw new Error('CREWOS_ADMIN_STUDIO_PORT_INVALID');
  }
  return port;
}

function respond(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}
function code(error: unknown): string {
  const value = error instanceof Error ? error.message.match(/^[A-Z][A-Z0-9_]+/)?.[0] : undefined;
  return value ?? 'FORGE_STUDIO_FAILED';
}
function statusFor(error: string): number {
  if (error.endsWith('_NOT_FOUND') || error === 'FORGE_SESSION_NOT_FOUND') return 404;
  if (error.endsWith('_FORBIDDEN') || error === 'FORGE_FORBIDDEN') return 403;
  if (error.endsWith('_INVALID') || error.endsWith('_REQUIRED')) return 400;
  return 409;
}
function tokenFrom(req: IncomingMessage): string | undefined {
  const entries = (req.headers.cookie ?? '').split(';').map((entry) => entry.trim())
    .filter((entry) => entry.startsWith(`${cookieName}=`));
  return entries.length === 1 ? entries[0]!.slice(cookieName.length + 1) : undefined;
}
function validOrigin(req: IncomingMessage, port: number): boolean {
  const host = req.headers.host;
  return (host === `127.0.0.1:${port}` || host === `localhost:${port}`) &&
    (!req.headers.origin || req.headers.origin === `http://${host}`);
}
async function jsonBody(req: IncomingMessage, maxBytes = 16_384): Promise<Record<string, unknown>> {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new Error('JSON_REQUIRED');
  const chunks: Buffer[] = [];
  let size = 0;
  req.setTimeout(5000, () => req.destroy());
  try {
    for await (const chunk of req) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > maxBytes) throw new Error('BODY_TOO_LARGE');
      chunks.push(bytes);
    }
    const value = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks))) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('JSON_OBJECT_REQUIRED');
    return value as Record<string, unknown>;
  } finally { req.setTimeout(0); }
}
function requiredString(value: unknown, pattern?: RegExp): string {
  if (typeof value !== 'string' || !value || (pattern && !pattern.test(value))) throw new Error('FORGE_WEB_REQUEST_INVALID');
  return value;
}
function requestId(body: Record<string, unknown>): string { return requiredString(body.requestId, requestPattern); }
function actorFrom(options: ForgeStudioOptions, req: IncomingMessage): ForgeActor | undefined {
  const session = options.sessions.resolve(tokenFrom(req));
  return session && options.adminUnionIds.has(session.actorUnionId) && options.opsChatIds.has(session.chatId)
    ? { unionId: session.actorUnionId, chatId: session.chatId } : undefined;
}
function sessionView(row: ForgeSession): object {
  const evalRecord = row.eval_json ? JSON.parse(row.eval_json) as VerifiedEval : undefined;
  return { id: row.id, display_no: row.display_no, pack_id: row.pack_id, goal: row.goal, stage: row.stage,
    pack_hash: row.pack_hash, created_at: row.created_at, updated_at: row.updated_at,
    ...(row.proposal_json ? { proposal: JSON.parse(row.proposal_json) as unknown } : {}),
    ...(evalRecord ? { evaluation: { providerId: evalRecord.providerId, total: evalRecord.total,
      passed: evalRecord.passed, failures: evalRecord.failures, errors: evalRecord.errors,
      reportSha256: evalRecord.reportSha256, modelRequests: evalRecord.modelRequests,
      costUsd: evalRecord.costUsd } } : {}),
    ...(row.release_json ? { release: (() => { const release = JSON.parse(row.release_json!) as {
      archiveSha256: string; evalPassed: boolean; evaluationScope: string }; return {
        archiveSha256: release.archiveSha256, evalPassed: release.evalPassed,
        evaluationScope: release.evaluationScope }; })() } : {}) };
}
async function publishedArchive(options: ForgeStudioOptions, row: ForgeSession): Promise<Buffer> {
  if (row.stage !== 'published' || !row.release_json) throw new Error('FORGE_ARCHIVE_NOT_PUBLISHED');
  const root = path.resolve(options.repoRoot);
  const fixed = path.join(root, 'data', 'forge-releases', `${row.id}.crew.zip`);
  try {
    const release = JSON.parse(row.release_json) as { archivePath?: unknown; archiveSha256?: unknown;
      evalPassed?: unknown; evaluationScope?: unknown };
    if (release.archivePath !== fixed || typeof release.archiveSha256 !== 'string' ||
      !shaPattern.test(release.archiveSha256) || release.evalPassed !== true ||
      release.evaluationScope !== evaluationScope) throw new Error('FORGE_ARCHIVE_CONFLICT');
    await assertSafePath(root, path.relative(root, fixed));
    const handle = await open(fixed, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size < 1 || info.size > maxArchiveBytes) throw new Error('FORGE_ARCHIVE_CONFLICT');
      const bytes = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw new Error('FORGE_ARCHIVE_CONFLICT');
        offset += bytesRead;
      }
      if ((await handle.read(Buffer.alloc(1), 0, 1, offset)).bytesRead !== 0 ||
        createHash('sha256').update(bytes).digest('hex') !== release.archiveSha256) {
        throw new Error('FORGE_ARCHIVE_CONFLICT');
      }
      return bytes;
    } finally { await handle.close(); }
  } catch { throw new Error('FORGE_ARCHIVE_CONFLICT'); }
}
async function doctor(options: ForgeStudioOptions, id: string, actor: ForgeActor): Promise<{ ok: boolean; issues: string[]; packHash: string | null }> {
  const session = options.forge.get(id, actor);
  if (session.stage !== 'scaffold') return { ok: false, issues: ['FORGE_STAGE_CONFLICT'], packHash: session.pack_hash };
  try {
    const packHash = await options.forge.scaffoldContentHash(id, actor);
    const pack = await loadCrewPack(path.join(options.repoRoot, 'crews', session.pack_id));
    const assets = await validatePackAssets(pack);
    const execution = doctorCheckExecution(pack,
      serviceRuntimeCapabilities(options.hostEnvironment, options.configuredAdapters));
    const evaluation = await doctorCheckEvalDraft(pack);
    const environment = options.hostEnvironment
      ? doctorCheckEnv(pack.manifest.environmentContract, options.hostEnvironment)
      : { ok: false, issues: ['FORGE_HOST_ENVIRONMENT_MISSING'] };
    const issues = [...assets.issues, ...execution.issues, ...evaluation.issues, ...environment.issues];
    return { ok: issues.length === 0, issues, packHash };
  } catch (error) { return { ok: false, issues: [code(error)], packHash: null }; }
}
async function detail(options: ForgeStudioOptions, id: string, actor: ForgeActor): Promise<object> {
  const session = options.forge.get(id, actor);
  const staticCheck = session.stage === 'scaffold' ? await doctor(options, id, actor) : undefined;
  const evalPlan = session.stage === 'trial' ? await options.jobs.plan(id, actor) : undefined;
  const latestEvaluation = await options.jobs.latestEvaluation(id, actor);
  const active = options.jobs.activeView(id, actor);
  const activeEvaluation = active && (latestEvaluation?.id === active.id
    ? latestEvaluation : await options.jobs.webView(active.id, id, actor));
  return { session: sessionView(session), packHash: staticCheck?.packHash ?? session.pack_hash,
    capabilities: { edit: session.stage === 'scaffold', doctor: session.stage === 'scaffold',
      ready: Boolean(staticCheck?.ok), evaluate: Boolean(evalPlan?.available) && !activeEvaluation,
      rework: (session.stage === 'trial' || session.stage === 'review') && !activeEvaluation,
      publish: session.stage === 'review', activate: session.stage === 'published' &&
        options.businessChatIds.size > 0 && Boolean(options.hostEnvironment) },
    ...(staticCheck ? { doctor: staticCheck } : {}), ...(evalPlan ? { evalPlan } : {}),
    ...(latestEvaluation ? { latestEvaluation } : {}),
    ...(activeEvaluation ? { activeEvaluation } : {}) };
}

export async function startForgeStudioServer(options: ForgeStudioOptions): Promise<ForgeStudioHandle> {
  const runtimes = new PackRuntimeRegistry(options.db, options.repoRoot, (pack) => pack,
    options.hostEnvironment, options.configuredAdapters);
  const channelConfig = new ChannelConfiguration(options.db, runtimes,
    { allowedChatIds: options.businessChatIds, adminUnionIds: options.adminUnionIds });
  let port = options.port ?? 4873;
  let mutations: Promise<unknown> = Promise.resolve();
  const exclusive = async <T>(action: () => Promise<T>): Promise<T> => {
    const run = mutations.then(action, action);
    mutations = run.catch(() => undefined);
    return run;
  };
  const withReceipt = async (actor: ForgeActor, id: string | null, kind: string, body: Record<string, unknown>,
    action: () => Promise<unknown>, storedResult?: (response: { status: number; result: unknown }) =>
      { status: number; result: unknown }, scope?: string): Promise<{ status: number; result: unknown }> => {
    const key = requestId(body);
    const requestHash = createHash('sha256').update(JSON.stringify([actor, id, kind, scope ?? null, body])).digest('hex');
    const existing = options.db.raw.prepare('SELECT * FROM forge_web_requests WHERE request_id=?')
      .get(key) as unknown as WebRequestRow | undefined;
    if (existing) {
      if (existing.actor_union_id !== actor.unionId || existing.chat_id !== actor.chatId ||
        existing.session_id !== id || existing.kind !== kind || existing.request_hash !== requestHash) {
        return { status: 409, result: { error: 'FORGE_WEB_REPLAY_CONFLICT' } };
      }
      if (existing.state === 'pending') return { status: 202, result: { state: 'pending', requestId: key } };
      const saved = JSON.parse(existing.result_json!) as { status: number; result: unknown };
      return saved;
    }
    const now = new Date().toISOString();
    options.db.raw.prepare(`INSERT INTO forge_web_requests(request_id,actor_union_id,chat_id,session_id,kind,
      request_hash,state,created_at,updated_at) VALUES(?,?,?,?,?,?,'pending',?,?)`)
      .run(key, actor.unionId, actor.chatId, id, kind, requestHash, now, now);
    let response: { status: number; result: unknown };
    try { response = { status: 200, result: await action() }; }
    catch (error) { const errorCode = code(error); response = { status: statusFor(errorCode), result: { error: errorCode } }; }
    options.db.raw.prepare("UPDATE forge_web_requests SET state='complete',result_json=?,updated_at=? WHERE request_id=? AND state='pending'")
      .run(JSON.stringify(storedResult ? storedResult(response) : response), new Date().toISOString(), key);
    return response;
  };
  const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'studio-public');
  const publicFiles = new Map<string, readonly [string, string]>([['/', ['index.html', 'text/html; charset=utf-8']],
    ['/studio.css', ['studio.css', 'text/css; charset=utf-8']],
    ['/studio.js', ['studio.js', 'text/javascript; charset=utf-8']],
    ['/console.css', ['console.css', 'text/css; charset=utf-8']]] as const);

  const server = createServer(async (req, res) => {
    if (!validOrigin(req, port)) { respond(res, 403, { error: 'LOCAL_ORIGIN_REQUIRED' }); return; }
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    try {
      if (req.method === 'GET' && publicFiles.has(url.pathname)) {
        const [name, mime] = publicFiles.get(url.pathname)!;
        const content = await readFile(path.join(publicDir, name));
        res.writeHead(200, { ...headers, 'Content-Type': mime }); res.end(content); return;
      }
      if (req.method === 'POST' && url.pathname === '/api/pairing') {
        if (req.headers.origin !== `http://${req.headers.host}`) { respond(res, 403, { error: 'SAME_ORIGIN_REQUIRED' }); return; }
        const body = await jsonBody(req);
        if (Object.keys(body).length) throw new Error('FORGE_WEB_REQUEST_INVALID');
        respond(res, 201, options.sessions.beginPairing()); return;
      }
      if (req.method === 'POST' && url.pathname === '/api/pairing/exchange') {
        if (req.headers.origin !== `http://${req.headers.host}`) { respond(res, 403, { error: 'SAME_ORIGIN_REQUIRED' }); return; }
        const body = await jsonBody(req);
        if (Object.keys(body).join(',') !== 'pollToken' || typeof body.pollToken !== 'string') throw new Error('FORGE_WEB_REQUEST_INVALID');
        const result = options.sessions.exchange(body.pollToken);
        if (result.status !== 'authorized') { respond(res, result.status === 'pending' ? 202 : 400, { status: result.status }); return; }
        if (!options.adminUnionIds.has(result.actor.actorUnionId) || !options.opsChatIds.has(result.actor.chatId)) {
          options.sessions.revoke(result.sessionToken); respond(res, 403, { error: 'FORGE_FORBIDDEN' }); return;
        }
        res.setHeader('Set-Cookie', `${cookieName}=${result.sessionToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.max(0, Math.floor((result.expiresAt - Date.now()) / 1000))}`);
        respond(res, 200, { paired: true, csrf: result.csrf, chatId: result.actor.chatId,
          expiresAt: result.expiresAt, identityDigest: options.sessions.resolve(result.sessionToken)?.identityDigest }); return;
      }
      const token = tokenFrom(req);
      const session = options.sessions.resolve(token);
      const actor = actorFrom(options, req);
      if (req.method === 'GET' && url.pathname === '/api/session') {
        respond(res, 200, { enabled: true, paired: Boolean(actor),
          ...(actor && session ? { csrf: session.csrf, chatId: actor.chatId,
            expiresAt: session.expiresAt, identityDigest: session.identityDigest } : {}) }); return;
      }
      if (!actor) { respond(res, 401, { error: 'PAIRING_REQUIRED' }); return; }
      if (req.method !== 'GET') {
        if (req.headers.origin !== `http://${req.headers.host}` ||
          typeof req.headers['x-csrf-token'] !== 'string' ||
          !options.sessions.verifyCsrf(token, req.headers['x-csrf-token'])) {
          respond(res, 403, { error: 'CSRF_REQUIRED' }); return;
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/logout') {
        const body = await jsonBody(req);
        if (Object.keys(body).length) throw new Error('FORGE_WEB_REQUEST_INVALID');
        options.sessions.revoke(token);
        res.setHeader('Set-Cookie', `${cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
        respond(res, 200, { paired: false }); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/forge/versions') {
        respond(res, 200, { versions: options.forge.registeredVersions(actor) }); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/forge/sessions') {
        respond(res, 200, { sessions: options.forge.listOwned(actor).map(sessionView) }); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/forge/channels') {
        const channels = [...options.businessChatIds].flatMap((chatId) => {
          try { const item = channelConfig.snapshot(chatId); return [{ chatId: item.chatId, name: item.name,
            defaultPackId: item.defaultPackId, configHash: item.configHash,
            defaultBudgetCents: Math.round(item.projectBudgetUsd * 100),
            stepBudgetCents: Math.round(item.stepBudgetUsd * 100) }]; }
          catch { return []; }
        });
        respond(res, 200, { channels, ...(channels.length ? {} : { reason: 'FORGE_NO_ALLOWED_BUSINESS_CHATS' }) }); return;
      }
      const requestMatch = /^\/api\/forge\/requests\/([A-Za-z0-9:_-]{8,120})$/.exec(url.pathname);
      if (req.method === 'GET' && requestMatch) {
        const row = options.db.raw.prepare('SELECT * FROM forge_web_requests WHERE request_id=?')
          .get(requestMatch[1]!) as unknown as WebRequestRow | undefined;
        if (!row || row.actor_union_id !== actor.unionId || row.chat_id !== actor.chatId) {
          respond(res, 404, { error: 'FORGE_WEB_REQUEST_NOT_FOUND' }); return;
        }
        const saved = row.result_json ? JSON.parse(row.result_json) as { status: number; result: unknown } : undefined;
        respond(res, 200, { state: row.state, kind: row.kind,
          ...(saved ? { result: { ok: saved.status < 400, ...(saved.result as object) } } : {}) }); return;
      }
      if (req.method === 'POST' && url.pathname === '/api/forge/sessions') {
        const body = await jsonBody(req);
        const result = await withReceipt(actor, null, 'start', body, () => exclusive(async () => {
          const packId = requiredString(body.packId, /^[a-z][a-z0-9-]*$/);
          const goal = requiredString(body.goal);
          if (goal.length > 4000) throw new Error('FORGE_WEB_REQUEST_INVALID');
          const row = options.forge.start(actor, packId, goal, `studio:start:${requestId(body)}`);
          if (body.source) {
            const source = body.source as ForgeRegisteredSource;
            if (!source || typeof source !== 'object' || Array.isArray(source)) throw new Error('FORGE_SOURCE_INVALID');
            await options.forge.cloneRegisteredScaffold(row.id, actor, source);
          }
          return detail(options, row.id, actor);
        }));
        respond(res, result.status, result.result); return;
      }
      const match = /^\/api\/forge\/sessions\/([a-f0-9-]{36}|F-\d{4,})(?:\/(.*))?$/i.exec(url.pathname);
      if (!match) { respond(res, 404, { error: 'NOT_FOUND' }); return; }
      const id = options.forge.get(match[1]!, actor).id;
      const tail = match[2] ?? '';
      if (req.method === 'GET' && !tail) { respond(res, 200, await detail(options, id, actor)); return; }
      if (req.method === 'GET' && tail === 'archive') {
        const row = options.forge.get(id, actor);
        const bytes = await publishedArchive(options, row);
        res.writeHead(200, { ...headers, 'Content-Type': 'application/zip', 'Content-Length': bytes.length,
          'Content-Disposition': `attachment; filename="${row.pack_id}.crew.zip"` });
        res.end(bytes); return;
      }
      if (req.method === 'GET' && tail === 'assets') {
        const packHash = await options.forge.scaffoldContentHash(id, actor);
        if (url.searchParams.has('path')) {
          const item = await options.forge.readScaffoldAssetFull(id, actor, url.searchParams.get('path')!);
          respond(res, 200, { ...item, packHash });
        } else respond(res, 200, { assets: await options.forge.listScaffoldTree(id, actor), packHash });
        return;
      }
      if (req.method === 'GET' && tail === 'evaluations/plan') {
        respond(res, 200, await options.jobs.plan(id, actor)); return;
      }
      const jobMatch = /^evaluations\/([a-f0-9-]{36})(?:\/(cancel))?$/.exec(tail);
      if (jobMatch && req.method === 'GET' && !jobMatch[2]) {
        respond(res, 200, { job: await options.jobs.webView(jobMatch[1]!, id, actor) }); return;
      }
      if (req.method === 'GET' && tail === 'review') {
        const review = await options.forge.reviewEvidence(id, actor);
        const { reportPath: _privatePath, ...evaluation } = review.evaluation;
        respond(res, 200, { review: { ...review, evaluation,
          billing: options.jobs.latestSucceeded(id, actor) ?? null } }); return;
      }
      if (req.method === 'POST' && tail === 'publish-intent') {
        const body = await jsonBody(req);
        const response = await withReceipt(actor, id, 'publish-intent', body, () => exclusive(async () => {
          const expectedPackHash = requiredString(body.expectedPackHash, shaPattern);
          const reportSha256 = requiredString(body.reportSha256, shaPattern);
          const review = await options.forge.reviewEvidence(id, actor);
          if (review.packHash !== expectedPackHash || review.evaluation.reportSha256 !== reportSha256) {
            throw new Error('FORGE_APPROVAL_INVALID');
          }
          const approvalId = randomUUID();
          const armed = await options.forge.armWebReview(id, actor, approvalId);
          const { reportPath: _privatePath, ...evaluation } = review.evaluation;
          return { review: { ...review, evaluation,
            billing: options.jobs.latestSucceeded(id, actor) ?? null }, approvalId, token: armed.token,
            expiresAt: armed.expiresAt };
        }), (value) => value.status < 400 ? { status: 409,
          result: { error: 'FORGE_APPROVAL_REARM_REQUIRED' } } : value);
        respond(res, response.status, response.result); return;
      }
      if (req.method === 'POST' && tail === 'evaluations') {
        const body = await jsonBody(req);
        const result = await withReceipt(actor, id, 'evaluate', body, () => exclusive(async () => {
          const started = await options.jobs.start(id, actor, requestId(body),
            requiredString(body.expectedPackHash, shaPattern), Number(body.maxCostUsd));
          return { job: await options.jobs.webView(started.id, id, actor) };
        }));
        respond(res, result.status, result.result); return;
      }
      if (req.method === 'POST' && jobMatch?.[2] === 'cancel') {
        const body = await jsonBody(req);
        const result = await withReceipt(actor, id, 'cancel-evaluation', body, () => exclusive(async () => {
          options.jobs.cancel(jobMatch[1]!, id, actor);
          return { job: await options.jobs.webView(jobMatch[1]!, id, actor) };
        }));
        respond(res, result.status, result.result); return;
      }
      if (req.method !== 'POST' && req.method !== 'PUT') { respond(res, 405, { error: 'METHOD_NOT_ALLOWED' }); return; }
      const body = await jsonBody(req, tail === 'assets' ? 150_000 : 16_384);
      const result = await withReceipt(actor, id, tail, body, () => exclusive(async () => {
        if (req.method === 'PUT' && tail === 'assets') {
          const relativePath = requiredString(url.searchParams.get('path'));
          const expectedPackHash = requiredString(body.expectedPackHash, shaPattern);
          if (await options.forge.scaffoldContentHash(id, actor) !== expectedPackHash) throw new Error('FORGE_PACK_CHANGED');
          const content = body.content;
          const beforeSha256 = body.beforeSha256;
          if (content !== null && typeof content !== 'string' ||
            beforeSha256 !== null && (typeof beforeSha256 !== 'string' || !shaPattern.test(beforeSha256))) {
            throw new Error('FORGE_WEB_REQUEST_INVALID');
          }
          const afterSha256 = content === null ? null : createHash('sha256').update(content as string).digest('hex');
          const receipt = await options.forge.applyAssetChange(id, actor, { relativePath,
            beforeSha256: beforeSha256 as string | null, afterSha256, content: content as string | null,
            expectedPackHash },
          `studio:asset:${requestId(body)}`);
          return { receipt, packHash: receipt.nextPackHash };
        }
        if (req.method !== 'POST') throw new Error('FORGE_WEB_REQUEST_INVALID');
        if (tail === 'proposal') {
          const proposal = body.proposal as ForgeGoalProposal;
          return { session: sessionView(options.forge.recordGoalDeconstruction(id, actor, proposal,
            `studio:proposal:${requestId(body)}`)) };
        }
        if (tail === 'generate' || tail === 'init') {
          const row = tail === 'generate' ? await options.forge.generateScaffold(id, actor)
            : await options.forge.initScaffold(id, actor);
          return { session: sessionView(row), packHash: await options.forge.scaffoldContentHash(id, actor) };
        }
        if (tail === 'doctor') {
          const expectedPackHash = requiredString(body.expectedPackHash, shaPattern);
          const result = await doctor(options, id, actor);
          if (result.packHash !== expectedPackHash) throw new Error('FORGE_PACK_CHANGED');
          return result;
        }
        if (tail === 'ready') {
          const expectedPackHash = requiredString(body.expectedPackHash, shaPattern);
          const result = await doctor(options, id, actor);
          if (result.packHash !== expectedPackHash) throw new Error('FORGE_PACK_CHANGED');
          if (!result.ok) return result;
          return { session: sessionView(await options.forge.recordScaffold(id, actor)) };
        }
        if (tail === 'rework') {
          if (options.jobs.hasActive(id)) throw new Error('FORGE_EVAL_IN_PROGRESS');
          const reason = requiredString(body.reason);
          return { session: sessionView(options.forge.returnToScaffold(id, actor, reason,
            `studio:rework:${requestId(body)}`)) };
        }
        if (tail === 'publish') {
          const published = await options.forge.publishWeb(id, actor,
            requiredString(body.approvalId), requiredString(body.token),
            requiredString(body.expectedPackHash, shaPattern), requiredString(body.reportSha256, shaPattern));
          return { session: sessionView(published) };
        }
        if (tail === 'activate') {
          const published = options.forge.get(id, actor);
          if (published.stage !== 'published') throw new Error('FORGE_STAGE_CONFLICT');
          const chatId = requiredString(body.chatId);
          if (!options.businessChatIds.has(chatId)) throw new Error('CHANNEL_NOT_ALLOWED');
          const changed = await channelConfig.update({ chatId, actorUnionId: actor.unionId,
            requestId: `studio:activate:${requestId(body)}`, expectedConfigHash: requiredString(body.expectedConfigHash, shaPattern),
            defaultPackId: published.pack_id, defaultBudgetCents: Number(body.defaultBudgetCents),
            stepBudgetCents: Number(body.stepBudgetCents) });
          const snapshot = changed.snapshot;
          return { duplicate: changed.duplicate, snapshot: { chatId: snapshot.chatId, name: snapshot.name,
            defaultPackId: snapshot.defaultPackId, configHash: snapshot.configHash,
            defaultBudgetCents: Math.round(snapshot.projectBudgetUsd * 100),
            stepBudgetCents: Math.round(snapshot.stepBudgetUsd * 100) } };
        }
        throw new Error('FORGE_WEB_REQUEST_NOT_FOUND');
      }), undefined, req.method === 'PUT' && tail === 'assets' ? url.searchParams.get('path') ?? '' : undefined);
      respond(res, result.status, result.result);
    } catch (error) { const failure = code(error); respond(res, statusFor(failure), { error: failure }); }
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('FORGE_STUDIO_LISTEN_FAILED');
  port = address.port;
  return { server, address: `http://127.0.0.1:${port}/`, close: async () => {
    server.close(); await once(server, 'close');
  } };
}
