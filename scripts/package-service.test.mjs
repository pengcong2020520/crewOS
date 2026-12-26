import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'crewos-package-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const target = path.join(root, 'candidate.tar.gz');
  const put = (name) => {
    mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    writeFileSync(path.join(repo, name), 'synthetic');
  };
  for (const file of [
    'crews/mvp-fullstack-crew/workflow.yaml', 'apps/server/src/engine/workflow.ts', 'deploy/preview.compose.yaml',
    'config/models.json', 'config/bifrost-pricing.json', 'deploy/model-gateway.compose.yaml', 'deploy/egress-ledger.Dockerfile',
    'dist/apps/server/src/gateway/egress-ledger-proxy.js', 'dist/apps/server/src/gateway/egress-lease-store.js',
    'scripts/gateway-config.mjs', 'deploy/resident-model-gateway.service', 'scripts/mermaid-runtime/package-lock.json',
    '.dockerignore', 'AGENTS.md', 'tsconfig.json', 'package.json', 'package-lock.json', 'README.md', '.env.local.example',
    'packages/index.ts', 'docs/发布 说明.md', 'test/index.ts', 'scripts/mermaid-runtime/node_modules/example/index.js',
  ]) put(file);
  for (const file of ['package-service.mjs', 'privacy-check.mjs']) {
    copyFileSync(new URL(file, import.meta.url), path.join(repo, 'scripts', file));
  }
  const build = () => spawnSync(process.execPath, ['scripts/package-service.mjs', target], { cwd: repo, encoding: 'utf8' });
  return { repo, root, target, put, build };
}

test('service package includes templates and gateway inputs, skipping local renderer dependencies', t => {
  const { build, target } = fixture(t);
  const result = build();
  assert.equal(result.status, 0, result.stderr);
  const list = execFileSync('tar', ['-tzf', target], { encoding: 'utf8' }).split('\n');
  for (const file of ['config/models.json', 'config/bifrost-pricing.json', '.env.local.example']) assert.ok(list.includes(file));
  assert.ok(!list.some(name => name.includes('node_modules')));
});

test('service packaging rejects ignored local files and linked inputs before publishing any output', t => {
  const { repo, root, build, target, put } = fixture(t);
  for (const file of ['deploy/.env.production', 'docs/.env.local.example', 'packages/local.key', 'test/fixture.sqlite-journal',
    'apps/local.db-wal', 'crews/local.crew.zip', 'test/.env', 'docs/link']) {
    if (file === 'docs/link') symlinkSync(path.join(repo, 'apps'), path.join(repo, file));
    else put(file);
    const result = build();
    assert.notEqual(result.status, 0, file);
    assert.match(result.stderr, /Service archive contains/);
    assert.equal(existsSync(target), false, file);
    assert.deepEqual(readdirSync(root), ['repo']);
    rmSync(path.join(repo, file));
  }
});

test('explicit config inputs must not follow a linked parent', t => {
  const { root, repo, build, target } = fixture(t);
  const outside = path.join(root, 'other');
  renameSync(path.join(repo, 'config'), outside);
  symlinkSync(outside, path.join(repo, 'config'));
  const result = build();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Service archive contains/);
  assert.equal(existsSync(target), false);
});

test('failed archive validation leaves a previous release intact and no temporary files', t => {
  const { root, repo, build, target } = fixture(t);
  writeFileSync(target, 'previous release');
  rmSync(path.join(repo, 'scripts/gateway-config.mjs'));
  const result = build();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Missing service archive input/);
  assert.equal(readFileSync(target, 'utf8'), 'previous release');
  assert.deepEqual(readdirSync(root).sort(), ['candidate.tar.gz', 'repo']);
});
