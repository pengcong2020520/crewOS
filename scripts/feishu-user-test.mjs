#!/usr/bin/env node
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { chmod, mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import {
  assertExpectedIdentity, assertParentInChat, assertRequiredScopes, buildAuthorizeUrl, createMessageRequest,
  ACCESS_REFRESH_WINDOW_MS, createOAuthProof, inspectMessageResponse, parseLoopbackRedirect, tokenReadiness,
} from './feishu-user-test-core.mjs';

// Feishu's v3 token endpoint currently rejects valid S256 PKCE with 20049.
// Keep authorization-code exchange and refresh on the documented v2 endpoint.
const TOKEN_URL = 'https://open.feishu.cn/open-apis/authen/v2/oauth/token';
const USER_INFO_URL = 'https://open.feishu.cn/open-apis/authen/v1/user_info';
const MESSAGE_BASE = 'https://open.feishu.cn/open-apis';
const DEFAULT_TOKEN_FILE = join(homedir(), '.config', 'crewos', 'feishu-user-test.json');
const DEFAULT_REDIRECT = 'http://127.0.0.1:8765/callback';
const HELP = `Usage: node scripts/feishu-user-test.mjs <login|status|whoami|send|reply|logout> [options]

login                Print a one-time OAuth URL and wait on a local callback.
status               Show token readiness without printing credentials.
whoami               Verify the authorized test user against the expected union ID.
send --text TEXT      Send text to the one allowlisted test group.
send --text-file PATH Send text from a local UTF-8 file.
reply --parent-id ID --text TEXT        Reply inside the project thread.
reply --parent-id ID --text-file PATH   Reply from a UTF-8 file.
logout               Delete the local test token file.

Required environment: CREWOS_FEISHU_TEST_APP_ID, CREWOS_FEISHU_TEST_OWNER_UNION_ID,
CREWOS_FEISHU_TEST_CHAT_ID for sending, and CREWOS_FEISHU_TEST_APP_SECRET for login/refresh.
Optional: CREWOS_FEISHU_TEST_REDIRECT_URI, CREWOS_FEISHU_TEST_TOKEN_FILE.\n`;

function env(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`TEST_ENV_MISSING:${name}`);
  return value;
}

function tokenFilePath() {
  const path = process.env.CREWOS_FEISHU_TEST_TOKEN_FILE || DEFAULT_TOKEN_FILE;
  if (!isAbsolute(path)) throw new Error('TEST_TOKEN_FILE_MUST_BE_ABSOLUTE');
  return path;
}

function parseOptions(args, allowed) {
  const result = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    if (!allowed.includes(key) || i + 1 >= args.length || result[key]) throw new Error('TEST_ARGUMENT_INVALID');
    result[key] = args[i + 1];
  }
  return result;
}

async function readTokenFile() {
  const path = tokenFilePath();
  let info;
  try { info = await stat(path); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('TEST_TOKEN_FILE_UNREADABLE');
  }
  if (!info.isFile() || (info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid())) {
    throw new Error('TEST_TOKEN_FILE_PERMISSIONS');
  }
  try {
    const data = JSON.parse(await readFile(path, 'utf8'));
    if (data.version !== 1 || typeof data.accessToken !== 'string' || typeof data.expiresAt !== 'number') {
      throw new Error('TEST_TOKEN_FILE_INVALID');
    }
    return data;
  } catch (error) {
    if (error.message === 'TEST_TOKEN_FILE_INVALID') throw error;
    throw new Error('TEST_TOKEN_FILE_INVALID');
  }
}

async function writeTokenFile(data) {
  const path = tokenFilePath();
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const directoryInfo = await stat(directory);
  if ((directoryInfo.mode & 0o022) !== 0) throw new Error('TEST_TOKEN_DIRECTORY_PERMISSIONS');
  const temporary = `${path}.${process.pid}.tmp`;
  const file = await open(temporary, 'wx', 0o600);
  try {
    await file.writeFile(JSON.stringify(data));
    await file.sync();
  } finally { await file.close(); }
  await chmod(temporary, 0o600);
  try { await rename(temporary, path); } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

async function requestJson(url, options) {
  const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(20_000) });
  let payload;
  try { payload = await response.json(); } catch { throw new Error('TEST_API_RESPONSE_INVALID'); }
  if (!response.ok || payload?.code !== 0) {
    const code = Number.isInteger(payload?.code) ? payload.code : response.status;
    throw new Error(`TEST_API_REJECTED:${code}`);
  }
  return payload;
}

async function exchangeToken(params) {
  const payload = await requestJson(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(params),
  });
  if (!payload.access_token || !payload.refresh_token || !Number.isFinite(payload.expires_in)) {
    throw new Error('TEST_TOKEN_RESPONSE_INCOMPLETE');
  }
  assertRequiredScopes(payload.scope);
  return payload;
}

async function userInfo(accessToken) {
  const payload = await requestJson(USER_INFO_URL, {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  return assertExpectedIdentity(payload.data, env('CREWOS_FEISHU_TEST_OWNER_UNION_ID'));
}

function tokenRecord(payload, appId, identity) {
  return {
    version: 1,
    appId,
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token,
    expiresAt: Date.now() + payload.expires_in * 1000,
    refreshExpiresAt: payload.refresh_token_expires_in
      ? Date.now() + payload.refresh_token_expires_in * 1000 : null,
    scope: payload.scope,
    unionId: identity.unionId,
    tenantKey: identity.tenantKey ?? null,
  };
}

async function withRefreshLock(fn) {
  const lock = `${tokenFilePath()}.lock`;
  let handle;
  try { handle = await open(lock, 'wx', 0o600); } catch { throw new Error('TEST_TOKEN_REFRESH_BUSY'); }
  try { return await fn(); } finally {
    await handle.close();
    await unlink(lock).catch(() => {});
  }
}

async function validToken() {
  const appId = env('CREWOS_FEISHU_TEST_APP_ID');
  const readMatchingToken = async () => {
    const stored = await readTokenFile();
    if (!stored) throw new Error('TEST_LOGIN_REQUIRED');
    if (stored.appId !== appId) throw new Error('TEST_TOKEN_APP_MISMATCH');
    assertRequiredScopes(stored.scope);
    if (stored.unionId !== env('CREWOS_FEISHU_TEST_OWNER_UNION_ID')) throw new Error('TEST_OWNER_MISMATCH');
    return stored;
  };
  let stored = await readMatchingToken();
  if (stored.accessToken && stored.expiresAt > Date.now() + ACCESS_REFRESH_WINDOW_MS) return stored.accessToken;
  return withRefreshLock(async () => {
    stored = await readMatchingToken();
    if (stored.accessToken && stored.expiresAt > Date.now() + ACCESS_REFRESH_WINDOW_MS) return stored.accessToken;
    if (!stored.refreshToken || (stored.refreshExpiresAt != null && stored.refreshExpiresAt <= Date.now())) {
      throw new Error('TEST_LOGIN_REQUIRED');
    }
    const payload = await exchangeToken({
      grant_type: 'refresh_token',
      client_id: appId,
      client_secret: env('CREWOS_FEISHU_TEST_APP_SECRET'),
      refresh_token: stored.refreshToken,
    });
    // The old refresh token is now spent; persist its replacement before any
    // extra network read so a transient user-info failure cannot strand it.
    await writeTokenFile(tokenRecord(payload, appId,
      { unionId: stored.unionId, tenantKey: stored.tenantKey }));
    await userInfo(payload.access_token);
    return payload.access_token;
  });
}

async function login() {
  const oauthWaitMs = 30 * 60 * 1000;
  const appId = env('CREWOS_FEISHU_TEST_APP_ID');
  const appSecret = env('CREWOS_FEISHU_TEST_APP_SECRET');
  env('CREWOS_FEISHU_TEST_OWNER_UNION_ID');
  const redirectUri = process.env.CREWOS_FEISHU_TEST_REDIRECT_URI || DEFAULT_REDIRECT;
  const redirect = parseLoopbackRedirect(redirectUri);
  const proof = createOAuthProof();
  const server = createServer();
  const codePromise = new Promise((resolve, reject) => {
    server.on('request', (request, response) => {
      const callback = new URL(request.url, redirectUri);
      if (callback.pathname !== redirect.pathname || callback.searchParams.get('state') !== proof.state) {
        response.writeHead(403).end('Authorization state rejected.');
        return;
      }
      const code = callback.searchParams.get('code');
      if (!code) {
        response.writeHead(400).end('Authorization was not granted.');
        reject(new Error('TEST_OAUTH_DENIED'));
        return;
      }
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('Authorization received. You may close this tab.');
      resolve(code);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(Number(redirect.port), '127.0.0.1', resolve);
  });
  try {
    console.log(JSON.stringify({ authorizationUrl: buildAuthorizeUrl({
      appId, redirectUri, state: proof.state, challenge: proof.challenge,
    }), expiresInSeconds: oauthWaitMs / 1000 }));
    let timeoutId;
    let code;
    try {
      code = await Promise.race([
        codePromise,
        new Promise((_, reject) => { timeoutId = setTimeout(() => reject(new Error('TEST_OAUTH_TIMEOUT')), oauthWaitMs); }),
      ]);
    } finally { clearTimeout(timeoutId); }
    const payload = await exchangeToken({
      grant_type: 'authorization_code', client_id: appId, client_secret: appSecret,
      code, redirect_uri: redirectUri, code_verifier: proof.verifier,
    });
    const identity = await userInfo(payload.access_token);
    await writeTokenFile(tokenRecord(payload, appId, identity));
    console.log(JSON.stringify({ authenticated: true, expectedOwnerVerified: true,
      scopes: payload.scope.split(/\s+/).filter(Boolean) }));
  } finally {
    // Browsers may retain the callback connection after the response is sent.
    // Close it so a completed login does not keep this CLI process alive.
    server.closeAllConnections();
    server.close();
  }
}

async function send(command, args) {
  const options = parseOptions(args, command === 'reply'
    ? ['--parent-id', '--text', '--text-file'] : ['--text', '--text-file']);
  if (Boolean(options['--text']) === Boolean(options['--text-file'])) throw new Error('TEST_TEXT_REQUIRED');
  const text = options['--text-file'] ? await readFile(options['--text-file'], 'utf8') : options['--text'];
  const chatId = env('CREWOS_FEISHU_TEST_CHAT_ID');
  const request = createMessageRequest({
    chatId, allowedChatId: chatId, text,
    ...(command === 'reply' ? { parentId: options['--parent-id'] } : {}),
  });
  if (command === 'reply' && !options['--parent-id']) throw new Error('TEST_PARENT_ID_REQUIRED');
  const accessToken = await validToken();
  await userInfo(accessToken);
  if (command === 'reply') {
    const parent = await requestJson(`${MESSAGE_BASE}/im/v1/messages/${options['--parent-id']}`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    assertParentInChat(parent, options['--parent-id'], chatId);
  }
  const payload = await requestJson(`${MESSAGE_BASE}${request.path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(request.body),
  });
  const receipt = inspectMessageResponse(payload, chatId);
  console.log(JSON.stringify({ ...receipt, identityPreflightPassed: true }));
  if (!receipt.senderVerified) process.exitCode = 2;
}

async function run() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help' || command === 'help') { process.stdout.write(HELP); return; }
  if (command === 'login') { if (args.length) throw new Error('TEST_ARGUMENT_INVALID'); await login(); return; }
  if (command === 'send' || command === 'reply') { await send(command, args); return; }
  if (command === 'whoami') {
    if (args.length) throw new Error('TEST_ARGUMENT_INVALID');
    await userInfo(await validToken());
    console.log(JSON.stringify({ expectedOwnerVerified: true }));
    return;
  }
  if (command === 'status') {
    if (args.length) throw new Error('TEST_ARGUMENT_INVALID');
    const stored = await readTokenFile();
    console.log(JSON.stringify(tokenReadiness(stored, {
      appId: process.env.CREWOS_FEISHU_TEST_APP_ID?.trim(),
      ownerUnionId: process.env.CREWOS_FEISHU_TEST_OWNER_UNION_ID?.trim(),
      hasSecret: Boolean(process.env.CREWOS_FEISHU_TEST_APP_SECRET?.trim()),
    })));
    return;
  }
  if (command === 'logout') {
    if (args.length) throw new Error('TEST_ARGUMENT_INVALID');
    await readTokenFile();
    await unlink(tokenFilePath()).catch(error => { if (error.code !== 'ENOENT') throw error; });
    console.log(JSON.stringify({ authenticated: false }));
    return;
  }
  throw new Error('TEST_COMMAND_INVALID');
}

run().catch(error => {
  console.error(JSON.stringify({ error: /^TEST_[A-Z_]+(?::[A-Za-z0-9_,]+)?$/.test(error?.message)
    ? error.message : 'TEST_OPERATION_FAILED' }));
  process.exitCode = 1;
});
