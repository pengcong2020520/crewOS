import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contentValidationFailure, declaredClientAssetFailure,
  placeholderCodeFailure } from '../packages/protocol/src/content-validator.js';

test('Mermaid validator requires a closed fenced block in draft and publication gates', () => {
  const check = (text: string) => contentValidationFailure('contains_mermaid_block', 'system_spec', text);
  assert.equal(check('```mermaid\nflowchart TD\nA-->B'), 'MERMAID_REQUIRED: system_spec');
  assert.equal(check('```ts\nconst fake = "```mermaid";\n```'), 'MERMAID_REQUIRED: system_spec');
  assert.equal(check('```mermaid\nflowchart TD\nA-->B\n```'), undefined);
  assert.equal(check('```ts\nconst x = 1;\n```\n```mermaid\nflowchart TD\nA-->B\n```'), undefined);
});

test('placeholder validator ignores todo business names and quoted text but rejects explicit markers', () => {
  const check = (source: string) => placeholderCodeFailure('app_server', source);
  assert.equal(check("const todo = { type: 'todo', path: '/api/todo' }; // todo list route"), undefined);
  assert.equal(check('const TODO = "// TODO: literal"; const html = `<!-- FIXME: literal -->`;'), undefined);
  assert.equal(check('const html = "<script src=\\"/todo.js\\"></script>";'), undefined);
  assert.equal(check('const x = 1; // TODO: implement persistence'), 'PLACEHOLDER_CODE: app_server');
  assert.equal(check('/* FIXME: replace mock data */\nconst x = 1;'), 'PLACEHOLDER_CODE: app_server');
  assert.equal(check('<!-- TODO: wire page -->'), 'PLACEHOLDER_CODE: app_server');
  assert.equal(check('assert.ok(true);'), 'PLACEHOLDER_CODE: app_server');
  assert.equal(check('expect( true ).toBe( true );'), 'PLACEHOLDER_CODE: app_server');
  assert.equal(check('const note = "assert.ok(true)";'), undefined);
});

test('declared client asset validator rejects unknown script and stylesheet paths without page-specific names', () => {
  const available = ['app/server.mjs', 'app/public/index.html', 'tests/server.test.mjs'];
  const check = (html: string, paths = available) => declaredClientAssetFailure(
    'app_html', 'app/public/index.html', html, paths);
  assert.equal(check('<script>console.log(1)</script><style>body{color:red}</style>'), undefined);
  assert.equal(check('<script src="/app.js"></script>'), 'STATIC_ASSET_UNDECLARED: app_html');
  assert.equal(check('<link href="styles.css" rel="stylesheet">'), 'STATIC_ASSET_UNDECLARED: app_html');
  assert.equal(check('<script src="/app.js?v=2"></script>', [...available, 'app/public/app.js']), undefined);
  assert.equal(check('<script src="//index.html"></script>'), 'STATIC_ASSET_UNDECLARED: app_html');
  assert.equal(check('<script src="  //index.html"></script>'), 'STATIC_ASSET_UNDECLARED: app_html');
  assert.equal(check('<base href="/app/public/"><script src="/app.js"></script>',
    [...available, 'app/public/app.js']), 'STATIC_ASSET_UNDECLARED: app_html');
  assert.equal(check('<base href="">'), 'STATIC_ASSET_UNDECLARED: app_html');
  assert.equal(check('<script src="data:text/javascript,alert(1)"></script>'),
    'STATIC_ASSET_UNDECLARED: app_html');
  assert.equal(check('<script src=""></script>'), 'STATIC_ASSET_UNDECLARED: app_html');
  assert.equal(check('<link rel="stylesheet" href="https://bad.example/key?token=secret">'),
    'STATIC_ASSET_UNDECLARED: app_html');
  assert.equal(check('<a href="/api/todos">API</a>'), undefined);
});
