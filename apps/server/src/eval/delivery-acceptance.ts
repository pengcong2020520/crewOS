import { spawn } from 'node:child_process';
import { cp, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const acceptanceSchemaVersion = 1;
export const trustedLocalFixtureMode = 'trusted-local-fixtures';
export type AcceptanceExecutionMode = typeof trustedLocalFixtureMode;
export type AcceptanceVerdict = 'passed' | 'failed' | 'unevaluable';
export type JsonExpectationType = 'array' | 'object' | 'string' | 'number' | 'boolean';

export interface AcceptanceExpectation {
  status?: number;
  statusIn?: number[];
  json?: {
    path: string;
    equals?: unknown;
    notEquals?: unknown;
    type?: JsonExpectationType;
    length?: number;
    includes?: string;
  };
  textIncludes?: string;
  headerEquals?: Record<string, string>;
}

export interface AcceptanceRequest {
  id: string;
  description: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  headers?: Record<string, string>;
  body?: string;
  expect: AcceptanceExpectation;
  required?: boolean;
  /** Only false for checks that can run without the process restart. Defaults to restart-dependent. */
  requiresRestart?: boolean;
}

export interface AcceptancePhase {
  name: string;
  restart?: boolean;
  requests: AcceptanceRequest[];
}

export interface AcceptanceSpec {
  schemaVersion: 1;
  id: string;
  title: string;
  phases: AcceptancePhase[];
}

export interface AcceptanceCheckResult {
  id: string;
  phase: string;
  description: string;
  required: boolean;
  status: 'passed' | 'failed' | 'unevaluable';
  reasonCode: string;
  observed: { method: string; path: string; status?: number; durationMs: number; sample?: string };
}

export interface AcceptanceRunResult {
  schemaVersion: 1;
  specId: string;
  title: string;
  verdict: AcceptanceVerdict;
  checks: AcceptanceCheckResult[];
  failedRequired: string[];
  app: { entry: string; restarts: number; stdoutTail: string };
  infrastructureError?: string;
}

export interface AcceptanceRunInput {
  artifactsDir: string;
  spec: AcceptanceSpec;
  trust: AcceptanceExecutionMode;
  entry?: string;
  requestTimeoutMs?: number;
  bootTimeoutMs?: number;
  dataDir?: string;
}

const identifier = /^[a-z][a-z0-9_-]{0,80}$/;

function validExpectation(expect: AcceptanceExpectation): boolean {
  if (!expect || typeof expect !== 'object' || Array.isArray(expect)) return false;
  const statusCode = (value: number) => Number.isSafeInteger(value) && value >= 100 && value <= 599;
  const { status, statusIn, textIncludes, headerEquals, json } = expect;
  if (status !== undefined && !statusCode(status)) return false;
  if (statusIn !== undefined && (!Array.isArray(statusIn) || !statusIn.length || !statusIn.every(statusCode))) return false;
  if (textIncludes !== undefined && (typeof textIncludes !== 'string' || !textIncludes.length)) return false;
  if (headerEquals !== undefined && (!headerEquals || typeof headerEquals !== 'object' || Array.isArray(headerEquals)
    || !Object.keys(headerEquals).length || Object.entries(headerEquals).some(([name, value]) =>
      !name.trim() || typeof value !== 'string'))) return false;
  if (json !== undefined) {
    if (!json || typeof json !== 'object' || typeof json.path !== 'string') return false;
    if (json.type !== undefined && !['array', 'object', 'string', 'number', 'boolean'].includes(json.type)) return false;
    if (json.length !== undefined && (!Number.isSafeInteger(json.length) || json.length < 0)) return false;
    if (json.includes !== undefined && (typeof json.includes !== 'string' || !json.includes.length)) return false;
    if (!json.path && json.equals === undefined && json.notEquals === undefined && json.type === undefined
      && json.includes === undefined && json.length === undefined) return false;
  }
  return [status, statusIn, textIncludes, headerEquals, json].some(value => value !== undefined);
}

export function validateAcceptanceSpec(spec: AcceptanceSpec): void {
  if (spec?.schemaVersion !== acceptanceSchemaVersion || !identifier.test(spec.id) || !spec.title.trim()) {
    throw new Error('ACCEPTANCE_SPEC_INVALID');
  }
  if (!Array.isArray(spec.phases) || !spec.phases.length) throw new Error('ACCEPTANCE_SPEC_INVALID');
  const seen = new Set<string>();
  let hasRequired = false;
  let first = true;
  for (const phase of spec.phases) {
    if (!identifier.test(phase.name) || !Array.isArray(phase.requests) || !phase.requests.length) {
      throw new Error('ACCEPTANCE_SPEC_INVALID');
    }
    if (phase.restart && first) throw new Error('ACCEPTANCE_SPEC_INVALID');
    first = false;
    for (const request of phase.requests) {
      if (!identifier.test(request.id) || seen.has(request.id) || !request.description.trim()) {
        throw new Error('ACCEPTANCE_SPEC_INVALID');
      }
      seen.add(request.id);
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) {
        throw new Error('ACCEPTANCE_SPEC_INVALID');
      }
      if (!request.path.startsWith('/') || request.path.includes('\\') || request.path.length > 200) {
        throw new Error('ACCEPTANCE_SPEC_INVALID');
      }
      if (request.body !== undefined && (typeof request.body !== 'string' || request.body.length > 100_000)) {
        throw new Error('ACCEPTANCE_SPEC_INVALID');
      }
      if ((request.required !== undefined && typeof request.required !== 'boolean') || !validExpectation(request.expect)) {
        throw new Error('ACCEPTANCE_SPEC_INVALID');
      }
      if (request.required !== false) hasRequired = true;
    }
  }
  if (!hasRequired) throw new Error('ACCEPTANCE_SPEC_INVALID');
}

function readJsonPath(value: unknown, pointer: string): { found: boolean; value?: unknown } {
  if (!pointer) return { found: true, value };
  let cursor: unknown = value;
  for (const raw of pointer.split('.')) {
    const key = raw.trim();
    if (!key) return { found: false };
    if (Array.isArray(cursor)) {
      if (!/^\d+$/.test(key)) return { found: false };
      const index = Number(key);
      if (index >= cursor.length) return { found: false };
      cursor = cursor[index];
    } else if (cursor && typeof cursor === 'object') {
      if (!Object.prototype.hasOwnProperty.call(cursor, key)) return { found: false };
      cursor = (cursor as Record<string, unknown>)[key];
    } else return { found: false };
  }
  return { found: true, value: cursor };
}

function matchesJson(expectation: NonNullable<AcceptanceExpectation['json']>, body: string): string | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return 'JSON_BODY_INVALID'; }
  const target = readJsonPath(parsed, expectation.path);
  if (!target.found) return 'JSON_PATH_MISSING';
  if (expectation.equals !== undefined && JSON.stringify(target.value) !== JSON.stringify(expectation.equals)) {
    return 'JSON_VALUE_MISMATCH';
  }
  if (expectation.notEquals !== undefined && JSON.stringify(target.value) === JSON.stringify(expectation.notEquals)) {
    return 'JSON_VALUE_MISMATCH';
  }
  if (expectation.type !== undefined) {
    const actual = target.value === null ? 'null' : Array.isArray(target.value) ? 'array' : typeof target.value;
    if (actual !== expectation.type) return 'JSON_TYPE_MISMATCH';
  }
  if (expectation.length !== undefined) {
    if (!Array.isArray(target.value) && typeof target.value !== 'string') return 'JSON_TYPE_MISMATCH';
    if (target.value.length !== expectation.length) return 'JSON_LENGTH_MISMATCH';
  }
  if (expectation.includes !== undefined && (typeof target.value !== 'string' || !target.value.includes(expectation.includes))) {
    return 'JSON_VALUE_MISMATCH';
  }
  return undefined;
}

function sample(value: string): string {
  return value.length > 400 ? `${value.slice(0, 400)}…` : value;
}

export function evaluateAcceptanceResponse(request: AcceptanceRequest, response: Response, text: string): string | undefined {
  const expectation = request.expect;
  if (expectation.status !== undefined && response.status !== expectation.status) return 'STATUS_MISMATCH';
  if (expectation.statusIn && !expectation.statusIn.includes(response.status)) return 'STATUS_MISMATCH';
  if (expectation.json) {
    const reason = matchesJson(expectation.json, text);
    if (reason) return reason;
  }
  if (expectation.textIncludes !== undefined && !text.includes(expectation.textIncludes)) return 'TEXT_MISSING';
  for (const [name, expected] of Object.entries(expectation.headerEquals ?? {})) {
    const actual = response.headers.get(name);
    if (actual === null) return 'HEADER_MISMATCH';
    // Compare content types by media type so `application/json; charset=utf-8`
    // satisfies a declared `application/json` without demanding exact bytes.
    const matches = name.toLowerCase() === 'content-type' && !expected.includes(';')
      ? actual.split(';', 1)[0]!.trim().toLowerCase() === expected.trim().toLowerCase()
      : actual === expected;
    if (!matches) return 'HEADER_MISMATCH';
  }
  return undefined;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!port) throw new Error('ACCEPTANCE_PORT_UNAVAILABLE');
  return port;
}

interface RunningApp {
  port: number;
  stop(): Promise<void>;
  tail(): string;
}

async function startApp(input: { cwd: string; entry: string; dataDir: string;
  bootTimeoutMs: number }): Promise<RunningApp> {
  const port = await freePort();
  // Pass only the declared runtime contract, never the whole host environment,
  // so credentials and unrelated variables cannot leak into the artifact.
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '', HOST: '127.0.0.1', PORT: String(port),
    CREWOS_DATA_DIR: input.dataDir };
  const child = spawn(process.execPath, [input.entry], { cwd: input.cwd, env, stdio: 'pipe' });
  let output = '';
  const append = (chunk: Buffer) => { output = `${output}${chunk.toString('utf8')}`.slice(-16_000); };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  child.once('exit', (code, signal) => { exited = { code, signal }; });
  const stop = async () => {
    if (exited) return;
    child.kill('SIGTERM');
    await Promise.race([
      new Promise<void>((resolve) => child.once('exit', () => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
    ]);
    if (!exited) child.kill('SIGKILL');
  };
  const deadline = Date.now() + input.bootTimeoutMs;
  while (Date.now() < deadline) {
    if (exited) {
      await stop();
      throw new Error(`ACCEPTANCE_APP_EXITED: ${exited.code ?? exited.signal ?? 'unknown'}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(500) });
      await response.body?.cancel();
      return { port, stop, tail: () => output };
    } catch { /* not ready yet */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await stop();
  throw new Error('ACCEPTANCE_APP_UNREACHABLE');
}

function inside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

function failedCheckIds(checks: AcceptanceCheckResult[]): string[] {
  return checks.filter((check) => check.required && check.status === 'failed').map((check) => check.id);
}

export async function runDeliveryAcceptance(input: AcceptanceRunInput): Promise<AcceptanceRunResult> {
  if (input.trust !== trustedLocalFixtureMode) throw new Error('ACCEPTANCE_TRUST_REQUIRED');
  validateAcceptanceSpec(input.spec);
  const entry = input.entry ?? 'app/server.mjs';
  if (path.isAbsolute(entry) || entry.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('ACCEPTANCE_ENTRY_INVALID');
  }
  const requestTimeoutMs = input.requestTimeoutMs ?? 5_000;
  const bootTimeoutMs = input.bootTimeoutMs ?? 10_000;
  const artifactsDir = await realpath(input.artifactsDir);
  const entryFile = await realpath(path.join(artifactsDir, entry));
  if (!inside(artifactsDir, entryFile)) throw new Error('ACCEPTANCE_ENTRY_INVALID');
  const stage = await mkdtemp(path.join(tmpdir(), 'crewos-acceptance-'));
  const dataDir = input.dataDir ?? path.join(stage, 'data');
  const appRoot = path.join(stage, 'app');
  let app: RunningApp | undefined;
  let restarts = 0;
  const checks: AcceptanceCheckResult[] = [];
  try {
    await cp(artifactsDir, appRoot, { recursive: true, dereference: false });
    const relativeEntry = path.relative(path.join(artifactsDir, 'app'), entryFile);
    if (relativeEntry.startsWith('..')) throw new Error('ACCEPTANCE_ENTRY_INVALID');
    const start = () => startApp({ cwd: path.join(appRoot, 'app'), entry: relativeEntry, dataDir,
      bootTimeoutMs });
    app = await start();
    for (const phase of input.spec.phases) {
      if (phase.restart) {
        await app.stop();
        app = await start();
        restarts++;
      }
      for (const request of phase.requests) {
        const required = request.required !== false;
        const started = performance.now();
        let reason: string | undefined;
        let status: number | undefined;
        let text = '';
        try {
          const response = await fetch(`http://127.0.0.1:${app.port}${request.path}`, {
            method: request.method,
            headers: request.headers,
            body: request.body,
            signal: AbortSignal.timeout(requestTimeoutMs),
          });
          status = response.status;
          text = await response.text();
          reason = evaluateAcceptanceResponse(request, response, text);
        } catch (error) {
          reason = error instanceof Error && error.name === 'TimeoutError' ? 'REQUEST_TIMEOUT' : 'REQUEST_FAILED';
        }
        checks.push({ id: request.id, phase: phase.name, description: request.description, required,
          status: reason ? 'failed' : 'passed', reasonCode: reason ?? 'ACCEPTANCE_CHECK_PASSED',
          observed: { method: request.method, path: request.path, status,
            durationMs: Math.round(performance.now() - started), sample: sample(text) } });
      }
    }
  } catch (error) {
    const failedRequired = failedCheckIds(checks);
    return { schemaVersion: acceptanceSchemaVersion, specId: input.spec.id, title: input.spec.title,
      verdict: failedRequired.length ? 'failed' : 'unevaluable', checks, failedRequired,
      app: { entry, restarts, stdoutTail: app?.tail() ?? '' },
      infrastructureError: error instanceof Error && /^ACCEPTANCE_[A-Z_]+/.test(error.message)
        ? error.message.split(':', 1)[0]! : 'ACCEPTANCE_RUN_FAILED' };
  } finally {
    await app?.stop();
    await rm(stage, { recursive: true, force: true });
  }
  const failedRequired = failedCheckIds(checks);
  return { schemaVersion: acceptanceSchemaVersion, specId: input.spec.id, title: input.spec.title,
    verdict: failedRequired.length ? 'failed' : 'passed', checks, failedRequired,
    app: { entry, restarts, stdoutTail: app?.tail() ?? '' } };
}
