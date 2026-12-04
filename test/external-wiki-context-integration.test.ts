import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { buildExternalRoleContext } from '../apps/server/src/agents/external-role-context.js';
import { createExternalRoleWiki } from '../apps/server/src/agents/external-role-wiki.js';
import { CrewDb } from '../apps/server/src/store/db.js';
import { prepareRoleWorkspace } from '../packages/core-guard/src/access.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';

const canary = 'WIKEY-TRAILING-LINE-CANARY';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

async function fixture(t: TestContext, content: string) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-wiki-context-'));
  const dir = path.join(root, 'pack');
  await cp(path.resolve('crews/mvp-brief-spec-crew'), dir, { recursive: true });
  const page = path.join(dir, 'roles/coordinator/wiki/WIKI.md');
  await writeFile(page, content);
  const pack = await loadCrewPack(dir);
  const packHash = await hashPack(dir);
  const db = new CrewDb(':memory:');
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const node = pack.workflow.nodes.find(item => item.id === 'clarify_scope')!;
  const project = db.createProject({ title: 'Wiki 引用行界夹具', demand: canary,
    chatId: 'chat-a', rootId: 'thread-a', ownerId: 'owner', packId: pack.manifest.id,
    packVersion: pack.manifest.version, packHash, entryNodeId: node.id,
    budgetLimitUsd: 1, stepLimitUsd: .3 });
  const workspace = await prepareRoleWorkspace(root, pack.manifest.id, project.id, node.role!, dir);
  const input = { project, node, workspace, pack, idempotencyKey: 'wiki-line-boundary',
    signal: new AbortController().signal };
  const provider = createExternalRoleWiki(db);
  const request = { pack, packHash, roleId: node.role!, projectId: project.id,
    query: canary, maxBytes: 12_000, signal: input.signal };
  return { db, input, provider, request, page };
}

test('real Wiki retrieval cites short LF, CRLF, BOM and EOF pages through the external role context', async t => {
  for (const [label, content] of [
    ['LF terminal newline', `# 范围核对\n${canary} 只做范围核对。\n`],
    ['CRLF terminal newline', `# 范围核对\r\n${canary} 只做范围核对。\r\n`],
    ['BOM and CRLF terminal newline', `\uFEFF# 范围核对\r\n${canary} 只做范围核对。\r\n`],
    ['EOF without terminal newline', `# 范围核对\n${canary} 只做范围核对。`],
  ] as const) {
    await t.test(label, async sub => {
      const f = await fixture(sub, content);
      const result = await f.provider(f.request);
      const cited = result.snippets.find(item => item.text.includes(canary));
      assert.ok(cited);
      assert.equal(cited.text, content);
      assert.equal(cited.sourceSha256, sha256(content));
      assert.deepEqual([cited.lineStart, cited.lineEnd], [1, 2]);
      const context = await buildExternalRoleContext(f.db, f.input, { wikiContext: f.provider });
      assert.ok(context.prompt.includes(`[${cited.refId}]`));
      assert.ok(context.prompt.includes(content));
    });
  }
});

test('real Wiki result cannot cite another line, hash, role or pack after retrieval', async t => {
  const content = `# 范围核对\r\n${canary} 只做范围核对。\r\n`;
  const f = await fixture(t, content);
  const result = await f.provider(f.request);
  const cited = result.snippets.find(item => item.text.includes(canary));
  assert.ok(cited);
  const frozen = { ...result, snippets: [cited] };
  const context = await buildExternalRoleContext(f.db, f.input, { wikiContext: async () => frozen });
  assert.ok(context.prompt.includes(`[${cited.refId}]`));
  for (const invalid of [
    { ...cited, lineEnd: 1 },
    { ...cited, lineStart: 2 },
    { ...cited, excerptSha256: '0'.repeat(64) },
  ]) {
    await assert.rejects(buildExternalRoleContext(f.db, f.input,
      { wikiContext: async () => ({ ...result, snippets: [invalid] }) }), /GATEWAY_WIKI_REFERENCE_INVALID/);
  }
  await assert.rejects(buildExternalRoleContext(f.db, f.input,
    { wikiContext: async () => ({ ...result, snippets: [{ ...cited, sourceSha256: '0'.repeat(64) }] }) }),
  /GATEWAY_WIKI_SOURCE_INVALID/);
  for (const changed of [{ ...frozen, roleId: 'spec-architect' }, { ...frozen, packHash: '0'.repeat(64) }]) {
    await assert.rejects(buildExternalRoleContext(f.db, f.input,
      { wikiContext: async () => changed }), /GATEWAY_WIKI_SCOPE_INVALID/);
  }
  await writeFile(f.page, `${content}changed source\n`);
  await assert.rejects(buildExternalRoleContext(f.db, f.input,
    { wikiContext: async () => frozen }), /GATEWAY_WIKI_SOURCE_INVALID/);
});
