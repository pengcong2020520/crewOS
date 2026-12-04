import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assertRuntimeDependency, assertRuntimePackage, externalRuntimePath, externalRuntimeSelection } from '../apps/server/src/agents/external-runtime-environment.js';

test('external runtimes are opt-in with an exact supported vendor/model route and no credential forwarding by URL', () => {
  assert.deepEqual([...externalRuntimeSelection({})], []);
  const env = {CREWOS_EXTERNAL_RUNTIMES:'openclaw,acp:codex',MODEL_BASE_URL:'https://opencode.ai/inference/go/anthropic',
    MODEL_NAME:'gpt-6-luna',MODEL_API_KEY:'fixture-not-a-key'};
  assert.deepEqual([...externalRuntimeSelection(env)], ['openclaw','acp:codex']);
  for (const value of ['acp:invented','openclaw,openclaw','messages-tool-use']) {
    assert.throws(() => externalRuntimeSelection({...env,CREWOS_EXTERNAL_RUNTIMES:value}), /SELECTION_INVALID/);
  }
  for (const value of ['https://other.example/inference/go/anthropic','http://opencode.ai/inference/go/anthropic',
    'https://opencode.ai/inference/zen/v1','https://opencode.ai:9443/inference/go/anthropic',
    'https://fake:credential@opencode.ai/inference/go/anthropic','https://opencode.ai/inference/go/anthropic?key=x']) {
    assert.throws(() => externalRuntimeSelection({...env,MODEL_BASE_URL:value}), /MODEL_ROUTE_UNVERIFIED/);
  }
  assert.throws(() => externalRuntimeSelection({...env,MODEL_NAME:'unknown'}), /MODEL_ROUTE_UNVERIFIED/);
  assert.throws(() => externalRuntimeSelection({...env,MODEL_API_KEY:''}), /MODEL_ROUTE_UNVERIFIED/);
});

test('external runtime files reject links, unsafe permissions and drifted package versions', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-runtime-files-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const file = path.join(root,'package.json');
  await writeFile(file,JSON.stringify({version:'2.12.0'}),{mode:0o600});
  // macOS /var is a link; the service accepts only canonical paths.
  const canonical = await realpath(root);
  await assertRuntimePackage(canonical,'.','2.12.0');
  await assert.rejects(assertRuntimePackage(canonical,'.','2.13.0'), /VERSION_UNVERIFIED/);
  await writeFile(file,JSON.stringify({version:'2.12.0',exportsPadding:'x'.repeat(161_283)}),{mode:0o600});
  await assertRuntimePackage(canonical,'.','2.12.0');
  await writeFile(file,JSON.stringify({version:'2.12.0',exportsPadding:'x'.repeat(256*1024)}),{mode:0o600});
  await assert.rejects(assertRuntimePackage(canonical,'.','2.12.0'), /VERSION_UNVERIFIED/);
  const linked = path.join(root,'link.json'); await symlink(file,linked);
  await assert.rejects(externalRuntimePath(linked,'file'), /PATH_UNSAFE/);
  await chmod(file,0o666);
  await assert.rejects(externalRuntimePath(path.join(canonical,'package.json'),'file'), /PATH_UNSAFE/);
});

test('dependency preflight resolves the client actual nested package instead of trusting a patched hoisted sibling', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(),'crewos-runtime-resolution-')));
  t.after(() => rm(root,{recursive:true,force:true}));
  const modules = path.join(root,'node_modules');
  const client = path.join(modules,'client');
  const stale = path.join(modules,'client-stale');
  const hoisted = path.join(modules,'ws');
  const nested = path.join(stale,'node_modules','ws');
  await mkdir(client,{recursive:true}); await mkdir(hoisted);
  await writeFile(path.join(client,'package.json'),JSON.stringify({name:'client',version:'1.0.0'}),{mode:0o600});
  await writeFile(path.join(hoisted,'package.json'),JSON.stringify({name:'ws',version:'8.23.1'}),{mode:0o600});
  await mkdir(nested,{recursive:true});
  await writeFile(path.join(stale,'package.json'),JSON.stringify({name:'client-stale',version:'1.0.0'}),{mode:0o600});
  await writeFile(path.join(nested,'package.json'),JSON.stringify({name:'ws',version:'8.22.0'}),{mode:0o600});
  await assertRuntimeDependency(modules,'client','ws','8.23.1');
  await assert.rejects(assertRuntimeDependency(modules,'client-stale','ws','8.23.1'),/DEPENDENCY_UNVERIFIED/);
});
