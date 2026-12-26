import { createHash, randomBytes } from 'node:crypto';

export const REQUIRED_SCOPES = Object.freeze([
  'im:message',
  'im:message.send_as_user',
  'im:message.group_msg:get_as_user',
  'offline_access',
]);

export function createOAuthProof() {
  const state = randomBytes(24).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { state, verifier, challenge };
}

export function parseLoopbackRedirect(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('TEST_REDIRECT_INVALID'); }
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname)
    || !url.port || url.pathname !== '/callback' || url.search || url.hash) {
    throw new Error('TEST_REDIRECT_INVALID');
  }
  return url;
}

export function buildAuthorizeUrl({ appId, redirectUri, state, challenge }) {
  if (!/^cli_[A-Za-z0-9]+$/.test(appId ?? '')) throw new Error('TEST_APP_ID_INVALID');
  parseLoopbackRedirect(redirectUri);
  if (!state || !challenge) throw new Error('TEST_OAUTH_PROOF_MISSING');
  const url = new URL('https://accounts.feishu.cn/open-apis/authen/v1/authorize');
  url.searchParams.set('client_id', appId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', REQUIRED_SCOPES.join(' '));
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

export function assertRequiredScopes(scope) {
  const granted = new Set(String(scope ?? '').split(/\s+/).filter(Boolean));
  const missing = REQUIRED_SCOPES.filter(item => !granted.has(item));
  if (missing.length) throw new Error(`TEST_SCOPE_MISSING:${missing.join(',')}`);
}

export const ACCESS_REFRESH_WINDOW_MS = 120_000;

export function tokenReadiness(stored, { appId, ownerUnionId, hasSecret, now = Date.now() }) {
  let scopesReady = false;
  if (stored) {
    try { assertRequiredScopes(stored.scope); scopesReady = true; } catch { /* report missing scopes below */ }
  }
  const hasRefresh = Boolean(stored?.refreshToken);
  let state;
  if (!stored) state = 'login_required';
  else if (!appId || !ownerUnionId) state = 'configuration_missing';
  else if (stored.appId !== appId) state = 'app_mismatch';
  else if (stored.unionId !== ownerUnionId) state = 'owner_mismatch';
  else if (!scopesReady) state = 'scopes_missing';
  else if (stored.accessToken && stored.expiresAt > now + ACCESS_REFRESH_WINDOW_MS) state = 'ready';
  else if (!hasRefresh || (stored.refreshExpiresAt != null && stored.refreshExpiresAt <= now)) state = 'login_required';
  else state = hasSecret ? 'refresh_required' : 'configuration_missing';
  return { state, authenticated: state === 'ready', expiresAt: stored?.expiresAt ?? null,
    refreshExpiresAt: stored?.refreshExpiresAt ?? null, hasRefresh, scopesReady };
}

export function assertExpectedIdentity(userInfo, expectedUnionId) {
  if (!/^on_[A-Za-z0-9_-]+$/.test(expectedUnionId ?? '')) throw new Error('TEST_EXPECTED_OWNER_MISSING');
  if (!userInfo || userInfo.union_id !== expectedUnionId) throw new Error('TEST_OWNER_MISMATCH');
  return { unionId: userInfo.union_id, tenantKey: userInfo.tenant_key };
}

export function assertAllowedChat(chatId, allowedChatId) {
  if (!/^oc_[A-Za-z0-9]+$/.test(chatId ?? '') || chatId !== allowedChatId) {
    throw new Error('TEST_CHAT_FORBIDDEN');
  }
}

export function createMessageRequest({ chatId, allowedChatId, text, parentId }) {
  assertAllowedChat(chatId, allowedChatId);
  if (typeof text !== 'string' || !text.trim() || text.length > 5000) throw new Error('TEST_TEXT_INVALID');
  const content = JSON.stringify({ text });
  if (parentId === undefined) {
    return {
      path: '/im/v1/messages?receive_id_type=chat_id',
      body: { receive_id: chatId, msg_type: 'text', content },
    };
  }
  if (!/^om_[A-Za-z0-9]+$/.test(parentId)) throw new Error('TEST_PARENT_ID_INVALID');
  return {
    path: `/im/v1/messages/${parentId}/reply`,
    body: { msg_type: 'text', content, reply_in_thread: true },
  };
}

export function inspectMessageResponse(response, chatId) {
  if (!response || response.code !== 0 || !response.data?.message_id) {
    throw new Error(`TEST_MESSAGE_REJECTED:${Number.isInteger(response?.code) ? response.code : 'unknown'}`);
  }
  if (response.data.chat_id && response.data.chat_id !== chatId) throw new Error('TEST_RESPONSE_CHAT_MISMATCH');
  const senderType = response.data.sender?.sender_type ?? 'unreported';
  return {
    messageId: response.data.message_id,
    chatId: response.data.chat_id ?? chatId,
    senderType,
    senderVerified: senderType === 'user',
    parentId: response.data.parent_id ?? null,
    rootId: response.data.root_id ?? null,
  };
}

export function assertParentInChat(response, parentId, chatId) {
  const parent = response?.data?.items?.find(item => item.message_id === parentId);
  if (response?.code !== 0 || !parent || parent.deleted || parent.chat_id !== chatId) {
    throw new Error('TEST_PARENT_CHAT_MISMATCH');
  }
}
