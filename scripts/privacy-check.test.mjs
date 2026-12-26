import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findPrivateData, isPrivateFile } from './privacy-check.mjs';

test('privacy gate catches archived identifiers, local paths, secrets and keys without logging the match', () => {
  const file = 'docs/archive/entry.md';
  const fixtures = [
    ['feishu-id', 'oc_' + '1'.repeat(32)], ['feishu-id', 'om_x' + 'c'.repeat(31)],
    ['feishu-id', 'cli_' + 'e'.repeat(16)], ['home-path', '/Users/' + 'fixture/work/project'],
    ['home-path', '/home/' + 'fixture/data'], ['access-token', 'github_pat_' + 'f'.repeat(55)],
    ['private-key', '-----BEGIN ' + 'RSA PRIVATE KEY-----'], ['credential', 'api_key=' + 'x'.repeat(25)],
    ['tenant-url', 'https://' + 'testtenant001' + '.feishu.cn/docx/example'],
  ];
  for (const [label, value] of fixtures) {
    assert.deepEqual(findPrivateData(file, 'first line\n' + value), [{ file, line: 2, label }]);
  }
  assert.deepEqual(findPrivateData('docs/public.md', 'https://open.feishu.cn\n<guest-repo>/src'), []);
});

test('a test-only waiver never exempts other categories, lines, or archived documentation', () => {
  const sample = 'oc_' + 'a'.repeat(32);
  const item = sample + ' // privacy-check: allow feishu-id synthetic fixture';
  assert.equal(findPrivateData('docs/archive/note.md', item).length, 1);
  assert.deepEqual(findPrivateData('test/a.test.ts', '/home/' + 'sample/f ' + item + '\n' + sample)
    .map(hit => hit.label), ['home-path', 'feishu-id']);
});

test('private paths share a narrow exception for the two tracked root templates', () => {
  for (const file of ['.env.example', '.env.local.example', 'docs/guide.md', 'config/models.json']) {
    assert.equal(isPrivateFile(file), false, file);
  }
  for (const file of ['.env', 'docs/.env.example', 'test/.env.secret-example', 'deploy/.npmrc',
    'apps/dev.sqlite3-shm', 'crews/pack.crew.zip', 'scripts/runtime.db', 'deploy/client.P12']) {
    assert.equal(isPrivateFile(file), true, file);
  }
});
