import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { CrewDb } from '../store/db.js';
import { applyAcpUnknownReconciliation, inspectAcpUnknownReconciliation,
  type AcpReconciliationInput } from './acp-unknown-reconciliation.js';

function main(): void {
  const [command, ...args] = process.argv.slice(2);
  if (!['dry-run', 'apply'].includes(command ?? '')) throw new Error('Usage: runtime:reconcile dry-run|apply --db=ABS --attempt=UUID --workspace-root=ABS --anchor=ABS --final=ABS --observation=ABS --session-count=N --attested-by=NAME [--plan=SHA256]');
  const options = new Map<string, string>();
  for (const arg of args) {
    const match = /^--([a-z-]+)=(.+)$/.exec(arg);
    if (!match || options.has(match[1]!)) throw new Error('RECONCILE_ARGUMENT_INVALID');
    options.set(match[1]!, match[2]!);
  }
  const allowed = new Set(['db', 'attempt', 'workspace-root', 'anchor', 'final', 'observation', 'session-count', 'attested-by', 'plan']);
  if ([...options.keys()].some(key => !allowed.has(key)) || [...allowed].filter(key => key !== 'plan').some(key => !options.has(key))) {
    throw new Error('RECONCILE_ARGUMENT_INVALID');
  }
  if (command === 'apply' ? !options.has('plan') : options.has('plan')) throw new Error('RECONCILE_ARGUMENT_INVALID');
  const dbPath = options.get('db')!;
  if (!path.isAbsolute(dbPath) || !existsSync(dbPath)) throw new Error('RECONCILE_DB_INVALID');
  const input: AcpReconciliationInput = {
    attemptId: options.get('attempt')!, workspaceRoot: options.get('workspace-root')!,
    anchorJsonPath: options.get('anchor')!, finalJsonPath: options.get('final')!,
    observationPath: options.get('observation')!,
    attestedSessionCount: Number(options.get('session-count')), attestedBy: options.get('attested-by')!,
  };
  if (![input.workspaceRoot, input.anchorJsonPath, input.finalJsonPath, input.observationPath].every(path.isAbsolute)) {
    throw new Error('RECONCILE_PATH_INVALID');
  }
  if (command === 'dry-run') {
    // Opening through CrewDb would run schema setup. Dry run uses SQLite's read-only mode.
    const db = new DatabaseSync(realpathSync(dbPath), { readOnly: true });
    try { console.log(JSON.stringify({ mode: 'dry-run', ...inspectAcpUnknownReconciliation({ raw: db }, input) })); }
    finally { db.close(); }
  } else {
    const db = new CrewDb(realpathSync(dbPath));
    try { console.log(JSON.stringify({ mode: 'apply',
      ...applyAcpUnknownReconciliation(db, input, options.get('plan')!) })); }
    finally { db.close(); }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) {
    // No raw supplier JSON, local receipts, paths or credentials enter standard output.
    console.error(error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message)
      ? error.message : 'RECONCILE_FAILED');
    process.exitCode = 1;
  }
}
