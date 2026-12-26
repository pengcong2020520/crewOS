import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConsoleSessions } from '../apps/server/src/web/console-sessions.js';

test('public pairing code cannot steal the private browser session', () => {
  const sessions = new ConsoleSessions(new Set(['chat']));
  const browser = sessions.beginPairing();
  assert.deepEqual(sessions.exchange(browser.pollToken), { status: 'pending' });
  assert.equal(sessions.authorize(browser.code, { actorUnionId: 'owner', chatId: 'other' }), false);
  assert.equal(sessions.authorize(browser.code, { actorUnionId: '', chatId: 'chat' }), false);
  assert.equal(sessions.authorize(browser.code, { actorUnionId: 'owner', chatId: 'chat' }), true);
  assert.equal(sessions.authorize(browser.code, { actorUnionId: 'intruder', chatId: 'chat' }), false);
  assert.equal(sessions.authorize(browser.code, { actorUnionId: 'owner', chatId: 'chat' }), true);
  assert.deepEqual(sessions.exchange(browser.code), { status: 'invalid' });
  const other = sessions.beginPairing();
  assert.deepEqual(sessions.exchange(other.pollToken), { status: 'pending' });
  const result = sessions.exchange(browser.pollToken);
  assert.equal(result.status, 'authorized');
  if (result.status !== 'authorized') return;
  assert.equal(sessions.resolve(result.sessionToken)?.actorUnionId, 'owner');
  assert.equal(sessions.verifyCsrf(result.sessionToken, result.csrf), true);
  assert.equal(sessions.verifyCsrf(result.sessionToken, 'incorrect'), false);
  assert.equal(sessions.resolve(browser.pollToken), undefined);
  assert.deepEqual(sessions.exchange(browser.pollToken), { status: 'invalid' });
  assert.equal(sessions.authorize(browser.code, { actorUnionId: 'owner', chatId: 'chat' }), false);
  const identity = sessions.resolve(result.sessionToken)!;
  identity.actor.actorUnionId = 'changed';
  assert.equal(sessions.resolve(result.sessionToken)?.actorUnionId, 'owner');
  sessions.revoke(result.sessionToken);
  assert.equal(sessions.resolve(result.sessionToken), undefined);
});

test('pairing and sessions expire absolutely and do not survive restart', () => {
  let now = 1000;
  const sessions = new ConsoleSessions(new Set(['chat']), { now: () => now, pairingTtlMs: 100, sessionTtlMs: 200 });
  const expired = sessions.beginPairing(); now += 100;
  assert.equal(sessions.authorize(expired.code, { actorUnionId: 'owner', chatId: 'chat' }), false);
  assert.deepEqual(sessions.exchange(expired.pollToken), { status: 'invalid' });
  const fresh = sessions.beginPairing(); sessions.authorize(fresh.code, { actorUnionId: 'owner', chatId: 'chat' });
  const result = sessions.exchange(fresh.pollToken);
  assert.equal(result.status, 'authorized');
  if (result.status !== 'authorized') return;
  assert.equal(new ConsoleSessions(new Set(['chat'])).resolve(result.sessionToken), undefined);
  now += 199; assert.ok(sessions.resolve(result.sessionToken));
  now++; assert.equal(sessions.resolve(result.sessionToken), undefined);
});

test('pending pairings are bounded and expired rows release capacity', () => {
  let now = 0;
  const sessions = new ConsoleSessions(new Set(['chat']), { capacity: 1, now: () => now, pairingTtlMs: 10 });
  const first = sessions.beginPairing();
  const second = sessions.beginPairing();
  assert.equal(sessions.exchange(first.pollToken).status, 'invalid');
  assert.equal(sessions.exchange(second.pollToken).status, 'pending');
  assert.ok(sessions.authorize(second.code, { actorUnionId: 'actor', chatId: 'chat' }));
  assert.throws(() => sessions.beginPairing(), /PAIRING_LIMIT/);
  now = 10; assert.ok(sessions.beginPairing());
});

test('issuance uses a sliding limit and authorizing an existing code stays possible', () => {
  let now = 0;
  const sessions = new ConsoleSessions(new Set(['chat']), { now: () => now });
  const first = sessions.beginPairing();
  now = 5_000;
  for (let i = 0; i < 7; i++) sessions.beginPairing();
  now = 29_999;
  assert.throws(() => sessions.beginPairing(), /PAIRING_RATE_LIMIT/);
  assert.ok(sessions.authorize(first.code, { actorUnionId: 'owner', chatId: 'chat' }));
  assert.equal(sessions.exchange(first.pollToken).status, 'authorized');
  now++;
  assert.ok(sessions.beginPairing());
  assert.throws(() => sessions.beginPairing(), /PAIRING_RATE_LIMIT/);
  now = 35_000;
  assert.ok(sessions.beginPairing());
});
