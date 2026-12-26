import { validateAcceptanceSpec, type AcceptanceSpec, type AcceptanceRequest } from './delivery-acceptance.js';

export type AcceptancePolicy = 'basic' | 'probe' | 'release';

/** Draft, publication and audit must agree; offline workflows without a probe keep the original contract. */
export function validateAcceptancePlan(spec: AcceptanceSpec, policy: AcceptancePolicy = 'basic'): void {
  if (policy === 'basic') validateAcceptanceSpec(spec);
  else validateAuditSpec(spec, policy === 'release');
}

function checksValue({ expect }: AcceptanceRequest) {
  const j = expect.json;
  return Boolean(expect.textIncludes?.trim() || j?.equals !== undefined || j?.includes?.trim() || j?.length !== undefined);
}

/** The public evaluation CLI also supports simple health checks. A release needs stronger evidence. */
export function validateAuditSpec(spec: AcceptanceSpec, persistent: boolean): void {
  validateAcceptanceSpec(spec);
  const reject = () => { throw new Error('ACCEPTANCE_SPEC_INVALID'); };
  if (spec.phases.length > 6 || Buffer.byteLength(JSON.stringify(spec)) > 96 * 1024) reject();
  let count = 0;
  let written = false, restarted = false, read = false, restored = false, denied = false;
  for (const phase of spec.phases) {
    if (phase.restart !== undefined && typeof phase.restart !== 'boolean') reject();
    if (phase.restart && written) restarted = true;
    for (const req of phase.requests) {
      if (++count > 64 || typeof req.path !== 'string' || /^\/\/|[\x00-\x20#]/.test(req.path)
        || (req.method === 'GET' && req.body !== undefined)
        || (req.requiresRestart !== undefined && typeof req.requiresRestart !== 'boolean')) reject();
      if (req.headers !== undefined && (!req.headers || typeof req.headers !== 'object' || Array.isArray(req.headers)
        || Object.entries(req.headers).some(([key, value]) => !/^[a-z0-9-]{1,80}$/i.test(key)
          || /^(?:host|connection|transfer-encoding|content-length|upgrade|expect)$/i.test(key)
          || typeof value !== 'string' || /[\x00-\x1f]/.test(value)))) reject();
      if (req.required === false) continue;
      const status = req.expect.status !== undefined ? [req.expect.status] : req.expect.statusIn ?? [];
      const success = status.length > 0 && status.every(code => code >= 200 && code < 300);
      if (status.length && status.every(code => code >= 400 && code < 500)) denied = true;
      if (success && req.method !== 'GET') written = true;
      if (success && req.method === 'GET' && checksValue(req)) {
        read = true;
        if (restarted && req.requiresRestart !== false && req.path !== '/') restored = true;
      }
    }
  }
  if (!read || (persistent && !(written && restored && denied))) throw new Error('ACCEPTANCE_COVERAGE_MISSING');
}
