import { lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { modelToolDefinitionHash } from '../agents/model-response-broker.js';
import type { EgressReceipt } from '../gateway/egress-lease-store.js';

function check(value: unknown): asserts value {
  if (!value) throw new Error('PI_FINAL_BIFROST_MISMATCH');
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

/** Optional corroboration for the one more local pair case. A missing ledger
 * row alone never proves that the provider was not called. */
export function verifyBifrostRejection(file: string, leaseId: string, model: string,
  receipts: EgressReceipt[], dispatched: string, failed: string, expiresAt: number) {
  const stat = lstatSync(file);
  check(stat.isFile() && !(stat.mode & 0o022));
  const db = new DatabaseSync(file, { readOnly: true });
  const name = 'attempt-' + leaseId;
  try {
    db.exec('PRAGMA trusted_schema = OFF; BEGIN');
    check(db.prepare("SELECT type FROM sqlite_master WHERE name='logs'").get()?.type === 'table');
    // Match in both directions. Reject a reused or renamed key. Do not select
    // request bodies, response text, keys, or headers from the gateway.
    const logs = db.prepare(`SELECT id, timestamp, virtual_key_id, virtual_key_name,
      provider, model, object_type, status, number_of_retries, fallback_index,
      prompt_tokens, completion_tokens, cached_read_tokens, error_details, attempt_trail
      FROM logs WHERE virtual_key_name=? OR virtual_key_id IN
      (SELECT virtual_key_id FROM logs WHERE virtual_key_name=?)
      ORDER BY timestamp LIMIT ?`).all(name, name, receipts.length + 2);
    check(logs.length === receipts.length + 1);
    const ids = new Set<string>();
    let prior = -Infinity;
    for (const [i, row] of logs.entries()) {
      check(typeof row.id === 'string' && uuid.test(row.id) && !ids.has(row.id)
        && row.virtual_key_name === name && typeof row.virtual_key_id === 'string'
        && uuid.test(row.virtual_key_id) && row.virtual_key_id === logs[0]?.virtual_key_id
        && row.provider === 'opencode-go' && row.model === model && row.object_type === 'responses_stream'
        && row.number_of_retries === 0 && row.fallback_index === 0);
      ids.add(row.id);
      check(typeof row.timestamp === 'string'
        && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{1,9}\+00:00$/.test(row.timestamp));
      const time = Date.parse(row.timestamp.replace(' ', 'T'));
      check(time > prior && time >= Date.parse(dispatched) && time <= Date.parse(failed) && time < expiresAt);
      prior = time;
      const trail = JSON.parse(String(row.attempt_trail));
      check(Array.isArray(trail) && trail.length === 1 && trail[0]?.attempt === 0
        && trail[0].triggered_rotation === false);
      const receipt = receipts[i];
      if (receipt) {
        check(row.status === 'success' && row.error_details === '' && receipt.balanceCostUsd === 0
          && row.prompt_tokens === receipt.inputTokens && row.completion_tokens === receipt.outputTokens
          && row.cached_read_tokens === receipt.cacheReadTokens);
      } else {
        const err = JSON.parse(String(row.error_details));
        check(row.status === 'error' && row.prompt_tokens === 0 && row.completion_tokens === 0
          && row.cached_read_tokens === 0 && err?.is_bifrost_error === false && err.status_code === 400
          && err.error?.code === 'EGRESS_BODY_TOO_LARGE' && err.error.message === err.error.code
          && trail[0].failure_class === 'caller_fault' && trail[0].status_code === 400);
      }
    }
    return { rejectedOrdinal: logs.length, rejection: 'EGRESS_BODY_TOO_LARGE',
      gatewayProofSha256: modelToolDefinitionHash(logs) };
  } finally { db.close(); }
}
