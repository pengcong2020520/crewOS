import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isPublicAddress, resolvePublicTarget } from '../packages/mcp-safe-tools/src/safe-fetch.js';

test('address classifier blocks metadata, LAN, Fake-IP, IPv6 local and mapped addresses', () => {
  for (const address of ['127.0.0.1', '10.0.0.2', '169.254.169.254', '198.18.0.1', '192.168.1.2', '::1', 'fe80::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1']) {
    assert.equal(isPublicAddress(address), false, address);
  }
  assert.equal(isPublicAddress('8.8.8.8'), true);
  assert.equal(isPublicAddress('2606:4700:4700::1111'), true);
});

test('resolver rejects mixed public/private answers and URL credentials', async () => {
  await assert.rejects(resolvePublicTarget('https://example.com', async () => [
    { address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 },
  ]), /SAFE_FETCH_ADDRESS_DENIED/);
  await assert.rejects(resolvePublicTarget('http://127.0.0.1/'), /SAFE_FETCH_ADDRESS_DENIED/);
  await assert.rejects(resolvePublicTarget('https://user:pass@example.com/'), /SAFE_FETCH_URL_DENIED/);
  const target = await resolvePublicTarget('https://example.com/path', async () => [{ address: '8.8.8.8', family: 4 }]);
  assert.equal(target.address.address, '8.8.8.8');
});
