import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import type { CrewDb, ProjectRow } from '../store/db.js';
import { executeEditPlanRender, type EditPlanRenderResult, type ExecuteEditPlanRenderOptions } from './media-render-executor.js';
import { MEDIA_OUTPUT } from './render-edl.js';
import { redactHostPaths } from './media-preprocessor.js';
import { hasHostPathShape } from './host-path-redaction.js';
import { createPinnedDockerProbeRunner } from './self-media-docker-probe.js';
import {
  packageSelfMediaArtifacts,
  parseWechatPublishSpec,
  type PackagedSelfMedia,
  type WechatPublishSpec,
} from './self-media-packager.js';
import {
  ingestInboxMediaForProject,
  type SelfMediaInboxHook,
  type SelfMediaInboxRequest,
} from './self-media-inbox-hook.js';
import {
  publishWechatDraft,
  type PublishedWechatDraft,
  type PublishWechatDraftInput,
} from './wechat-draft-publisher.js';
import { normalizeAssetPath } from './wechat-renderer.js';

const PINNED_IMAGE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*@sha256:[a-f0-9]{64}$/;
const PROJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PUBLIC_TOKEN = /^[A-Za-z0-9_.:-]{1,128}$/;
const PACKAGING_IMAGE = `crewos/media-packaging@sha256:${'0'.repeat(64)}`;

export interface SelfMediaDeliveryConfig {
  hostInputsDir?: string;
  ffmpegImage?: string;
  renderEnabled: boolean;
  /** Set when both render inputs were requested but one is not usable. */
  renderUnavailableCode?: string;
  wechatPublishEnabled: boolean;
  wechatConfigPath?: string;
  wechatConfigCode?: string;
}

export interface SelfMediaRenderSummary {
  status: 'skipped' | 'ok' | 'failed';
  code?: string;
  relPath?: string;
  sizeBytes?: number;
  durationSec?: number;
  width?: number;
  height?: number;
  elapsedMs?: number;
}

export interface SelfMediaWechatSummary {
  status: 'skipped' | 'ok' | 'failed';
  code?: string;
  mediaId?: string;
  thumbMediaId?: string;
  replacedDraftIds?: string[];
  warnings?: string[];
}

export interface SelfMediaDeliveryResult {
  applicable: boolean;
  projectId: string;
  replayed: boolean;
  title: string;
  authorBlank: boolean;
  validationOk: boolean;
  previewRelPath: string;
  packageCode?: string;
  render: SelfMediaRenderSummary;
  wechat: SelfMediaWechatSummary;
}

export interface SelfMediaDeliveryRequest {
  db: CrewDb;
  project: ProjectRow;
  repoRoot: string;
}

export interface SelfMediaDeliveryHook {
  (input: SelfMediaDeliveryRequest): Promise<SelfMediaDeliveryResult>;
  renderRequired?: boolean;
  wechatRequired?: boolean;
}

export interface DeliverSelfMediaProjectInput extends SelfMediaDeliveryRequest {
  config: SelfMediaDeliveryConfig;
  env?: NodeJS.ProcessEnv;
  renderImpl?: (options: ExecuteEditPlanRenderOptions) => Promise<EditPlanRenderResult>;
  publishImpl?: (input: PublishWechatDraftInput) => Promise<PublishedWechatDraft>;
}

export interface SelfMediaChannelHooks {
  selfMediaDelivery?: SelfMediaDeliveryHook;
  selfMediaInbox?: SelfMediaInboxHook;
}

interface StoredDelivery {
  schemaVersion: 1;
  title: string;
  authorBlank: boolean;
  validationOk: boolean;
  previewRelPath: string;
  packageCode?: string;
  render: SelfMediaRenderSummary;
  wechat: SelfMediaWechatSummary;
}

function fail(code: string): never {
  throw new Error(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Public diagnostic only. IP whitelist codes keep the dotted IPv4 and nothing after it. */
export function publicMediaErrorCode(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const first = raw.split(/[\r\n]/, 1)[0]?.trim() ?? '';
  const ip = /^WECHAT_IP_NOT_WHITELISTED:((?:25[0-5]|2[0-4]\d|[01]?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|[01]?\d?\d)){3})\b/.exec(first);
  if (ip?.[1]) return `WECHAT_IP_NOT_WHITELISTED:${ip[1]}`;
  const code = /^(MEDIA_[A-Z0-9_]{2,48}|WECHAT_[A-Z0-9_]{2,48}|EDL_[A-Z0-9_]{2,48})\b/.exec(first);
  return code?.[1] ?? 'MEDIA_DELIVERY_FAILED';
}

function absoluteDir(value: string): string | undefined {
  if (!path.isAbsolute(value) || value.length > 512 || /[\0\r\n]/.test(value)) return undefined;
  if (value.split(path.sep).includes('..')) return undefined;
  const resolved = path.resolve(value);
  if (resolved === path.parse(resolved).root) return undefined;
  return resolved;
}

function optionalConfigPath(value: string): { path?: string; code?: string } {
  if (!value) return {};
  if (value.length > 512 || /[\0\r\n]/.test(value) || value.split(/[\\/]/).includes('..')) return { code: 'WECHAT_CONFIG_PATH' };
  return { path: value };
}

/** Opt-in flags. Unset variables leave rendering and WeChat publishing disabled. */
export function createSelfMediaDeliveryConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SelfMediaDeliveryConfig {
  const inboxRaw = typeof env.CREWOS_MEDIA_INBOX_DIR === 'string' ? env.CREWOS_MEDIA_INBOX_DIR.trim() : '';
  const imageRaw = typeof env.CREWOS_MEDIA_FFMPEG_IMAGE === 'string' ? env.CREWOS_MEDIA_FFMPEG_IMAGE.trim() : '';
  const publishRaw = typeof env.CREWOS_WECHAT_PUBLISH_ENABLED === 'string' ? env.CREWOS_WECHAT_PUBLISH_ENABLED.trim().toLowerCase() : '';
  const configRaw = typeof env.CREWOS_WECHAT_CONFIG_PATH === 'string' ? env.CREWOS_WECHAT_CONFIG_PATH.trim() : '';
  const hostInputsDir = inboxRaw ? absoluteDir(inboxRaw) : undefined;
  const ffmpegImage = imageRaw && PINNED_IMAGE.test(imageRaw) ? imageRaw : undefined;
  const bothRequested = inboxRaw.length > 0 && imageRaw.length > 0;
  let renderUnavailableCode: string | undefined;
  if (bothRequested && !ffmpegImage) renderUnavailableCode = 'MEDIA_IMAGE_NOT_PINNED';
  else if (bothRequested && !hostInputsDir) renderUnavailableCode = 'MEDIA_INBOX_ROOT';
  const configPath = optionalConfigPath(configRaw);
  return {
    ...(hostInputsDir ? { hostInputsDir } : {}),
    ...(ffmpegImage ? { ffmpegImage } : {}),
    renderEnabled: Boolean(bothRequested && ffmpegImage && hostInputsDir),
    ...(renderUnavailableCode ? { renderUnavailableCode } : {}),
    wechatPublishEnabled: publishRaw === '1' || publishRaw === 'true',
    ...(configPath.path ? { wechatConfigPath: configPath.path } : {}),
    ...(configPath.code ? { wechatConfigCode: configPath.code } : {}),
  };
}

function secretValues(env: NodeJS.ProcessEnv | undefined, extra: readonly string[]): string[] {
  const found = new Set<string>();
  for (const value of extra) {
    if (value.length >= 6) found.add(value);
  }
  for (const key of ['WECHAT_APPID', 'WECHAT_APPSECRET', 'FEISHU_APP_ID', 'FEISHU_APP_SECRET'] as const) {
    const value = env?.[key];
    if (typeof value === 'string' && value.trim().length >= 6) found.add(value.trim());
  }
  return [...found].sort((left, right) => right.length - left.length);
}

function scrub(text: string, secrets: readonly string[]): string {
  let out = redactHostPaths(text, secrets.filter((secret) => path.isAbsolute(secret)));
  for (const secret of secrets) {
    if (secret.length >= 6) out = out.split(secret).join('[redacted]');
  }
  return out;
}

// Feishu text must not contain host paths, including paths embedded in Chinese
// prose or quotes. Mount-prefix redaction alone cannot cover arbitrary titles.
function safeReceiptText(value: string): string {
  return hasHostPathShape(value) ? '[路径已隐藏]' : value;
}

function safePreviewPath(value: string, projectId: string): string {
  return value === previewRelPath(projectId) ? value : '[路径已隐藏]';
}

function publicToken(value: unknown, secrets: readonly string[]): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = scrub(value.trim(), secrets);
  if (!PUBLIC_TOKEN.test(text)) return undefined;
  if (secrets.some((secret) => secret.length >= 6 && text.includes(secret))) return undefined;
  return text;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function dedupKey(projectId: string): string {
  return `self-media-delivered:${projectId}`;
}

function successDedupKey(projectId: string, stored: StoredDelivery): string {
  return `${dedupKey(projectId)}:success:${stored.render.status}:${stored.wechat.status}`;
}

function previewRelPath(projectId: string): string {
  return ['workspace', projectId, 'deliveries', 'self-media', 'wechat-preview.html'].join('/');
}

function videoRelPath(projectId: string): string {
  return ['workspace', projectId, 'deliveries', 'self-media', 'outputs', MEDIA_OUTPUT.video].join('/');
}

function skippedRender(): SelfMediaRenderSummary {
  return { status: 'skipped' };
}

function skippedWechat(): SelfMediaWechatSummary {
  return { status: 'skipped' };
}

function notApplicable(projectId: string): SelfMediaDeliveryResult {
  return {
    applicable: false,
    projectId,
    replayed: false,
    title: '',
    authorBlank: false,
    validationOk: false,
    previewRelPath: '',
    render: skippedRender(),
    wechat: skippedWechat(),
  };
}

function asResult(projectId: string, stored: StoredDelivery, replayed: boolean): SelfMediaDeliveryResult {
  return { applicable: true, projectId, replayed, ...storedBody(stored) };
}

function storedBody(stored: StoredDelivery): Omit<StoredDelivery, 'schemaVersion'> {
  return {
    title: stored.title,
    authorBlank: stored.authorBlank,
    validationOk: stored.validationOk,
    previewRelPath: stored.previewRelPath,
    ...(stored.packageCode ? { packageCode: stored.packageCode } : {}),
    render: stored.render,
    wechat: stored.wechat,
  };
}

function parseStatus(value: unknown): 'skipped' | 'ok' | 'failed' | undefined {
  return value === 'skipped' || value === 'ok' || value === 'failed' ? value : undefined;
}

function parseRender(value: unknown): SelfMediaRenderSummary | undefined {
  if (!isRecord(value)) return undefined;
  const status = parseStatus(value.status);
  if (!status) return undefined;
  const render: SelfMediaRenderSummary = { status };
  if (value.code !== undefined) {
    if (typeof value.code !== 'string' || !/^(?:MEDIA|WECHAT|EDL)_[A-Z0-9_]{2,48}$/.test(value.code)) return undefined;
    render.code = value.code;
  }
  if (value.relPath !== undefined) {
    if (typeof value.relPath !== 'string' || value.relPath.startsWith('/') || value.relPath.includes('..')) return undefined;
    render.relPath = value.relPath;
  }
  for (const key of ['sizeBytes', 'durationSec', 'width', 'height', 'elapsedMs'] as const) {
    if (value[key] === undefined) continue;
    const number = finiteNumber(value[key]);
    if (number === undefined) return undefined;
    render[key] = number;
  }
  return render;
}

function parseWechat(value: unknown): SelfMediaWechatSummary | undefined {
  if (!isRecord(value)) return undefined;
  const status = parseStatus(value.status);
  if (!status) return undefined;
  const wechat: SelfMediaWechatSummary = { status };
  if (value.code !== undefined) {
    if (typeof value.code !== 'string') return undefined;
    const ip = /^WECHAT_IP_NOT_WHITELISTED:((?:25[0-5]|2[0-4]\d|[01]?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|[01]?\d?\d)){3})$/.exec(value.code);
    if (ip) wechat.code = value.code;
    else if (/^(?:MEDIA|WECHAT|EDL)_[A-Z0-9_]{2,48}$/.test(value.code)) wechat.code = value.code;
    else return undefined;
  }
  if (value.mediaId !== undefined) {
    if (typeof value.mediaId !== 'string' || !PUBLIC_TOKEN.test(value.mediaId)) return undefined;
    wechat.mediaId = value.mediaId;
  }
  if (value.thumbMediaId !== undefined) {
    if (typeof value.thumbMediaId !== 'string' || !PUBLIC_TOKEN.test(value.thumbMediaId)) return undefined;
    wechat.thumbMediaId = value.thumbMediaId;
  }
  if (value.replacedDraftIds !== undefined) {
    if (!Array.isArray(value.replacedDraftIds) || value.replacedDraftIds.some((item) => typeof item !== 'string' || !PUBLIC_TOKEN.test(item))) {
      return undefined;
    }
    wechat.replacedDraftIds = value.replacedDraftIds;
  }
  if (value.warnings !== undefined) {
    if (!Array.isArray(value.warnings) || value.warnings.some((item) => typeof item !== 'string' || !PUBLIC_TOKEN.test(item))) return undefined;
    wechat.warnings = value.warnings;
  }
  return wechat;
}

function parseStored(payload: string): StoredDelivery | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(payload) as unknown; } catch { return undefined; }
  if (!isRecord(parsed) || parsed.schemaVersion !== 1) return undefined;
  if (typeof parsed.title !== 'string' || parsed.title.length > 80) return undefined;
  if (typeof parsed.authorBlank !== 'boolean' || typeof parsed.validationOk !== 'boolean') return undefined;
  if (typeof parsed.previewRelPath !== 'string' || parsed.previewRelPath.includes('..') || parsed.previewRelPath.startsWith('/')) return undefined;
  const render = parseRender(parsed.render);
  const wechat = parseWechat(parsed.wechat);
  if (!render || !wechat) return undefined;
  const stored: StoredDelivery = {
    schemaVersion: 1,
    title: parsed.title,
    authorBlank: parsed.authorBlank,
    validationOk: parsed.validationOk,
    previewRelPath: parsed.previewRelPath,
    render,
    wechat,
  };
  if (parsed.packageCode !== undefined) {
    if (typeof parsed.packageCode !== 'string' || !/^(?:MEDIA|WECHAT|EDL)_[A-Z0-9_]{2,48}$/.test(parsed.packageCode)) return undefined;
    stored.packageCode = parsed.packageCode;
  }
  return stored;
}

function deliverySucceeded(stored: StoredDelivery): boolean {
  return !stored.packageCode && stored.validationOk
    && stored.render.status !== 'failed' && stored.wechat.status !== 'failed';
}

function compatibleSuccess(stored: StoredDelivery, required: { render?: boolean; wechat?: boolean }): boolean {
  return deliverySucceeded(stored) && (!required.render || stored.render.status === 'ok')
    && (!required.wechat || stored.wechat.status === 'ok');
}

// Replay and receipt recovery must select the same successful row. A newer
// failure from another configuration cannot replace its receipt identity.
function compatibleSuccessRow(db: CrewDb, projectId: string,
  required: { render?: boolean; wechat?: boolean }): { stored: StoredDelivery; key: string } | 'invalid' | undefined {
  const rows = db.raw.prepare(`SELECT dedup_key,payload_json FROM project_events
    WHERE project_id=? AND kind='self_media_delivered' AND (dedup_key=? OR dedup_key LIKE ?)
    ORDER BY seq DESC`)
    .all(projectId, dedupKey(projectId), `${dedupKey(projectId)}:success%`) as Array<{ dedup_key: string; payload_json: string }>;
  for (const row of rows) {
    const stored = parseStored(row.payload_json);
    if (!stored) return 'invalid';
    if (compatibleSuccess(stored, required)) return { stored, key: row.dedup_key };
  }
  return undefined;
}

function loadStored(db: CrewDb, projectId: string, config: SelfMediaDeliveryConfig): SelfMediaDeliveryResult | undefined {
  const row = compatibleSuccessRow(db, projectId,
    { render: config.renderEnabled, wechat: config.wechatPublishEnabled });
  if (row === 'invalid') return {
    applicable: true,
    projectId,
    replayed: true,
    title: '',
    authorBlank: false,
    validationOk: false,
    previewRelPath: '',
    packageCode: 'MEDIA_DELIVERY_RECORD_INVALID',
    render: { status: 'failed', code: 'MEDIA_DELIVERY_RECORD_INVALID' },
    wechat: skippedWechat(),
  };
  return row ? asResult(projectId, row.stored, true) : undefined;
}

function loadPublishedAttempt(db: CrewDb, projectId: string): SelfMediaWechatSummary | undefined {
  const rows = db.raw.prepare(`SELECT payload_json FROM project_events
    WHERE project_id=? AND kind='self_media_delivered' ORDER BY seq DESC`)
    .all(projectId) as Array<{ payload_json: string }>;
  for (const row of rows) {
    const stored = parseStored(row.payload_json);
    if (stored?.wechat.status === 'ok') return stored.wechat;
  }
  return undefined;
}

function remember(db: CrewDb, projectId: string, stored: StoredDelivery, config: SelfMediaDeliveryConfig): SelfMediaDeliveryResult {
  const key = deliverySucceeded(stored)
    ? successDedupKey(projectId, stored)
    : `${dedupKey(projectId)}:failed:${randomUUID()}`;
  const inserted = db.emitEvent(projectId, 'self_media_delivered', stored, key);
  if (!inserted) return loadStored(db, projectId, config) ?? asResult(projectId, stored, true);
  return asResult(projectId, stored, false);
}

export function selfMediaDeliveryAttemptState(db: CrewDb, projectId: string,
  required: { render?: boolean; wechat?: boolean } = {}): {
  status: 'none' | 'failed' | 'success'; successKey?: string;
} {
  const matching = compatibleSuccessRow(db, projectId, required);
  if (matching && matching !== 'invalid') return { status: 'success', successKey: matching.key };
  const latest = db.raw.prepare(`SELECT 1 FROM project_events
    WHERE project_id=? AND kind='self_media_delivered' LIMIT 1`).get(projectId);
  return latest ? { status: 'failed' } : { status: 'none' };
}

async function ensureRepoDir(repoReal: string, parts: readonly string[]): Promise<string> {
  let cursor = repoReal;
  for (const part of parts) {
    if (!/^[A-Za-z0-9._-]+$/.test(part)) fail('MEDIA_DELIVERY_PATH');
    cursor = path.join(cursor, part);
    let info;
    try {
      info = await lstat(cursor);
    } catch (error) {
      const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined;
      if (code !== 'ENOENT') fail('MEDIA_DELIVERY_PATH');
      await mkdir(cursor, { mode: 0o700 });
      info = await lstat(cursor);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) fail('MEDIA_DELIVERY_SYMLINK');
  }
  const real = await realpath(cursor);
  const relative = path.relative(repoReal, real);
  if (relative.startsWith('..') || path.isAbsolute(relative)) fail('MEDIA_DELIVERY_ESCAPE');
  return real;
}

async function writePrivateFile(dir: string, name: string, body: string): Promise<void> {
  const dest = path.join(dir, name);
  let existing;
  try { existing = await lstat(dest); } catch { existing = undefined; }
  if (existing?.isSymbolicLink()) fail('MEDIA_DELIVERY_SYMLINK');
  const tmp = path.join(dir, `.${name}.${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, body, { mode: 0o600, flag: 'wx' });
    await chmod(tmp, 0o600);
    await rename(tmp, dest);
    await chmod(dest, 0o600);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

async function isRealFile(root: string, relativePath: string): Promise<boolean> {
  let normalized: string;
  try { normalized = normalizeAssetPath(relativePath); } catch { return false; }
  if (normalized === '.') return false;
  let rootInfo;
  try { rootInfo = await lstat(root); } catch { return false; }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return false;
  const rootReal = await realpath(root);
  const parts = normalized.split('/');
  let cursor = rootReal;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (!part) return false;
    cursor = path.join(cursor, part);
    let info;
    try { info = await lstat(cursor); } catch { return false; }
    if (info.isSymbolicLink()) return false;
    const last = index === parts.length - 1;
    if (last ? !info.isFile() : !info.isDirectory()) return false;
  }
  const fileReal = await realpath(cursor);
  const relative = path.relative(rootReal, fileReal);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

async function resolveAssetsDir(candidates: readonly string[], relativePaths: readonly string[]): Promise<string | undefined> {
  if (relativePaths.length === 0) return undefined;
  for (const dir of candidates) {
    let matched = true;
    for (const relativePath of relativePaths) {
      if (!await isRealFile(dir, relativePath)) {
        matched = false;
        break;
      }
    }
    if (matched) return dir;
  }
  return undefined;
}

async function assertRealDir(dir: string, code: string): Promise<string> {
  if (!path.isAbsolute(dir)) fail(code);
  let info;
  try { info = await lstat(dir); } catch { fail(code); }
  if (info.isSymbolicLink() || !info.isDirectory()) fail(code);
  return realpath(dir);
}

function acceptRender(projectId: string, rendered: EditPlanRenderResult): SelfMediaRenderSummary {
  const sizeBytes = finiteNumber(rendered.sizeBytes);
  const durationSec = finiteNumber(rendered.durationSec);
  const width = finiteNumber(rendered.width);
  const height = finiteNumber(rendered.height);
  const elapsedMs = finiteNumber(rendered.elapsedMs);
  if (sizeBytes === undefined || sizeBytes <= 0 || durationSec === undefined || durationSec <= 0
    || width === undefined || height === undefined || elapsedMs === undefined) {
    fail('MEDIA_RENDER_FAILED');
  }
  return {
    status: 'ok',
    relPath: videoRelPath(projectId),
    sizeBytes,
    durationSec,
    width,
    height,
    elapsedMs,
  };
}

function acceptPublished(published: PublishedWechatDraft, secrets: readonly string[]): SelfMediaWechatSummary {
  const mediaId = publicToken(published.mediaId, secrets);
  const thumbMediaId = publicToken(published.thumbMediaId, secrets);
  if (!mediaId || !thumbMediaId) fail('WECHAT_MEDIA_ID_INVALID');
  const replacedDraftIds = (published.replacedDraftIds ?? []).map((id) => publicToken(id, secrets));
  if (replacedDraftIds.some((id) => !id)) fail('WECHAT_MEDIA_ID_INVALID');
  const warnings = (published.warnings ?? [])
    .map((warning) => publicToken(warning, secrets))
    .filter((warning): warning is string => Boolean(warning));
  return {
    status: 'ok',
    mediaId,
    thumbMediaId,
    replacedDraftIds: replacedDraftIds as string[],
    ...(warnings.length ? { warnings } : {}),
  };
}

function publicTitle(value: string, secrets: readonly string[]): string {
  if (hasHostPathShape(value)) return '[路径已隐藏]';
  const text = scrub(value, secrets).replace(/[\u0000-\u001f]/g, ' ').trim();
  return safeReceiptText([...text].slice(0, 64).join(''));
}

async function readOptional(root: string, rel: string): Promise<string | undefined> {
  try {
    const file = await assertSafePath(root, rel);
    return await readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * Package a finished self-media project. A completed delivery is replayed without side
 * effects; failed attempts remain in the ledger and can be retried.
 */
export async function deliverSelfMediaProject(input: DeliverSelfMediaProjectInput): Promise<SelfMediaDeliveryResult> {
  const projectId = input.project?.id;
  if (!projectId || !PROJECT_ID.test(projectId)) fail('MEDIA_DELIVERY_PROJECT');
  const existing = loadStored(input.db, projectId, input.config);
  if (existing) return existing;
  let repoReal: string;
  try {
    if ((await lstat(input.repoRoot)).isSymbolicLink()) fail('MEDIA_DELIVERY_ROOT');
    repoReal = await realpath(input.repoRoot);
  } catch (error) {
    if (error instanceof Error && /^(?:MEDIA|WECHAT|EDL)_/.test(error.message)) throw error;
    fail('MEDIA_DELIVERY_ROOT');
  }
  const artifactsRoot = path.join(repoReal, 'workspace', projectId, 'artifacts');
  let artifactsReady = false;
  try {
    const info = await lstat(artifactsRoot);
    artifactsReady = info.isDirectory() && !info.isSymbolicLink();
  } catch { artifactsReady = false; }
  if (!artifactsReady) return notApplicable(projectId);
  const planText = await readOptional(artifactsRoot, 'video/edit-plan.json');
  const markdown = await readOptional(artifactsRoot, 'article/wechat-draft.md');
  const specText = await readOptional(artifactsRoot, 'article/publish-spec.json');
  if (planText === undefined || markdown === undefined || specText === undefined) return notApplicable(projectId);

  const secrets = secretValues(input.env, [input.repoRoot, repoReal, input.config.hostInputsDir ?? '', input.config.wechatConfigPath ?? '']);
  const relPreview = previewRelPath(projectId);
  const failedPackage = (code: string): SelfMediaDeliveryResult => remember(input.db, projectId, {
    schemaVersion: 1,
    title: '',
    authorBlank: false,
    validationOk: false,
    previewRelPath: '',
    packageCode: code,
    render: skippedRender(),
    wechat: skippedWechat(),
  }, input.config);

  let editPlan: unknown;
  let publishSpecRaw: unknown;
  try {
    editPlan = JSON.parse(planText) as unknown;
    publishSpecRaw = JSON.parse(specText) as unknown;
  } catch {
    return failedPackage('MEDIA_DELIVERY_ARTIFACT');
  }

  let packaged: PackagedSelfMedia;
  let deliveryDir: string;
  let outputsDir: string;
  try {
    deliveryDir = await ensureRepoDir(repoReal, ['workspace', projectId, 'deliveries', 'self-media']);
    outputsDir = await ensureRepoDir(repoReal, ['workspace', projectId, 'deliveries', 'self-media', 'outputs']);
    const packageInputs = input.config.hostInputsDir
      ? await assertRealDir(input.config.hostInputsDir, 'MEDIA_INBOX_ROOT').catch(async () =>
        ensureRepoDir(repoReal, ['workspace', projectId, 'deliveries', 'self-media', 'package-inputs']))
      : await ensureRepoDir(repoReal, ['workspace', projectId, 'deliveries', 'self-media', 'package-inputs']);
    packaged = packageSelfMediaArtifacts({
      editPlan,
      wechatMarkdown: markdown,
      publishSpec: publishSpecRaw,
      hostInputsDir: packageInputs,
      hostOutputsDir: outputsDir,
      image: input.config.ffmpegImage ?? PACKAGING_IMAGE,
    });
    const html = scrub(packaged.wechatHtml, secrets);
    if (secrets.some((secret) => secret.length >= 6 && html.includes(secret))) fail('WECHAT_SECRET_LEAKED');
    if (html.includes(input.repoRoot) || html.includes(repoReal)) fail('MEDIA_DELIVERY_PATH_LEAK');
    await writePrivateFile(deliveryDir, 'wechat-preview.html', html.endsWith('\n') ? html : `${html}\n`);
  } catch (error) {
    return failedPackage(publicMediaErrorCode(error));
  }

  const title = publicTitle(packaged.draftPayload.title, secrets);
  let render: SelfMediaRenderSummary = input.config.renderUnavailableCode
    ? { status: 'failed', code: input.config.renderUnavailableCode }
    : skippedRender();
  if (input.config.renderEnabled && input.config.ffmpegImage && input.config.hostInputsDir) {
    try {
      const inputsDir = await assertRealDir(input.config.hostInputsDir, 'MEDIA_INBOX_ROOT');
      if (inputsDir === outputsDir) fail('MEDIA_RENDER_PATH_ESCAPE');
      const rendered = await (input.renderImpl ?? executeEditPlanRender)({
        editPlan: packaged.editPlan,
        hostInputsDir: inputsDir,
        hostOutputsDir: outputsDir,
        mode: 'docker',
        image: input.config.ffmpegImage,
      });
      render = acceptRender(projectId, rendered);
    } catch (error) {
      render = { status: 'failed', code: publicMediaErrorCode(error) };
    }
  }

  let wechat: SelfMediaWechatSummary = loadPublishedAttempt(input.db, projectId) ?? skippedWechat();
  if (input.config.wechatPublishEnabled && wechat.status !== 'ok') {
    try {
      if (input.config.wechatConfigCode) fail(input.config.wechatConfigCode);
      const spec: WechatPublishSpec = parseWechatPublishSpec(publishSpecRaw);
      const relativePaths = [spec.coverImage.path, ...spec.bodyImages.map((slot) => slot.path)];
      const candidates = [
        path.join(repoReal, 'workspace', projectId, 'artifacts', 'article'),
        path.join(repoReal, 'workspace', projectId, 'artifacts'),
        ...(input.config.hostInputsDir ? [input.config.hostInputsDir] : []),
      ];
      const assetsDir = await resolveAssetsDir(candidates, relativePaths);
      if (!assetsDir) fail('WECHAT_ASSET_MISSING');
      if (secrets.some((secret) => secret.length >= 6 && packaged.wechatHtml.includes(secret))) fail('WECHAT_SECRET_LEAKED');
      const published = await (input.publishImpl ?? publishWechatDraft)({
        packaged,
        publishSpec: spec,
        assetsDir,
        ...(input.config.wechatConfigPath ? { configPath: input.config.wechatConfigPath } : {}),
        env: input.env ?? {},
      });
      wechat = acceptPublished(published, secrets);
    } catch (error) {
      wechat = { status: 'failed', code: publicMediaErrorCode(error) };
    }
  }

  return remember(input.db, projectId, {
    schemaVersion: 1,
    title,
    authorBlank: packaged.draftPayload.author === '',
    validationOk: packaged.wechatValidation.ok === true,
    previewRelPath: relPreview,
    render,
    wechat,
  }, input.config);
}

export function formatSelfMediaDeliveryReceipt(result: SelfMediaDeliveryResult): string {
  if (!result.applicable) return '';
  const lines = ['自媒体投递回执'];
  if (result.replayed) lines.push('本次回执来自已记录的投递，未再次渲染或发布。');
  if (result.packageCode) {
    lines.push(`排版校验：未通过（${result.packageCode}）`);
    lines.push('成片渲染：未执行');
    lines.push('公众号草稿箱：未执行');
    return lines.join('\n');
  }
  lines.push('排版校验：通过');
  lines.push(`标题：${safeReceiptText(result.title)}`);
  lines.push(result.authorBlank ? '作者：留空' : '作者：未留空');
  lines.push(`预览：${safePreviewPath(result.previewRelPath, result.projectId)}`);
  if (result.render.status === 'ok') {
    const width = result.render.width ?? 0;
    const height = result.render.height ?? 0;
    const duration = (result.render.durationSec ?? 0).toFixed(3);
    const size = result.render.sizeBytes ?? 0;
    lines.push(`成片渲染：成功，${width}x${height}，时长 ${duration} 秒，大小 ${size} 字节`);
  } else if (result.render.status === 'failed') {
    lines.push(`成片渲染：未完成（${result.render.code ?? 'MEDIA_RENDER_FAILED'}）`);
  } else {
    lines.push('成片渲染：未开启');
  }
  if (result.wechat.status === 'ok') {
    const replaced = result.wechat.replacedDraftIds?.length ?? 0;
    lines.push(`公众号草稿箱：已创建，mediaId=${safeReceiptText(result.wechat.mediaId ?? '')}，替换旧草稿 ${replaced} 篇`);
    if (result.wechat.warnings?.length) lines.push(`提示：${result.wechat.warnings.map(safeReceiptText).join('、')}`);
  } else if (result.wechat.status === 'failed') {
    const code = result.wechat.code ?? 'WECHAT_PUBLISH_FAILED';
    if (code.startsWith('WECHAT_IP_NOT_WHITELISTED:')) {
      lines.push(`公众号草稿箱：未写入（${code}）。请将该出口 IP 加入公众号后台的 IP 白名单后再发布。`);
    } else {
      lines.push(`公众号草稿箱：未写入（${code}）`);
    }
  } else {
    lines.push('公众号草稿箱：未开启');
  }
  return lines.join('\n');
}

/** Install media hooks only for a complete pinned render configuration, or WeChat publishing alone. */
export function createSelfMediaChannelHooks(env: NodeJS.ProcessEnv = process.env): SelfMediaChannelHooks {
  const config = createSelfMediaDeliveryConfigFromEnv(env);
  const mediaRequested = Boolean(env.CREWOS_MEDIA_INBOX_DIR?.trim() || env.CREWOS_MEDIA_FFMPEG_IMAGE?.trim());
  if (mediaRequested && !config.renderEnabled) return {};
  const hooks: SelfMediaChannelHooks = {};
  if (config.renderEnabled || config.wechatPublishEnabled) {
    hooks.selfMediaDelivery = Object.assign(
      (request: SelfMediaDeliveryRequest) => deliverSelfMediaProject({ ...request, config, env }),
      { renderRequired: config.renderEnabled, wechatRequired: config.wechatPublishEnabled });
  }
  if (config.renderEnabled) {
    hooks.selfMediaInbox = (request: SelfMediaInboxRequest) => {
      if (!config.hostInputsDir || !config.ffmpegImage) fail('MEDIA_INBOX_ROOT');
      return ingestInboxMediaForProject({
        ...request,
        inboxDir: config.hostInputsDir,
        probeFn: request.probeFn ?? createPinnedDockerProbeRunner(config.ffmpegImage,
          { dockerBin: env.CREWOS_DOCKER_BIN ?? 'docker', stagingRoot: path.join(request.repoRoot, 'data', 'media-probe-staging') }),
      });
    };
  }
  return hooks;
}
