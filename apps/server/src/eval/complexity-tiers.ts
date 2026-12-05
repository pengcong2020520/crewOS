import { pathToFileURL } from 'node:url';
import { runDeliveryAcceptance, trustedLocalFixtureMode,
  type AcceptanceExecutionMode, type AcceptanceRunResult, type AcceptanceSpec } from './delivery-acceptance.js';

export const tierCaseSetVersion = 'f3-complexity-v1';
export const tierAcceptanceVersion = 'deterministic-v1';
export type Tier = 'simple' | 'medium' | 'complex';
export type TierVerdict = 'passed' | 'failed' | 'unevaluable';

export interface TierDefinition {
  tier: Tier;
  title: string;
  requirement: string;
  complexityMarkers: string[];
  acceptance: AcceptanceSpec;
  liveChecks: string[];
}

const simple: AcceptanceSpec = {
  schemaVersion: 1,
  id: 'f3-simple-status-board',
  title: 'Simple status board',
  phases: [{
    name: 'boot',
    requests: [
      { id: 'page', description: 'serves a page with the declared app title element',
        method: 'GET', path: '/', expect: { status: 200, textIncludes: 'id="app-title"' } },
      { id: 'status', description: 'reports a JSON health payload with ok=true and a string service name',
        method: 'GET', path: '/api/status', expect: { status: 200,
          json: { path: 'ok', equals: true }, headerEquals: { 'content-type': 'application/json' } } },
      { id: 'status_service', description: 'names the delivered service',
        method: 'GET', path: '/api/status', expect: { status: 200, json: { path: 'service', type: 'string' } } },
      { id: 'not_found', description: 'returns 404 for an unknown path',
        method: 'GET', path: '/missing', expect: { status: 404 } },
    ],
  }],
};

const medium: AcceptanceSpec = {
  schemaVersion: 1,
  id: 'f3-medium-guestbook',
  title: 'Medium guestbook',
  phases: [
    {
      name: 'write',
      requests: [
        { id: 'page', description: 'serves the guestbook form',
          method: 'GET', path: '/', expect: { status: 200, textIncludes: 'id="entry-form"' } },
        { id: 'create', description: 'accepts a valid entry over the JSON API',
          method: 'POST', path: '/api/entries', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Ada', message: 'first' }),
          expect: { status: 201, json: { path: 'ok', equals: true } } },
        { id: 'missing_field', description: 'rejects an entry with empty required fields',
          method: 'POST', path: '/api/entries', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: '', message: '' }),
          expect: { status: 400, json: { path: 'error', equals: 'missing_field' } } },
        { id: 'invalid_json', description: 'rejects a malformed JSON body',
          method: 'POST', path: '/api/entries', headers: { 'content-type': 'application/json' },
          body: 'not-json', expect: { status: 400 } },
        { id: 'idempotent_create', description: 'creates once for the first idempotency key',
          method: 'POST', path: '/api/entries',
          headers: { 'content-type': 'application/json', 'idempotency-key': 'dup' },
          body: JSON.stringify({ name: 'Ada', message: 'second' }),
          expect: { status: 201 } },
        { id: 'idempotent_replay', description: 'replays the same idempotency key without a duplicate row',
          method: 'POST', path: '/api/entries',
          headers: { 'content-type': 'application/json', 'idempotency-key': 'dup' },
          body: JSON.stringify({ name: 'Ada', message: 'second' }),
          expect: { status: 200, json: { path: 'duplicate', equals: true } } },
        { id: 'list', description: 'lists exactly the two created entries',
          method: 'GET', path: '/api/entries',
          expect: { status: 200, json: { path: 'entries', type: 'array', length: 2 } } },
        { id: 'list_first', description: 'preserves the first entry fields',
          method: 'GET', path: '/api/entries',
          expect: { status: 200, json: { path: 'entries.0.name', equals: 'Ada' } } },
        { id: 'delete_forbidden', description: 'forbids deletes without the owner token',
          method: 'DELETE', path: '/api/entries', expect: { status: 403 } },
      ],
    },
    {
      name: 'restart',
      restart: true,
      requests: [
        { id: 'persisted', description: 'keeps entries after a process restart',
          method: 'GET', path: '/api/entries',
          expect: { status: 200, json: { path: 'entries', type: 'array', length: 2 } } },
        { id: 'delete_authorized', description: 'allows the owner to delete all entries',
          method: 'DELETE', path: '/api/entries', headers: { 'x-owner-token': 'owner-secret' },
          expect: { status: 200 }, requiresRestart: false },
        { id: 'deleted', description: 'reflects the delete immediately',
          method: 'GET', path: '/api/entries',
          expect: { status: 200, json: { path: 'entries', type: 'array', length: 0 } }, requiresRestart: false },
      ],
    },
  ],
};

const complex: AcceptanceSpec = {
  schemaVersion: 1,
  id: 'f3-complex-task-queue',
  title: 'Complex constrained task queue',
  phases: [
    {
      name: 'rules',
      requests: [
        { id: 'page', description: 'serves the task console',
          method: 'GET', path: '/', expect: { status: 200, textIncludes: 'id="task-console"' } },
        { id: 'create_design', description: 'creates a high-priority task',
          method: 'POST', path: '/api/tasks', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: 'design', title: 'Design', priority: 5 }),
          expect: { status: 201, json: { path: 'task.status', equals: 'open' } } },
        { id: 'create_build', description: 'creates a dependent high-priority task',
          method: 'POST', path: '/api/tasks', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: 'build', title: 'Build', priority: 4, dependsOn: 'design' }),
          expect: { status: 201 } },
        { id: 'priority_capacity', description: 'rejects a third active high-priority task',
          method: 'POST', path: '/api/tasks', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: 'audit', title: 'Audit', priority: 5, dependsOn: 'build' }),
          expect: { status: 409, json: { path: 'error', equals: 'priority_capacity' } } },
        { id: 'create_low', description: 'still accepts a low-priority task under capacity pressure',
          method: 'POST', path: '/api/tasks', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: 'docs', title: 'Docs', priority: 2 }),
          expect: { status: 201 } },
        { id: 'invalid_title', description: 'rejects an empty title',
          method: 'POST', path: '/api/tasks', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: 'bad1', title: '', priority: 3 }), expect: { status: 400 } },
        { id: 'invalid_priority', description: 'rejects an out-of-range priority',
          method: 'POST', path: '/api/tasks', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: 'bad2', title: 'Bad', priority: 9 }), expect: { status: 400 } },
        { id: 'complete_forbidden', description: 'forbids completing a task without the owner token',
          method: 'PATCH', path: '/api/tasks/build/complete', expect: { status: 403 } },
        { id: 'dependency_block', description: 'refuses to complete a task whose dependency is open',
          method: 'PATCH', path: '/api/tasks/build/complete', headers: { 'x-owner-token': 'owner-secret' },
          expect: { status: 409, json: { path: 'error', equals: 'dependency_incomplete' } } },
        { id: 'complete_design', description: 'completes the dependency',
          method: 'PATCH', path: '/api/tasks/design/complete', headers: { 'x-owner-token': 'owner-secret' },
          expect: { status: 200, json: { path: 'task.status', equals: 'done' } } },
        { id: 'reuse_capacity', description: 'lets a new high-priority task in after capacity is freed',
          method: 'POST', path: '/api/tasks', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: 'audit', title: 'Audit', priority: 5, dependsOn: 'build' }),
          expect: { status: 201 } },
        { id: 'complete_build', description: 'completes the dependent task once its dependency is done',
          method: 'PATCH', path: '/api/tasks/build/complete', headers: { 'x-owner-token': 'owner-secret' },
          expect: { status: 200, json: { path: 'task.status', equals: 'done' } } },
        { id: 'already_done', description: 'rejects completing an already-done task',
          method: 'PATCH', path: '/api/tasks/build/complete', headers: { 'x-owner-token': 'owner-secret' },
          expect: { status: 409, json: { path: 'error', equals: 'already_done' } } },
        { id: 'idempotent_create', description: 'creates once for a first idempotency key',
          method: 'POST', path: '/api/tasks',
          headers: { 'content-type': 'application/json', 'idempotency-key': 'k-memo' },
          body: JSON.stringify({ id: 'memo', title: 'Memo', priority: 1 }), expect: { status: 201 } },
        { id: 'idempotent_replay', description: 'replays the idempotency key without a duplicate task',
          method: 'POST', path: '/api/tasks',
          headers: { 'content-type': 'application/json', 'idempotency-key': 'k-memo' },
          body: JSON.stringify({ id: 'memo', title: 'Memo', priority: 1 }),
          expect: { status: 200, json: { path: 'duplicate', equals: true } } },
        { id: 'list', description: 'lists the five distinct tasks',
          method: 'GET', path: '/api/tasks',
          expect: { status: 200, json: { path: 'tasks', type: 'array', length: 5 } } },
      ],
    },
    {
      name: 'restart',
      restart: true,
      requests: [
        { id: 'persisted_status', description: 'keeps completion state after a restart',
          method: 'GET', path: '/api/tasks/design',
          expect: { status: 200, json: { path: 'task.status', equals: 'done' } } },
        { id: 'persisted_list', description: 'keeps the task set after a restart',
          method: 'GET', path: '/api/tasks',
          expect: { status: 200, json: { path: 'tasks', type: 'array', length: 5 } } },
        { id: 'delete_forbidden', description: 'forbids deletes without the owner token',
          method: 'DELETE', path: '/api/tasks/docs', expect: { status: 403 }, requiresRestart: false },
        { id: 'delete_authorized', description: 'allows the owner to delete a task',
          method: 'DELETE', path: '/api/tasks/docs', headers: { 'x-owner-token': 'owner-secret' },
          expect: { status: 200 }, requiresRestart: false },
        { id: 'deleted', description: 'returns 404 for the deleted task',
          method: 'GET', path: '/api/tasks/docs', expect: { status: 404 }, requiresRestart: false },
        { id: 'unknown', description: 'returns 404 for an unknown path',
          method: 'GET', path: '/missing', expect: { status: 404 }, requiresRestart: false },
      ],
    },
  ],
};

export const tierDefinitions: Readonly<Record<Tier, TierDefinition>> = {
  simple: {
    tier: 'simple',
    title: 'Status board',
    requirement: 'Deliver a page and a read-only JSON health endpoint with a 404 path.',
    complexityMarkers: ['single-page UI', 'read-only API', 'explicit not-found'],
    acceptance: simple,
    liveChecks: ['Feishu gate card and preview URL reachable from the owner tenant'],
  },
  medium: {
    tier: 'medium',
    title: 'Guestbook',
    requirement: 'Deliver a UI, a JSON write/list API, disk persistence, validation and an owner-only delete.',
    complexityMarkers: ['UI plus API', 'disk persistence across restart', 'error paths', 'idempotency',
      'owner authorization'],
    acceptance: medium,
    liveChecks: ['Feishu delivery-doc sync', 'Docker preview launch and health probe'],
  },
  complex: {
    tier: 'complex',
    title: 'Constrained task queue',
    requirement: 'Deliver a task queue where dependency order, priority capacity, idempotency, owner-only '
      + 'completion/deletion and disk persistence all constrain each other.',
    complexityMarkers: ['mutually constraining rules', 'dependency ordering', 'capacity limits',
      'idempotency', 'restart durability', 'authorization'],
    acceptance: complex,
    liveChecks: ['Real model execution', 'Feishu delivery-doc sync', 'Docker preview launch'],
  },
};

export interface TierResult {
  tier: Tier;
  title: string;
  requirement: string;
  complexityMarkers: string[];
  acceptance: AcceptanceRunResult;
  deliveryVerdict: TierVerdict;
  endToEndVerdict: TierVerdict;
  endToEndReason: TierEndToEndReason | null;
  executionMode: AcceptanceExecutionMode;
  proves: string;
  liveEvidence: 'unevaluable';
  untested: string[];
}

export type TierEndToEndReason = 'LIVE_EVIDENCE_MISSING';

export interface TierRunOptions {
  trust: AcceptanceExecutionMode;
  entry?: string;
  requestTimeoutMs?: number;
  bootTimeoutMs?: number;
}

const provesFixtures = 'trusted local fixture acceptance only; not real-model generation, not an isolation '
  + 'boundary, and not evidence that a model completed the complex task';

export function tierAcceptance(tier: Tier): AcceptanceSpec {
  return tierDefinitions[tier].acceptance;
}

export async function evaluateTier(tier: Tier, artifactsDir: string, options: TierRunOptions): Promise<TierResult> {
  if (options.trust !== trustedLocalFixtureMode) throw new Error('ACCEPTANCE_TRUST_REQUIRED');
  const definition = tierDefinitions[tier];
  const acceptance = await runDeliveryAcceptance({ artifactsDir, spec: definition.acceptance,
    trust: options.trust, ...(options.entry ? { entry: options.entry } : {}),
    ...(options.requestTimeoutMs ? { requestTimeoutMs: options.requestTimeoutMs } : {}),
    ...(options.bootTimeoutMs ? { bootTimeoutMs: options.bootTimeoutMs } : {}) });
  return { tier, title: definition.title, requirement: definition.requirement,
    complexityMarkers: [...definition.complexityMarkers], acceptance,
    deliveryVerdict: acceptance.verdict, endToEndVerdict: 'unevaluable',
    endToEndReason: 'LIVE_EVIDENCE_MISSING',
    executionMode: trustedLocalFixtureMode, proves: provesFixtures,
    liveEvidence: 'unevaluable', untested: [...definition.liveChecks] };
}

export interface TierSummary { caseSetVersion: string; acceptanceVersion: string;
  executionMode: AcceptanceExecutionMode; proves: string;
  delivery: Record<TierVerdict, number>;
  endToEnd: Record<TierVerdict, number>;
  endToEndReason: TierEndToEndReason;
  results: TierResult[];
}

function countVerdicts(verdicts: TierVerdict[]): Record<TierVerdict, number> {
  const counts: Record<TierVerdict, number> = { passed: 0, failed: 0, unevaluable: 0 };
  for (const verdict of verdicts) counts[verdict]++;
  return counts;
}

export function summarizeTiers(results: TierResult[]): TierSummary {
  return { caseSetVersion: tierCaseSetVersion, acceptanceVersion: tierAcceptanceVersion,
    executionMode: trustedLocalFixtureMode, proves: provesFixtures,
    delivery: countVerdicts(results.map((result) => result.deliveryVerdict)),
    endToEnd: countVerdicts(results.map((result) => result.endToEndVerdict)),
    endToEndReason: 'LIVE_EVIDENCE_MISSING', results };
}

function main(argv: string[]): void {
  const options = new Map<string, string>();
  const valueFlags = new Set(['--artifacts', '--tier', '--entry']);
  const booleanFlags = new Set(['--trusted-local-fixtures']);
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]!;
    if (booleanFlags.has(key)) {
      if (options.has(key)) throw new Error('TIER_ARGUMENT_INVALID');
      options.set(key, 'true');
      continue;
    }
    if (!valueFlags.has(key) || options.has(key)) throw new Error('TIER_ARGUMENT_INVALID');
    const value = argv[++i];
    if (!value || value.startsWith('--')) throw new Error('TIER_ARGUMENT_INVALID');
    options.set(key, value);
  }
  const artifacts = options.get('--artifacts');
  const requested = options.get('--tier') ?? 'all';
  if (!artifacts) throw new Error('TIER_ARGUMENT_INVALID');
  if (requested !== 'all' && !Object.hasOwn(tierDefinitions, requested)) throw new Error('TIER_ARGUMENT_INVALID');
  if (!options.has('--trusted-local-fixtures')) {
    process.stderr.write('TIER_TRUST_REQUIRED: eval:tiers runs published server code with the local Node runtime '
      + 'and only accepts trusted local fixtures. Review the artifacts, then pass --trusted-local-fixtures. '
      + 'For real Agent artifacts use the isolated container acceptance path instead.\n');
    process.exitCode = 1;
    return;
  }
  const tiers: Tier[] = requested === 'all' ? ['simple', 'medium', 'complex'] : [requested as Tier];
  void (async () => {
    const results: TierResult[] = [];
    for (const tier of tiers) {
      results.push(await evaluateTier(tier, artifacts, { trust: trustedLocalFixtureMode,
        ...(options.has('--entry') ? { entry: options.get('--entry')! } : {}) }));
    }
    const summary = summarizeTiers(results);
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    if (summary.delivery.failed || summary.delivery.unevaluable) process.exitCode = 2;
  })().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error && /^(?:TIER|ACCEPTANCE)_[A-Z_]+$/.test(error.message)
      ? error.message : 'TIER_EVALUATION_ERROR'}\n`);
    process.exitCode = 1;
  });
}

if (process.argv[1] === '-' || (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch (error) {
    process.stderr.write(`${error instanceof Error && /^(?:TIER|ACCEPTANCE)_[A-Z_]+$/.test(error.message)
      ? error.message : 'TIER_EVALUATION_ERROR'}\n`);
    process.exitCode = 1;
  }
}
