import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import http from 'node:http';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { CrewDb } from '../apps/server/src/store/db.js';
import {
  exportEvalBundle,
  exportEvalCandidates,
  redactSensitiveText,
  type EvalTraceAgentBundle,
  type EvalTraceCandidateRow,
} from '../packages/cli/src/eval-bundle-export.js';
import {
  executeEvalBridgeTurn,
  type EvalBridgeResponse,
} from '../packages/cli/src/eval-bridge.js';
import { collectPackFiles, packContentHash } from '../packages/cli/src/pack.js';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const cliEntry = path.join(repoRoot, 'dist/packages/cli/src/cli.js');
const mvpPackDir = path.join(repoRoot, 'crews/mvp-fullstack-crew');

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function runBridgeProcess(
  args: string[],
  stdinText: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliEntry, 'eval-bridge', ...args], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
    child.stdin.end(stdinText);
  });
}

test('export-eval-bundle projects mvp-fullstack-crew (multi-role and single-role) matching eval-trace catalogue schema', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'crewos-eval-bundle-test-'));
  try {
    const beforePackHash = packContentHash(await collectPackFiles(mvpPackDir));

    // 1. Multi-role workflow export
    const fullOut = path.join(tmp, 'mvp-full');
    const fullSummary = await exportEvalBundle({ packDir: mvpPackDir, outDir: fullOut });
    assert.equal(fullSummary.mode, 'multi-role-workflow');
    assert.equal(fullSummary.packId, 'mvp-fullstack-crew');
    assert.equal(fullSummary.packSha256, beforePackHash);
    assert.equal(fullSummary.steps.length, 5);
    assert.deepEqual(fullSummary.steps, [
      'clarify-scope',
      'design-contract',
      'implement-app',
      'independent-audit',
      'compose-delivery-doc',
    ]);

    const bundle = JSON.parse(await readFile(path.join(fullOut, 'agent.json'), 'utf8')) as EvalTraceAgentBundle;
    assert.equal(bundle.schemaVersion, '2.0');
    assert.match(bundle.agent.id, /^[a-z][a-z0-9-]{0,63}$/);
    assert.match(bundle.agent.version, /^\d+\.\d+\.\d+$/);
    assert.equal(bundle.role, 'role.md');
    assert.deepEqual(bundle.execution, {
      sandbox: 'read-only',
      approvalPolicy: 'never',
      nativeShell: false,
      nativeFileWrite: false,
    });
    assert.ok(bundle.tools.includes('skill_read'));
    assert.equal(new Set(bundle.tools).size, bundle.tools.length);
    assert.ok(bundle.workflow.steps.length >= 1 && bundle.workflow.steps.length <= 10);
    for (const step of bundle.workflow.steps) {
      assert.match(step.id, /^[a-z][a-z0-9-]{0,63}$/);
      assert.equal(typeof step.confirm, 'boolean');
      assert.ok(step.writes.every((dir) => dir === 'drafts' || dir === 'outputs'));
    }
    assert.equal(bundle.workflow.steps[0]!.confirm, true);
    assert.deepEqual(bundle.workflow.steps.at(-1)!.writes, ['outputs']);
    assert.equal(bundle.workflow.steps.at(-1)!.confirm, false);
    assert.ok(bundle.scenes.quality.maxOutputTokens >= 1 && bundle.scenes.quality.maxOutputTokens <= 65536);
    assert.ok(bundle.scenes.fast.maxOutputTokens >= 1 && bundle.scenes.fast.maxOutputTokens <= 65536);
    assert.equal(bundle.metadata.packId, 'mvp-fullstack-crew');
    assert.equal(bundle.metadata.packSha256, beforePackHash);

    const roleStat = await lstat(path.join(fullOut, 'role.md'));
    assert.ok(roleStat.isFile() && !roleStat.isSymbolicLink());
    assert.ok(roleStat.size > 0 && roleStat.size <= 256 * 1024);

    assert.equal(bundle.skills.length, 5);
    for (const skill of bundle.skills) {
      assert.match(skill.id, /^[a-z][a-z0-9-]{0,63}$/);
      const skillFull = path.join(fullOut, skill.path);
      const skillStat = await lstat(skillFull);
      assert.ok(skillStat.isFile() && !skillStat.isSymbolicLink());
      const skillText = await readFile(skillFull, 'utf8');
      assert.ok(skillText.trim().length > 0);
    }

    // 2. Single-role direct-delivery export via CLI
    const roleOut = path.join(tmp, 'mvp-coordinator');
    const { stdout } = await execFileAsync(process.execPath, [
      cliEntry,
      'export-eval-bundle',
      mvpPackDir,
      roleOut,
      '--role',
      'coordinator',
    ]);
    const cliSummary = JSON.parse(stdout) as { mode: string; steps: string[]; skills: string[]; packSha256: string };
    assert.equal(cliSummary.mode, 'single-role');
    assert.equal(cliSummary.steps.length, 1);
    assert.deepEqual(cliSummary.skills, ['scope-clarify-and-dispatch']);
    assert.equal(cliSummary.packSha256, beforePackHash);

    const roleBundle = JSON.parse(await readFile(path.join(roleOut, 'agent.json'), 'utf8')) as EvalTraceAgentBundle;
    assert.equal(roleBundle.workflow.steps.length, 1);
    assert.equal(roleBundle.workflow.steps[0]!.confirm, false);
    assert.deepEqual(roleBundle.workflow.steps[0]!.writes, ['outputs']);
    assert.equal(roleBundle.skills.length, 1);
    assert.equal(roleBundle.skills[0]!.required, true);

    // 3. Guardrails: unknown role & output inside source pack
    await assert.rejects(
      () => exportEvalBundle({ packDir: mvpPackDir, outDir: path.join(tmp, 'bad-role'), roleId: 'nonexistent' }),
      /EVAL_BUNDLE_ROLE_NOT_FOUND/,
    );
    await assert.rejects(
      () => exportEvalBundle({ packDir: mvpPackDir, outDir: path.join(mvpPackDir, 'nested-out') }),
      /EVAL_BUNDLE_OUT_INSIDE_PACK/,
    );

    // Source CrewPack remains completely untouched.
    const afterPackHash = packContentHash(await collectPackFiles(mvpPackDir));
    assert.equal(afterPackHash, beforePackHash);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('eval-bridge --mode harness speaks strict single-line JSON-Lines stdin -> stdout protocol', async () => {
  const skillText = '# Scope Clarify Skill\nAlways produce a clear scope brief.';
  const skillHash = sha256(skillText);
  const attachmentContent = 'Confirmed baseline requirement: SHA-256 verification.';
  const request = {
    prompt: 'Draft the scope brief for an offline approval dashboard.',
    step: 'clarify-scope',
    stepConfig: {
      id: 'clarify-scope',
      label: '整理需求与范围',
      confirm: true,
      writes: ['drafts'],
      checks: ['file-exists', 'format'],
    },
    revision: 'Keep the SHA-256 rollback note explicit.',
    attachments: [
      { path: 'inputs/uploads/context.md', content: attachmentContent, sha256: sha256(attachmentContent) },
    ],
    agent: {
      id: 'mvp-fullstack-crew-coordinator',
      version: '0.2.8',
      variant: 'mvp-fullstack-crew-coordinator@0.2.8',
      hash: sha256('descriptor-v1'),
      instructions: '# Coordinator\nClarify project scope cleanly.',
      skills: [{ id: 'scope-clarify-and-dispatch', text: skillText, sha256: skillHash, required: true }],
      workflow: { id: 'mvp-workflow', steps: [{ id: 'clarify-scope', confirm: true, writes: ['drafts'], checks: ['file-exists', 'format'] }] },
    },
    ownerId: 'user-1',
    threadId: 'thread-1',
    taskId: 'task-1',
  };

  const result = await runBridgeProcess(['--mode', 'harness', '--pack-dir', mvpPackDir], JSON.stringify(request) + '\n');
  assert.equal(result.code, 0, `expected exit 0, stderr: ${result.stderr}`);
  assert.equal(result.stderr, '');
  assert.ok(result.stdout.endsWith('\n'));
  assert.equal(result.stdout.trimEnd().includes('\n'), false, 'stdout must be strictly one JSON line');

  const parsed = JSON.parse(result.stdout) as EvalBridgeResponse;
  assert.match(parsed.text, /^#\s+\S/m);
  assert.ok(parsed.text.includes('offline approval dashboard'));
  assert.ok(parsed.text.includes('SHA-256 rollback note'));
  assert.ok(parsed.text.includes('inputs/uploads/context.md'));
  assert.ok(
    parsed.tools.some(
      (tool) =>
        tool.name === 'skill_read' &&
        tool.skillName === 'scope-clarify-and-dispatch' &&
        tool.status === 'completed' &&
        tool.sha256 === skillHash,
    ),
  );
  assert.ok(
    parsed.tools.some((tool) => tool.name === 'write_file' && tool.path === 'drafts/clarify-scope.md' && tool.status === 'completed'),
  );
  assert.equal(parsed.usage.estimatedCost, 0);
  assert.equal(parsed.usage.currency, 'USD');
  assert.equal(parsed.usage.source, 'external-agent');
  assert.ok(Number.isSafeInteger(parsed.usage.inputTokens) && parsed.usage.inputTokens > 0);
  assert.ok(Number.isSafeInteger(parsed.usage.outputTokens) && parsed.usage.outputTokens > 0);
  assert.equal(parsed.telemetry.model, 'crewos-local-harness');
  assert.ok(Number.isFinite(parsed.telemetry.ttftMs) && parsed.telemetry.ttftMs >= 0);
  assert.ok(Number.isFinite(parsed.telemetry.elapsedMs) && parsed.telemetry.elapsedMs >= parsed.telemetry.ttftMs);

  // Non-clarify-scope step works deterministically too without --pack-dir
  const stepTwo = await executeEvalBridgeTurn(
    { ...request, step: 'design-contract', stepConfig: { id: 'design-contract', label: 'Design Contract', writes: ['outputs'], checks: ['file-exists', 'format'] } },
    { mode: 'harness' },
  );
  assert.match(stepTwo.text, /^#\s+Design Contract/m);
  assert.ok(stepTwo.tools.some((tool) => tool.name === 'write_file' && tool.path === 'outputs/design-contract.md'));

  // Malformed stdin fails cleanly with non-zero exit and empty stdout
  const invalid = await runBridgeProcess(['--mode', 'harness'], 'not-json\n');
  assert.notEqual(invalid.code, 0);
  assert.equal(invalid.stdout, '');
  assert.match(invalid.stderr, /EVAL_BRIDGE_STDIN_JSON_INVALID/);
});

test('eval-bridge --mode live calls OpenAI-compatible 3-tuple endpoint with zero credential leakage', async () => {
  const secretApiKey = 'sk-test-super-secret-do-not-leak-987654'; // privacy-check: allow access-token synthetic fixture
  const captured: { auth?: string; url?: string; body?: Record<string, unknown> } = {};

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      captured.auth = req.headers.authorization;
      captured.url = req.url;
      captured.body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-mock-1',
          model: 'qwen3:8b-local',
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                // Deliberately include the raw API key to verify redaction prevents credential leakage!
                content: `# Delivery Plan\n\nConfirmed rollout plan (echo guard: ${secretApiKey}).`,
              },
            },
          ],
          usage: {
            prompt_tokens: 400,
            completion_tokens: 100,
          },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;

  try {
    const payload = {
      prompt: 'Produce a concise delivery plan for v2.',
      step: 'final',
      stepConfig: { id: 'final', label: 'Final artifact', writes: ['outputs'], checks: ['file-exists', 'format'] },
      revision: 'Highlight rollback triggers.',
      attachments: [{ path: 'inputs/uploads/notes.md', content: 'Rollback trigger: error rate > 2%.', sha256: sha256('Rollback trigger: error rate > 2%.') }],
      agent: {
        id: 'mvp-fullstack-crew-coordinator',
        version: '0.2.8',
        instructions: '# Role\nYou are the CrewOS coordinator.',
        skills: [{ id: 'scope-clarify-and-dispatch', text: '## Skill\nBe concise.', sha256: sha256('## Skill\nBe concise.'), required: true }],
      },
      ownerId: 'u1',
      threadId: 't1',
      taskId: 'k1',
    };

    const result = await runBridgeProcess(['--mode', 'live'], JSON.stringify(payload) + '\n', {
      ...process.env,
      MODEL_BASE_URL: baseUrl,
      MODEL_API_KEY: secretApiKey,
      MODEL_NAME: 'qwen3:8b-local',
      MODEL_INPUT_COST_PER_MILLION: '0.5',
      MODEL_OUTPUT_COST_PER_MILLION: '2.0',
    });

    assert.equal(result.code, 0, `expected exit 0, stderr: ${result.stderr}`);
    assert.equal(result.stderr, '');
    assert.ok(!result.stdout.includes(secretApiKey), 'raw API key must never leak into stdout');
    assert.ok(!result.stderr.includes(secretApiKey), 'raw API key must never leak into stderr');
    assert.equal(captured.url, '/v1/chat/completions');
    assert.equal(captured.auth, `Bearer ${secretApiKey}`);
    assert.equal(captured.body?.model, 'qwen3:8b-local');
    const messages = captured.body?.messages as Array<{ role: string; content: string }>;
    assert.ok(messages[0]!.content.includes('You are the CrewOS coordinator.'));
    assert.ok(messages[0]!.content.includes('scope-clarify-and-dispatch'));
    assert.ok(messages[1]!.content.includes('Highlight rollback triggers.'));
    assert.ok(messages[1]!.content.includes('inputs/uploads/notes.md'));

    const parsed = JSON.parse(result.stdout) as EvalBridgeResponse;
    assert.match(parsed.text, /^# Delivery Plan/);
    assert.ok(parsed.text.includes('[REDACTED_API_KEY]'));
    assert.equal(parsed.usage.inputTokens, 400);
    assert.equal(parsed.usage.outputTokens, 100);
    assert.equal(parsed.usage.estimatedCost, 0.0004);
    assert.equal(parsed.usage.currency, 'USD');
    assert.equal(parsed.usage.source, 'external-agent');
    assert.equal(parsed.telemetry.model, 'qwen3:8b-local');
    assert.ok(parsed.telemetry.ttftMs >= 0);
    assert.ok(parsed.telemetry.elapsedMs >= parsed.telemetry.ttftMs);
    assert.ok(parsed.tools.some((tool) => tool.name === 'skill_read' && tool.skillName === 'scope-clarify-and-dispatch'));
    assert.ok(parsed.tools.some((tool) => tool.name === 'write_file' && tool.path === 'outputs/final.md'));
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('export-eval-candidates reads CrewDb in read-only mode and writes redacted eval-trace JSONL rows', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'crewos-eval-candidates-test-'));
  try {
    const dbPath = path.join(tmp, 'crewos.db');
    const db = new CrewDb(dbPath);
    const project = db.createProject({
      title: 'Internal Billing Portal',
      demand: 'Build a billing page; contact alice@example.com or 13812345678 in chat oc_1234567890ab.',
      chatId: 'oc_1234567890ab',
      rootId: 'om_root987654321',
      ownerId: 'on_owner987654321',
      packId: 'mvp-fullstack-crew',
      packVersion: '0.2.8',
      packHash: sha256('pack'),
      entryNodeId: 'clarify_scope',
      budgetLimitUsd: 2.5,
      stepLimitUsd: 0.45,
    });
    db.setProjectState(project.id, 'design_contract', 'failed', 'Token Bearer eyJhbGciOiJIUzI1NiJ9.abcdef12345 rejected by ou_9876543210xy'); // privacy-check: allow credential synthetic fixture

    db.raw
      .prepare(
        `INSERT INTO eval_candidates (
          id, pack_id, project_id, failed_node_id, agent_id, demand_snapshot,
          bad_output_excerpt, human_reject_reason, exported_to_yaml, created_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        'cand-001',
        'mvp-fullstack-crew',
        project.id,
        'clarify_scope',
        'coordinator',
        'Design auth flow using api_key=superSecretVal99 and key sk-ant-secretvalue12345678 for user ou_1122334455aa.', // privacy-check: allow access-token synthetic fixture
        'Hardcoded password=myPassword123',
        'Rejected by on_9988776655zz (bob@corp.test): missed acceptance criteria.',
        0,
        '2026-12-06T10:00:00.000Z',
      );
    // Flush WAL into main DB and close so we can hash exact file bytes before/after read-only export.
    db.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();

    const dbBytesBefore = await readFile(dbPath);
    const dbHashBefore = sha256(dbBytesBefore);

    const outJsonl = path.join(tmp, 'candidates.jsonl');
    const summary = await exportEvalCandidates({ dbPath, outPath: outJsonl, limit: 10 });
    assert.equal(summary.exportedCount, 2);
    assert.equal(summary.sources.evalCandidates, 1);
    assert.equal(summary.sources.failedProjects, 1);

    // SQLite DB must not be modified at all.
    const dbHashAfter = sha256(await readFile(dbPath));
    assert.equal(dbHashAfter, dbHashBefore);

    const rawJsonl = await readFile(outJsonl, 'utf8');
    // Assert zero secret / PII leakage anywhere in the output file.
    for (const forbidden of [
      'superSecretVal99',
      'sk-ant-secretvalue12345678', // privacy-check: allow access-token synthetic fixture
      'ou_1122334455aa',
      'on_9988776655zz',
      'oc_1234567890ab',
      'ou_9876543210xy',
      'alice@example.com',
      'bob@corp.test',
      '13812345678',
      'eyJhbGciOiJIUzI1NiJ9.abcdef12345',
    ]) {
      assert.ok(!rawJsonl.includes(forbidden), `expected sensitive string to be redacted: ${forbidden}`);
    }

    const lines = rawJsonl.trim().split('\n');
    assert.equal(lines.length, 2);
    const rows = lines.map((line) => JSON.parse(line) as EvalTraceCandidateRow);

    const first = rows[0]!;
    assert.equal(first.id, 'cand-cand-001');
    assert.equal(first.l1Assertions.expectedStatus, 'completed');
    assert.ok(first.l1Assertions.checks.length >= 2);
    assert.equal(first.metadata.packId, 'mvp-fullstack-crew');
    assert.equal(first.metadata.packVersion, '0.2.8');
    assert.equal(first.metadata.nodeId, 'clarify_scope');
    assert.equal(first.metadata.roleId, 'coordinator');
    assert.ok(first.metadata.reason.includes('[REDACTED_FEISHU_ID]'));
    assert.ok(first.metadata.reason.includes('[REDACTED_EMAIL]'));

    // Verify CLI `--limit 1` works cleanly.
    const limitedOut = path.join(tmp, 'limited.jsonl');
    const { stdout } = await execFileAsync(process.execPath, [
      cliEntry,
      'export-eval-candidates',
      dbPath,
      limitedOut,
      '--limit',
      '1',
    ]);
    const limitedSummary = JSON.parse(stdout) as { exportedCount: number };
    assert.equal(limitedSummary.exportedCount, 1);
    assert.equal((await readFile(limitedOut, 'utf8')).trim().split('\n').length, 1);

    // Sanity-check standalone redaction helper
    assert.equal(redactSensitiveText('Bearer secretToken12345'), 'Bearer [REDACTED_TOKEN]');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
