import assert from 'node:assert/strict';
import { test } from 'node:test';
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveRuntimeTestPolicy } from '../apps/server/src/ops/runtime-test-policy.js';
import { RuntimeExecutorRouter } from '../apps/server/src/agents/runtime-executor-router.js';

test('candidate mode requires one exact Feishu chat, an enabled adapter and a separate database', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-runtime-test-'));
  const dataDir = path.join(root, 'data');
  await mkdir(dataDir);
  const available = new Set(['messages-tool-use', 'pi']);
  const env = { CREWOS_RUNTIME_TEST_MODE: '1', CREWOS_RUNTIME_TEST_CHAT_ID: 'chat-test',
    CREWOS_DB_PATH: 'data/candidate.sqlite' };
  try {
    assert.equal(await resolveRuntimeTestPolicy({}, root, ['chat-test'], available), undefined);
    const policy = await resolveRuntimeTestPolicy(env, root, ['chat-test'], available);
    assert.equal(policy?.chatId, 'chat-test');
    assert.equal(policy?.availableRuntimes.has('pi'), true);
    await assert.rejects(resolveRuntimeTestPolicy(env, root, ['chat-test', 'chat-other'], available), /RUNTIME_TEST_CHAT_SCOPE_INVALID/);
    await assert.rejects(resolveRuntimeTestPolicy(env, root, ['chat-other'], available), /RUNTIME_TEST_CHAT_SCOPE_INVALID/);
    await assert.rejects(resolveRuntimeTestPolicy(env, root, ['chat-test'], new Set(['messages-tool-use'])), /RUNTIME_TEST_ADAPTER_MISSING/);
    await assert.rejects(resolveRuntimeTestPolicy({ ...env, CREWOS_DB_PATH: 'data/crewos.sqlite' }, root,
      ['chat-test'], available), /RUNTIME_TEST_DB_SCOPE_INVALID/);
    await assert.rejects(resolveRuntimeTestPolicy({ ...env, CREWOS_DB_PATH: '../other.sqlite' }, root,
      ['chat-test'], available), /RUNTIME_TEST_DB_SCOPE_INVALID/);
    await assert.rejects(resolveRuntimeTestPolicy({ ...env, CREWOS_DB_PATH: undefined }, root,
      ['chat-test'], available), /RUNTIME_TEST_DB_REQUIRED/);
    await assert.rejects(resolveRuntimeTestPolicy({ ...env, CREWOS_RUNTIME_TEST_MODE: 'true' }, root,
      ['chat-test'], available), /RUNTIME_TEST_MODE_INVALID/);
    const main = path.join(dataDir, 'crewos.sqlite');
    const candidate = path.join(dataDir, 'candidate.sqlite');
    await writeFile(main, 'main database');
    await symlink(main, candidate);
    await assert.rejects(resolveRuntimeTestPolicy(env, root, ['chat-test'], available), /RUNTIME_TEST_DB_SYMLINK_FORBIDDEN/);
    await rm(candidate);
    await link(main, candidate);
    await assert.rejects(resolveRuntimeTestPolicy(env, root, ['chat-test'], available), /RUNTIME_TEST_DB_ALIASES_MAIN/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('resident router advertises only executable adapters, never the offline harness', () => {
  const executor = { execute: async () => ({ artifacts: {}, costUsd: 0 }) };
  const standard = new RuntimeExecutorRouter({ messages: executor });
  assert.deepEqual([...standard.availableRuntimeIds()], ['messages-tool-use']);
  const candidate = new RuntimeExecutorRouter({ messages: executor, pi: executor, acpCodex: executor });
  assert.deepEqual([...candidate.availableRuntimeIds()], ['messages-tool-use', 'acp:codex', 'pi']);
  assert.equal(candidate.availableRuntimeIds().has('harness'), false);
});
