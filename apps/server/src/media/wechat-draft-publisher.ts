import { openAsBlob } from 'node:fs';
import { lstat, open, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { isLocalLoopbackOrHostUrl } from '../../../../packages/protocol/src/model-manifest.js';
import {
  parseWechatPublishSpec,
  type PackagedSelfMedia,
  type WechatDraftPayload,
  type WechatPublishSpec,
} from './self-media-packager.js';
import { normalizeAssetPath } from './wechat-renderer.js';

const DEFAULT_API_BASE = 'https://api.weixin.qq.com';
const DEFAULT_CONFIG_PATH = path.join(homedir(), '.wechat', 'config');
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_CONFIG_BYTES = 16 * 1024;
const DRAFT_PAGE_SIZE = 20;
const DRAFT_PAGE_CAP = 5;
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

export interface WechatCredentials {
  appId: string;
  appSecret: string;
}

export interface ResolveWechatCredentialsOptions {
  env?: NodeJS.ProcessEnv;
  configPath?: string;
}

export interface PublishWechatDraftInput {
  packaged: PackagedSelfMedia;
  publishSpec: WechatPublishSpec | unknown;
  assetsDir: string;
  credentials?: WechatCredentials;
  env?: NodeJS.ProcessEnv;
  configPath?: string;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface PublishedWechatDraft {
  mediaId: string;
  thumbMediaId: string;
  uploadedBodyImages: Record<string, string>;
  replacedDraftIds: string[];
  warnings: string[];
  title: string;
  replacePolicy: WechatDraftPayload['replacePolicy'];
}

interface WechatRecord {
  [key: string]: unknown;
}

function fail(code: string): never {
  throw new Error(code);
}

function isRecord(value: unknown): value is WechatRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function credentialToken(value: string | undefined): string {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (text.length === 0 || text.length > 256 || /[\s\u0000-\u001f]/.test(text)) return '';
  return text;
}

function parseConfigText(text: string): { appId: string; appSecret: string } {
  const found = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const stripped = /^export\s+/.test(line) ? line.replace(/^export\s+/, '') : line;
    const eq = stripped.indexOf('=');
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    if (key !== 'WECHAT_APPID' && key !== 'WECHAT_APPSECRET') continue;
    let value = stripped.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"') && value.length >= 2)
      || (value.startsWith('\'') && value.endsWith('\'') && value.length >= 2)) {
      value = value.slice(1, -1);
    }
    const token = credentialToken(value);
    if (token) found.set(key, token);
  }
  return { appId: found.get('WECHAT_APPID') ?? '', appSecret: found.get('WECHAT_APPSECRET') ?? '' };
}

async function readConfigFile(configPath: string, explicit: boolean): Promise<{ appId: string; appSecret: string }> {
  let info;
  try {
    info = await lstat(configPath);
  } catch {
    if (explicit) fail('WECHAT_CREDENTIALS_MISSING');
    return { appId: '', appSecret: '' };
  }
  if (info.isSymbolicLink()) {
    if (explicit) fail('WECHAT_CONFIG_SYMLINK');
    return { appId: '', appSecret: '' };
  }
  if (!info.isFile() || info.size > MAX_CONFIG_BYTES) {
    if (explicit) fail('WECHAT_CREDENTIALS_MISSING');
    return { appId: '', appSecret: '' };
  }
  try {
    return parseConfigText(await readFile(configPath, 'utf8'));
  } catch {
    if (explicit) fail('WECHAT_CREDENTIALS_MISSING');
    return { appId: '', appSecret: '' };
  }
}

function configLocation(options: ResolveWechatCredentialsOptions, env: NodeJS.ProcessEnv): { configPath: string; explicit: boolean } {
  if (options.configPath !== undefined) return { configPath: options.configPath, explicit: true };
  const override = env.CREWOS_WECHAT_CONFIG_PATH;
  if (typeof override === 'string' && override.trim() !== '') return { configPath: override.trim(), explicit: true };
  return { configPath: DEFAULT_CONFIG_PATH, explicit: false };
}

/** Env wins per key. An explicit config path must be a regular file, never a symlink. */
export async function resolveWechatCredentials(options: ResolveWechatCredentialsOptions = {}): Promise<WechatCredentials> {
  const env = options.env ?? process.env;
  const fromEnv = {
    appId: credentialToken(env.WECHAT_APPID),
    appSecret: credentialToken(env.WECHAT_APPSECRET),
  };
  const location = configLocation(options, env);
  const file = fromEnv.appId && fromEnv.appSecret
    ? { appId: '', appSecret: '' }
    : await readConfigFile(location.configPath, location.explicit);
  const appId = fromEnv.appId || file.appId;
  const appSecret = fromEnv.appSecret || file.appSecret;
  if (!appId || !appSecret) fail('WECHAT_CREDENTIALS_MISSING');
  return { appId, appSecret };
}

function assertApiBase(apiBaseUrl: string): string {
  if (typeof apiBaseUrl !== 'string' || apiBaseUrl.trim() === '') fail('WECHAT_API_BASE_INVALID');
  let url: URL;
  try {
    url = new URL(apiBaseUrl);
  } catch {
    fail('WECHAT_API_BASE_INVALID');
  }
  if (url.username || url.password || url.search || url.hash) fail('WECHAT_API_BASE_INVALID');
  if (url.pathname !== '/' && url.pathname !== '') fail('WECHAT_API_BASE_INVALID');
  const https = url.protocol === 'https:';
  const loopback = url.protocol === 'http:' && isLocalLoopbackOrHostUrl(url.toString());
  if (!https && !loopback) fail('WECHAT_API_BASE_INVALID');
  return url.origin;
}

function publicIp(value: string): string | undefined {
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(value)) {
    const parts = value.split('.').map((part) => Number(part));
    if (parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)) return value;
    return undefined;
  }
  if (/^[0-9a-fA-F:]{2,64}$/.test(value) && value.includes(':') && !value.includes(':::') ) return value;
  return undefined;
}

function throwIfWechatError(payload: WechatRecord): void {
  const errmsg = typeof payload.errmsg === 'string' ? payload.errmsg : '';
  const matched = /invalid ip\s+([^\s,;]+)(?:\s+ipv6\s+[^\s,;]+)?\s*,?\s*not in whitelist/i.exec(errmsg);
  const ip = matched?.[1] ? publicIp(matched[1]) : undefined;
  if (payload.errcode === 40164 || ip || /invalid ip\b[\s\S]*\bnot in whitelist/i.test(errmsg)) {
    fail(ip ? `WECHAT_IP_NOT_WHITELISTED:${ip}` : 'WECHAT_IP_NOT_WHITELISTED');
  }
  if (typeof payload.errcode === 'number' && Number.isFinite(payload.errcode) && payload.errcode !== 0) {
    fail(`WECHAT_API_${payload.errcode}`);
  }
}

function asWechatRecord(value: unknown): WechatRecord {
  if (!isRecord(value)) fail('WECHAT_API_INVALID');
  throwIfWechatError(value);
  return value;
}

function endpoint(base: string, pathname: string, query: Record<string, string>): string {
  const url = new URL(pathname, `${base}/`);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return url.toString();
}

function containsSecret(text: string, secrets: readonly string[]): boolean {
  return secrets.some((secret) => secret.length >= 6 && text.includes(secret));
}

function assertPublicResult(value: unknown, secrets: readonly string[]): void {
  const text = JSON.stringify(value) ?? '';
  if (containsSecret(text, secrets)) fail('WECHAT_SECRET_LEAKED');
}

async function assertRealDirectory(dir: string): Promise<string> {
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || /[\0\r\n]/.test(dir)) fail('WECHAT_ASSET_ESCAPE');
  if (dir.split(path.sep).includes('..')) fail('WECHAT_ASSET_ESCAPE');
  const resolved = path.resolve(dir);
  let info;
  try {
    info = await lstat(resolved);
  } catch {
    fail('WECHAT_ASSET_MISSING');
  }
  if (info.isSymbolicLink()) fail('WECHAT_ASSET_SYMLINK');
  if (!info.isDirectory()) fail('WECHAT_ASSET_MISSING');
  return resolved;
}

function imageMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  return 'image/jpeg';
}

function imageExtension(relativePath: string): string {
  const extension = path.posix.extname(relativePath).toLowerCase();
  if (!IMAGE_EXTENSIONS.has(extension)) fail('WECHAT_ASSET_TYPE');
  return extension;
}

function magicMatches(extension: string, header: Buffer): boolean {
  if (header.length < 12) return false;
  if (extension === '.png') {
    return header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (extension === '.jpg' || extension === '.jpeg') return header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
  return header.subarray(0, 4).toString('ascii') === 'RIFF' && header.subarray(8, 12).toString('ascii') === 'WEBP';
}

async function resolveAssetFile(assetsDir: string, relativePath: string): Promise<string> {
  const relative = normalizeAssetPath(relativePath);
  if (relative === '.') fail('WECHAT_ASSET_ESCAPE');
  const extension = imageExtension(relative);
  let current = assetsDir;
  for (const part of relative.split('/')) {
    current = path.resolve(current, part);
    const inside = path.relative(assetsDir, current);
    if (inside.startsWith('..') || path.isAbsolute(inside)) fail('WECHAT_ASSET_ESCAPE');
    let info;
    try {
      info = await lstat(current);
    } catch {
      fail('WECHAT_ASSET_MISSING');
    }
    if (info.isSymbolicLink()) fail('WECHAT_ASSET_SYMLINK');
  }
  const info = await lstat(current);
  if (!info.isFile()) fail('WECHAT_ASSET_MISSING');
  if (info.size <= 0 || info.size > MAX_IMAGE_BYTES) fail(info.size > MAX_IMAGE_BYTES ? 'WECHAT_ASSET_TOO_LARGE' : 'WECHAT_ASSET_MISSING');
  const realAssets = await realpath(assetsDir);
  const realFile = await realpath(current);
  const escaped = path.relative(realAssets, realFile);
  if (escaped.startsWith('..') || path.isAbsolute(escaped)) fail('WECHAT_ASSET_ESCAPE');
  const handle = await open(current, 'r');
  try {
    const header = Buffer.alloc(16);
    await handle.read(header, 0, 16, 0);
    if (!magicMatches(extension, header)) fail('WECHAT_ASSET_TYPE');
  } finally {
    await handle.close();
  }
  return current;
}

function localImageSrcs(html: string): string[] {
  const found: string[] = [];
  for (const match of html.matchAll(/<img\b[^>]*>/gi)) {
    const tag = match[0] ?? '';
    const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const src = (srcMatch?.[1] ?? srcMatch?.[2] ?? '').trim();
    if (src === '' || /^https?:\/\//i.test(src)) continue;
    found.push(src);
  }
  return found;
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function rewriteBodyImages(html: string, mapping: ReadonlyMap<string, string>): string {
  return html.replace(/<img\b[^>]*>/gi, (tag) => tag.replace(
    /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i,
    (full, doubleQuoted: string | undefined, singleQuoted: string | undefined) => {
      const src = (doubleQuoted ?? singleQuoted ?? '').trim();
      const next = mapping.get(src);
      if (!next) return full;
      const quote = doubleQuoted !== undefined ? '"' : '\'';
      return `src=${quote}${escapeAttribute(next)}${quote}`;
    },
  ));
}

function safeMediaId(value: string): string {
  return /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : 'invalid';
}

function cdnUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2_048) fail('WECHAT_UPLOAD_FAILED');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    fail('WECHAT_UPLOAD_FAILED');
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) fail('WECHAT_UPLOAD_FAILED');
  return url.toString();
}

function alignPackaged(packaged: PackagedSelfMedia, spec: WechatPublishSpec): WechatDraftPayload {
  if (packaged.draftPayload.author !== '' || spec.author !== '') fail('WECHAT_AUTHOR_INVALID');
  if (packaged.wechatValidation.ok !== true) fail('WECHAT_ARTICLE_INVALID');
  if (packaged.draftPayload.title !== spec.title || packaged.draftPayload.digest !== spec.digest) fail('WECHAT_SPEC_MISMATCH');
  if (packaged.draftPayload.content !== packaged.wechatHtml || packaged.draftPayload.content.trim() === '') fail('WECHAT_ARTICLE_INVALID');
  const expected = spec.replaceExistingByTitle ? 'create_then_delete_old_same_title' : 'create_only';
  if (packaged.draftPayload.replacePolicy !== expected) fail('WECHAT_SPEC_MISMATCH');
  return packaged.draftPayload;
}

export async function publishWechatDraft(input: PublishWechatDraftInput): Promise<PublishedWechatDraft> {
  const secrets: string[] = [];
  try {
    const spec = parseWechatPublishSpec(input.publishSpec);
    const draft = alignPackaged(input.packaged, spec);
    const apiBase = assertApiBase(input.apiBaseUrl ?? DEFAULT_API_BASE);
    const timeoutMs = input.timeoutMs ?? 30_000;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) fail('WECHAT_TIMEOUT');
    const assetsDir = await assertRealDirectory(input.assetsDir);
    const localSrcs = localImageSrcs(draft.content);
    const declared = spec.bodyImages.map((slot) => slot.path);
    for (const src of localSrcs) {
      if (!declared.includes(src)) fail('WECHAT_BODY_IMAGE_UNDECLARED');
    }
    const coverPath = await resolveAssetFile(assetsDir, spec.coverImage.path);
    const bodyFiles = new Map<string, string>();
    for (const relativePath of declared) {
      bodyFiles.set(relativePath, await resolveAssetFile(assetsDir, relativePath));
    }

    const credentials = input.credentials ?? await resolveWechatCredentials({ env: input.env, configPath: input.configPath });
    secrets.push(credentials.appId, credentials.appSecret);
    const fetchImpl = input.fetchImpl ?? fetch;
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (input.signal) signals.push(input.signal);
    const signal = AbortSignal.any(signals);

    const requestJson = async (url: string, init: RequestInit): Promise<WechatRecord> => {
      let response: Response;
      try {
        response = await fetchImpl(url, { ...init, signal, redirect: 'error' });
      } catch {
        fail('WECHAT_NETWORK_FAILED');
      }
      let text = '';
      try {
        text = await response.text();
      } catch {
        fail('WECHAT_NETWORK_FAILED');
      }
      if (text.length > 2_000_000) fail('WECHAT_API_INVALID');
      if (containsSecret(text, secrets)) fail('WECHAT_SECRET_LEAKED');
      let parsed: unknown;
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        fail('WECHAT_API_INVALID');
      }
      return asWechatRecord(parsed);
    };

    const tokenPayload = await requestJson(
      endpoint(apiBase, '/cgi-bin/token', {
        grant_type: 'client_credential',
        appid: credentials.appId,
        secret: credentials.appSecret,
      }),
      { method: 'GET' },
    );
    const accessToken = typeof tokenPayload.access_token === 'string' ? tokenPayload.access_token.trim() : '';
    if (accessToken.length === 0 || /[\s\u0000-\u001f]/.test(accessToken)) fail('WECHAT_TOKEN_FAILED');
    secrets.push(accessToken);

    const postJson = async (pathname: string, body: unknown): Promise<WechatRecord> => requestJson(
      endpoint(apiBase, pathname, { access_token: accessToken }),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(body),
      },
    );

    const postMedia = async (pathname: string, query: Record<string, string>, filePath: string): Promise<WechatRecord> => {
      const blob = await openAsBlob(filePath, { type: imageMimeType(filePath) });
      const form = new FormData();
      form.append('media', blob, path.basename(filePath));
      return requestJson(endpoint(apiBase, pathname, { access_token: accessToken, ...query }), { method: 'POST', body: form });
    };

    const oldIds: string[] = [];
    const seen = new Set<string>();
    for (let page = 0; page < DRAFT_PAGE_CAP; page += 1) {
      const payload = await postJson('/cgi-bin/draft/batchget', { offset: page * DRAFT_PAGE_SIZE, count: DRAFT_PAGE_SIZE, no_content: 1 });
      const items = Array.isArray(payload.item) ? payload.item : [];
      for (const item of items) {
        if (!isRecord(item) || typeof item.media_id !== 'string') continue;
        const content = isRecord(item.content) ? item.content : undefined;
        const news = content && Array.isArray(content.news_item) ? content.news_item : [];
        const first = isRecord(news[0]) ? news[0] : undefined;
        if (first?.title !== draft.title || seen.has(item.media_id)) continue;
        seen.add(item.media_id);
        oldIds.push(item.media_id);
      }
      const itemCount = typeof payload.item_count === 'number' ? payload.item_count : items.length;
      if (itemCount < DRAFT_PAGE_SIZE) break;
    }

    const uploaded = new Map<string, string>();
    for (const [relativePath, filePath] of bodyFiles) {
      const uploadedImage = await postMedia('/cgi-bin/media/uploadimg', {}, filePath);
      const url = cdnUrl(uploadedImage.url);
      if (containsSecret(url, secrets)) fail('WECHAT_SECRET_LEAKED');
      uploaded.set(relativePath, url);
    }
    const rewritten = rewriteBodyImages(draft.content, uploaded);
    for (const src of localImageSrcs(rewritten)) {
      if (uploaded.has(src) || declared.includes(src)) fail('WECHAT_BODY_IMAGE_UNMAPPED');
    }

    const cover = await postMedia('/cgi-bin/material/add_material', { type: 'image' }, coverPath);
    const thumbMediaId = typeof cover.media_id === 'string' ? cover.media_id.trim() : '';
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(thumbMediaId)) fail('WECHAT_COVER_FAILED');

    const created = await postJson('/cgi-bin/draft/add', {
      articles: [{
        title: draft.title,
        author: '',
        digest: draft.digest,
        content: rewritten,
        thumb_media_id: thumbMediaId,
        need_open_comment: 0,
        only_fans_can_comment: 0,
      }],
    });
    const mediaId = typeof created.media_id === 'string' ? created.media_id.trim() : '';
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(mediaId)) fail('WECHAT_DRAFT_FAILED');

    const replacedDraftIds: string[] = [];
    const warnings: string[] = [];
    if (draft.replacePolicy === 'create_then_delete_old_same_title') {
      for (const oldId of oldIds) {
        if (oldId === mediaId) continue;
        try {
          await postJson('/cgi-bin/draft/delete', { media_id: oldId });
          replacedDraftIds.push(oldId);
        } catch (error) {
          const message = error instanceof Error ? error.message : '';
          if (containsSecret(message, secrets)) fail('WECHAT_SECRET_LEAKED');
          if (message.startsWith('WECHAT_IP_NOT_WHITELISTED') || message === 'WECHAT_SECRET_LEAKED') throw error;
          warnings.push(`WECHAT_DRAFT_DELETE_FAILED:${safeMediaId(oldId)}`);
        }
      }
    }

    const result: PublishedWechatDraft = {
      mediaId,
      thumbMediaId,
      uploadedBodyImages: Object.fromEntries(uploaded),
      replacedDraftIds,
      warnings,
      title: draft.title,
      replacePolicy: draft.replacePolicy,
    };
    assertPublicResult(result, secrets);
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'WECHAT_FAILED';
    if (containsSecret(message, secrets)) fail('WECHAT_SECRET_LEAKED');
    if (error instanceof Error && message.startsWith('WECHAT_')) throw error;
    fail('WECHAT_FAILED');
  }
}
