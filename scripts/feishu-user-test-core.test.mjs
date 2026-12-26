import test from 'node:test';
import assert from 'node:assert/strict';
import {
  REQUIRED_SCOPES, assertAllowedChat, assertExpectedIdentity, assertParentInChat, assertRequiredScopes,
  buildAuthorizeUrl, createMessageRequest, createOAuthProof, inspectMessageResponse,
  parseLoopbackRedirect, tokenReadiness,
} from './feishu-user-test-core.mjs';

const chatId = `oc_${'a'.repeat(32)}`;
const owner = `on_${'b'.repeat(32)}`;

test('OAuth request is loopback-only, uses PKCE and asks for user-send and refresh scopes', () => {
  const proof = createOAuthProof();
  const redirectUri = 'http://localhost:8765/callback';
  const url = new URL(buildAuthorizeUrl({ appId: 'cli_test123', redirectUri,
    state: proof.state, challenge: proof.challenge }));
  assert.equal(url.hostname, 'accounts.feishu.cn');
  assert.equal(url.searchParams.get('redirect_uri'), redirectUri);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.deepEqual(url.searchParams.get('scope').split(' '), REQUIRED_SCOPES);
  assert.ok(proof.verifier.length >= 43);
  assert.throws(() => parseLoopbackRedirect('https://example.com/callback'), /TEST_REDIRECT_INVALID/);
  assert.throws(() => parseLoopbackRedirect('http://localhost:8765/other'), /TEST_REDIRECT_INVALID/);
});

test('granted scope and actual user must match the test owner before sending', () => {
  assertRequiredScopes(REQUIRED_SCOPES.join(' '));
  assert.throws(() => assertRequiredScopes('im:message im:message:send_as_bot offline_access'),
    /TEST_SCOPE_MISSING:im:message.send_as_user/);
  assert.deepEqual(assertExpectedIdentity({ union_id: owner, tenant_key: 'tenant-test' }, owner),
    { unionId: owner, tenantKey: 'tenant-test' });
  assert.throws(() => assertExpectedIdentity({ union_id: `on_${'c'.repeat(32)}` }, owner),
    /TEST_OWNER_MISMATCH/);
});

test('messages are confined to the allowlisted chat and a validated thread parent', () => {
  const root = createMessageRequest({ chatId, allowedChatId: chatId, text: '/status' });
  assert.equal(root.path, '/im/v1/messages?receive_id_type=chat_id');
  assert.equal(root.body.receive_id, chatId);
  assert.deepEqual(JSON.parse(root.body.content), { text: '/status' });
  const reply = createMessageRequest({ chatId, allowedChatId: chatId,
    parentId: `om_${'c'.repeat(32)}`, text: '/approve P-0025' });
  assert.equal(reply.path, `/im/v1/messages/om_${'c'.repeat(32)}/reply`);
  assert.equal(reply.body.reply_in_thread, true);
  assert.throws(() => assertAllowedChat(`oc_${'d'.repeat(32)}`, chatId), /TEST_CHAT_FORBIDDEN/);
  assert.throws(() => createMessageRequest({ chatId, allowedChatId: chatId,
    parentId: 'other', text: '/status' }), /TEST_PARENT_ID_INVALID/);
  assert.throws(() => createMessageRequest({ chatId, allowedChatId: chatId, text: '' }), /TEST_TEXT_INVALID/);
  assertParentInChat({ code: 0, data: { items: [{
    message_id: `om_${'c'.repeat(32)}`, chat_id: chatId, deleted: false,
  }] } }, `om_${'c'.repeat(32)}`, chatId);
  assert.throws(() => assertParentInChat({ code: 0, data: { items: [{
    message_id: `om_${'c'.repeat(32)}`, chat_id: `oc_${'d'.repeat(32)}`,
  }] } }, `om_${'c'.repeat(32)}`, chatId), /TEST_PARENT_CHAT_MISMATCH/);
});

test('message API receipt checks exact chat and exposes no body or credential', () => {
  const result = inspectMessageResponse({ code: 0, data: {
    message_id: `om_${'e'.repeat(32)}`, chat_id: chatId, sender: { sender_type: 'user', id: 'ou_test' },
  } }, chatId);
  assert.deepEqual(result, { messageId: `om_${'e'.repeat(32)}`, chatId,
    senderType: 'user', senderVerified: true, parentId: null, rootId: null });
  assert.throws(() => inspectMessageResponse({ code: 0, data: {
    message_id: `om_${'e'.repeat(32)}`, chat_id: `oc_${'f'.repeat(32)}`,
  } }, chatId), /TEST_RESPONSE_CHAT_MISMATCH/);
  assert.deepEqual(inspectMessageResponse({ code: 0, data: {
    message_id: `om_${'e'.repeat(32)}`, chat_id: chatId, sender: { sender_type: 'app' },
  } }, chatId).senderVerified, false);
  assert.throws(() => inspectMessageResponse({ code: 230001 }, chatId), /TEST_MESSAGE_REJECTED:230001/);
});

test('status distinguishes a stored token, usable access, refresh and reauthorization without returning credentials', () => {
  const now = 1_800_000_000_000;
  const options = { now, appId: 'cli_test', ownerUnionId: owner, hasSecret: true };
  const sample = { appId: options.appId, unionId: owner, accessToken: 'synthetic-access', expiresAt: now + 130_000,
    refreshToken: 'synthetic-refresh', refreshExpiresAt: now + 150_000, scope: REQUIRED_SCOPES.join(' ') };
  for (const [record, config, expected] of [
    [null, options, 'login_required'],
    [sample, options, 'ready'],
    [{ ...sample, expiresAt: now + 120_000 }, options, 'refresh_required'],
    [{ ...sample, expiresAt: now, refreshExpiresAt: null }, options, 'refresh_required'],
    [{ ...sample, expiresAt: now, refreshExpiresAt: now }, options, 'login_required'],
    [{ ...sample, expiresAt: now, refreshToken: '' }, options, 'login_required'],
    [{ ...sample, expiresAt: now }, { ...options, hasSecret: false }, 'configuration_missing'],
    [sample, { ...options, appId: undefined }, 'configuration_missing'],
    [sample, { ...options, ownerUnionId: 'on_other' }, 'owner_mismatch'],
    [sample, { ...options, appId: 'cli_other' }, 'app_mismatch'],
    [{ ...sample, scope: 'offline_access' }, options, 'scopes_missing'],
  ]) {
    const status = tokenReadiness(record, config);
    assert.equal(status.state, expected);
    assert.equal(status.authenticated, expected === 'ready');
    assert.ok(!JSON.stringify(status).includes('synthetic-'));
    assert.ok(!JSON.stringify(status).includes(owner));
    assert.ok(!JSON.stringify(status).includes(options.appId));
  }
});
