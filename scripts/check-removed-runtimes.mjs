#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('..', import.meta.url));
const scanRoots = ['apps', 'packages', 'scripts', 'crews', 'test', 'deploy', '.github', 'config', 'docs'];
const rootFiles = ['package.json', 'package-lock.json', 'README.md', 'AGENTS.md',
  ...readdirSync(repo).filter(name => /^\.env.*\.example$/.test(name))];
const excluded = new Set(['scripts/check-removed-runtimes.mjs', 'docs/modules/04-openclaw-bridge.md']);
const excludedTrees = ['docs/source/', 'docs/archive/'];

// Extend this array when another runtime is retired. Keep historical source and
// acceptance records in the excluded trees; active code and docs must stay clean.
const retiredRuntimes = [{
  name: 'OpenClaw',
  fileNames: [/openclaw/i],
  text: [
    /openclaw/i, /@openclaw\//i, /gateway_broker_receipts/i, /gateway_usage/i,
    /runtime_sessions/i, /CREWOS_OPENCLAW_/i, /OPENCLAW_VERSION/i,
    /OPENCLAW_SANDBOX_IMAGE/i, /GATEWAY_MAX_TOOL_CALLS_UNSUPPORTED/i,
    /GATEWAY_REQUEST_LIMIT/i, /GATEWAY_MANAGED_/i,
  ],
  // The startup migration and cold-reset evidence must name retired data.
  // Match only these complete lines; no whole-file waiver is granted.
  allowedLines: new Map([
    ['apps/server/src/store/db.ts', [
      "    this.raw.exec('DROP TABLE IF EXISTS runtime_sessions');",
    ]],
    ['scripts/resident-db-reset.mjs', [
      "  return ['openclaw', 'messages-tool-use', 'acp:'].filter((term) => !admitted.has(term));",
    ]],
    ['test/resident-db-reset.test.ts', [
      "    for (const role of obsoleteManifest.roles) role.runtime = 'openclaw';",
      "    const project = db.createProject({ title: 'Old OpenClaw project', demand: 'old work', chatId: 'chat-old',",
      "      .run(randomUUID(), project.id, obsoleteWorkflow.entry, obsoleteWorkflow.coordinator, 'openclaw',",
      "    db.raw.exec(`CREATE TABLE runtime_sessions (",
      "    db.raw.prepare('INSERT INTO runtime_sessions VALUES (?,?,?,?,?)')",
      "      .run(project.id, obsoleteWorkflow.coordinator, 'openclaw', 'legacy', at);",
      "    assert.equal(preview.skipped.runtime_sessions, 1);",
      "    assert.equal(report.skipped.runtime_sessions, 1);",
      `    assert.equal(fresh.raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='runtime_sessions'").get(), undefined);`,
    ]],
    ['docs/implementation/resident-db-reset-plan.md', [
      "| `preview_leases`、`runtime_attempts`、`runtime_attempt_reconciliations`、旧库的 `runtime_sessions` | 项目运行与账本历史：不迁 | 预览租约、运行尝试及费用补记强依赖旧项目；退役会话表只计入跳过统计，新库不建此表。 |",
    ]],
  ]),
  absent: ['scripts/extract-source.mjs'],
}, {
  name: 'MessagesToolExecutor',
  fileNames: [/model-tool-executor/i, /model-tool-live-preflight/i, /offline-messages-pack/i],
  text: [
    /model-tool-executor/i, /ModelToolExecutor/i, /messages-tool-use/i,
    /model-tool-live-preflight/i, /MODEL_BUILDER_NAME/i, /ToolExecutionError/i,
    /REAL_TOOL_NODE_UNSUPPORTED/i, /roleTaskPrompt/i, /offline-messages-pack/i,
  ],
  allowedLines: new Map([
    ['scripts/resident-db-reset.mjs', [
      "  return ['openclaw', 'messages-tool-use', 'acp:'].filter((term) => !admitted.has(term));",
    ]],
    ['test/resident-db-reset.test.ts', [
      "    assert.ok(mention?.locations.every((location) => !location.terms.includes('messages-tool-use')));",
    ]],
  ]),
  absent: [
    'apps/server/src/agents/model-tool-executor.ts',
    'scripts/model-tool-live-preflight.mjs',
    'test/model-agent-loop.test.ts',
    'test/helpers/offline-messages-pack.ts',
  ],
}, {
  name: 'ACP',
  fileNames: [/acp-uds-bridge/i, /codex-acp/i, /acp-executor/i, /acp-runtime/i],
  text: [
    /@agentclientprotocol/i, /codex-acp/i, /acp:codex/i, /\bacp:[a-z0-9-]+/i, /acp-uds-bridge/i,
    /CREWOS_ACP_/, /ACP_REQUEST_LIMIT/, /ACP_TOOL_CALL_LIMIT_UNSUPPORTED/,
  ],
  absent: [
    'apps/server/src/agents/acp-codex-executor.ts',
    'scripts/acp-uds-bridge.mjs',
    'scripts/acp-linux-preflight.mjs',
    'test/acp-settlement.test.ts',
    'apps/server/src/ops/acp-unknown-reconciliation.ts',
  ],
}];

function ignored(rel) {
  return excluded.has(rel) || excludedTrees.some(prefix => rel.startsWith(prefix));
}

function* files(rel) {
  if (ignored(rel)) return;
  const full = path.join(repo, rel);
  if (!existsSync(full)) return;
  const stat = statSync(full);
  if (stat.isDirectory()) {
    for (const entry of readdirSync(full)) yield* files(path.posix.join(rel, entry));
  } else if (stat.isFile()) yield rel;
}

const failures = [];
const usedAllowedLines = new Set();
for (const runtime of retiredRuntimes) {
  for (const rel of runtime.absent) {
    if (existsSync(path.join(repo, rel))) failures.push(`${runtime.name}: forbidden file exists: ${rel}`);
  }
}
const allFiles = [...new Set([...scanRoots.flatMap(root => [...files(root)]),
  ...rootFiles.flatMap(file => [...files(file)])])];
for (const rel of allFiles) {
  const bytes = readFileSync(path.join(repo, rel));
  const content = bytes.includes(0) ? '' : bytes.toString('utf8');
  for (const runtime of retiredRuntimes) {
    if (runtime.fileNames.some(pattern => pattern.test(rel))) {
      failures.push(`${runtime.name}: forbidden file name: ${rel}`);
    }
    if (!content) continue;
    for (const [index, line] of content.split('\n').entries()) {
      if (runtime.text.some(pattern => pattern.test(line))) {
        const allowanceKey = `${runtime.name}:${rel}:${line}`;
        if (runtime.allowedLines?.get(rel)?.includes(line) && !usedAllowedLines.has(allowanceKey)) {
          usedAllowedLines.add(allowanceKey);
          continue;
        }
        failures.push(`${runtime.name}: forbidden text: ${rel}:${index + 1}`);
      }
    }
  }
}
for (const runtime of retiredRuntimes) {
  for (const [rel, lines] of runtime.allowedLines ?? []) {
    for (const line of lines) {
      if (!usedAllowedLines.has(`${runtime.name}:${rel}:${line}`)) {
        failures.push(`${runtime.name}: stale allowed line: ${rel}`);
      }
    }
  }
}
if (failures.length) {
  for (const failure of failures) console.error(failure);
  process.exitCode = 1;
} else {
  console.log(`Removed runtime guard passed (${allFiles.length} files scanned).`);
}
