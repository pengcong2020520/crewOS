import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { DEFAULT_NODE_IMAGE } from '../sandbox/docker-node.js';
import { acceptanceSchemaVersion, evaluateAcceptanceResponse, validateAcceptanceSpec,
  type AcceptanceCheckResult, type AcceptancePhase, type AcceptanceRequest, type AcceptanceRunResult,
  type AcceptanceSpec } from './delivery-acceptance.js';
import { tierAcceptance, type Tier } from './complexity-tiers.js';

export const containerAcceptanceMode = 'isolated-container';
export type ContainerAcceptanceExecutionMode = typeof containerAcceptanceMode;

const exec = promisify(execFile);
const pinnedImage = /^node@sha256:[a-f0-9]{64}$/;
const networkPattern = /^crewos-preview-net-[0-9a-f-]{36}$/;
export const defaultProbeDockerBinary = '/usr/bin/docker';

export function resolveProbeDockerBinary(env: NodeJS.ProcessEnv = process.env): string {
  const binary = env.CREWOS_DOCKER_BIN ?? defaultProbeDockerBinary;
  if (!path.isAbsolute(binary)) throw new Error('ACCEPTANCE_DOCKER_BINARY_INVALID');
  return binary;
}

export interface ContainerProbeDockerCommand {
  run(args: string[], signal?: AbortSignal): Promise<string>;
}

export class DockerCliProbeCommand implements ContainerProbeDockerCommand {
  constructor(readonly binary: string, readonly host: string) {
    if (!path.isAbsolute(binary) || !((host.startsWith('unix:///') && !host.endsWith('/var/run/docker.sock')) ||
      host === 'tcp://socket-proxy:2375')) throw new Error('ACCEPTANCE_DOCKER_ENDPOINT_INVALID');
  }
  async run(args: string[], signal?: AbortSignal): Promise<string> {
    const { stdout } = await exec(this.binary, ['--host', this.host, ...args],
      { signal, timeout: 180_000, maxBuffer: 2_000_000 });
    return stdout.trim();
  }
}

export interface ProbeResponse {
  id: string;
  status?: number;
  headers?: Record<string, string>;
  text?: string;
  error?: string;
  durationMs: number;
}

export interface ContainerProbeInput {
  docker: ContainerProbeDockerCommand;
  image: string;
  network: string;
  target: string;
  requests: AcceptanceRequest[];
  requestTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface ContainerAcceptanceInput {
  docker: ContainerProbeDockerCommand;
  image: string;
  network: string;
  target: string;
  spec: AcceptanceSpec;
  requestTimeoutMs?: number;
  restartTarget?: () => Promise<void>;
  signal?: AbortSignal;
}

export interface ContainerAcceptanceResult extends AcceptanceRunResult {
  executionMode: ContainerAcceptanceExecutionMode;
  probe: { image: string; network: string; target: string; runs: number };
}

/**
 * Runs inside the probe container. It only turns declared requests into raw responses; all
 * assertions stay on the host so this script never needs application-specific logic.
 */
export const containerProbeScript = String.raw`
const spec = JSON.parse(process.env.CREWOS_PROBE_SPEC);
const base = process.env.CREWOS_PROBE_BASE;
const timeout = Number(process.env.CREWOS_PROBE_TIMEOUT_MS);
const results = [];
for (const request of spec.requests) {
  const started = Date.now();
  try {
    const response = await fetch(base + request.path, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeout),
    });
    let size = 0;
    const chunks = [];
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      if (size > 524288) throw new Error('RESPONSE_TOO_LARGE');
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    const headers = {};
    response.headers.forEach((value, key) => { headers[key] = value; });
    results.push({ id: request.id, status: response.status, headers, text, durationMs: Date.now() - started });
  } catch (error) {
    results.push({ id: request.id,
      error: error?.name === 'TimeoutError' ? 'REQUEST_TIMEOUT' : 'REQUEST_FAILED',
      durationMs: Date.now() - started });
  }
}
process.stdout.write(JSON.stringify(results));
`;

function sample(value: string): string {
  return value.length > 400 ? `${value.slice(0, 400)}…` : value;
}

function validateTarget(target: string): void {
  let url: URL;
  try { url = new URL(target); } catch { throw new Error('ACCEPTANCE_TARGET_INVALID'); }
  if (url.protocol !== 'http:' || url.username || url.password || url.pathname !== '/' ||
    url.search || url.hash || !/^crewos-preview-[0-9a-f-]{36}$/.test(url.hostname) ||
    !/^\d{2,5}$/.test(url.port) || Number(url.port) > 65_535 || Number(url.port) < 1) {
    throw new Error('ACCEPTANCE_TARGET_INVALID');
  }
}

function validateProbeSettings(image: string, network: string, target: string): void {
  if (!pinnedImage.test(image)) throw new Error('ACCEPTANCE_IMAGE_NOT_PINNED');
  if (!networkPattern.test(network)) throw new Error('ACCEPTANCE_NETWORK_INVALID');
  validateTarget(target);
}

function validateProbeInput(input: Pick<ContainerProbeInput, 'image' | 'network' | 'target' | 'requests'>): void {
  validateProbeSettings(input.image, input.network, input.target);
  if (!Array.isArray(input.requests) || !input.requests.length) throw new Error('ACCEPTANCE_SPEC_INVALID');
}

function parseProbeOutput(output: string, requests: AcceptanceRequest[]): ProbeResponse[] {
  let parsed: unknown;
  try { parsed = JSON.parse(output); } catch { throw new Error('ACCEPTANCE_PROBE_OUTPUT_INVALID'); }
  if (!Array.isArray(parsed) || parsed.length !== requests.length) {
    throw new Error('ACCEPTANCE_PROBE_OUTPUT_INVALID');
  }
  return parsed.map((raw, index) => {
    const request = requests[index]!;
    if (!raw || typeof raw !== 'object' || (raw as ProbeResponse).id !== request.id) {
      throw new Error('ACCEPTANCE_PROBE_OUTPUT_INVALID');
    }
    const item = raw as ProbeResponse;
    if (!Number.isSafeInteger(item.durationMs) || item.durationMs < 0) {
      throw new Error('ACCEPTANCE_PROBE_OUTPUT_INVALID');
    }
    if (item.error !== undefined) {
      if (item.error !== 'REQUEST_TIMEOUT' && item.error !== 'REQUEST_FAILED') {
        throw new Error('ACCEPTANCE_PROBE_OUTPUT_INVALID');
      }
      return { id: item.id, error: item.error, durationMs: item.durationMs };
    }
    if (!Number.isSafeInteger(item.status) || item.status! < 200 || item.status! > 599 ||
      typeof item.text !== 'string' || !item.headers || typeof item.headers !== 'object') {
      throw new Error('ACCEPTANCE_PROBE_OUTPUT_INVALID');
    }
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(item.headers)) {
      if (typeof value === 'string') headers[name.toLowerCase()] = value;
    }
    return { id: item.id, status: item.status, headers, text: item.text, durationMs: item.durationMs };
  });
}

export async function runContainerHttpProbe(input: ContainerProbeInput): Promise<ProbeResponse[]> {
  validateProbeInput(input);
  return executeProbe(input);
}

async function executeProbe(input: ContainerProbeInput): Promise<ProbeResponse[]> {
  const requestTimeoutMs = input.requestTimeoutMs ?? 5_000;
  if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 100 || requestTimeoutMs > 30_000) {
    throw new Error('ACCEPTANCE_TIMEOUT_INVALID');
  }
  const name = `crewos-f3-probe-${randomUUID()}`;
  const requests = input.requests.map(({ id, path, method, headers, body }) => ({ id, path, method, headers, body }));
  const args = ['run', '--rm', '--pull=never', '--name', name,
    '--label', 'crewos.managed=true', '--label', 'crewos.kind=f3_probe',
    '--network', input.network,
    '--read-only', '--user', '65534:65534', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges', '--pids-limit', '32',
    '--memory', '128m', '--cpus', '0.5',
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=16m,uid=65534,gid=65534,mode=0700',
    '--env', `CREWOS_PROBE_SPEC=${JSON.stringify({ requests })}`,
    '--env', `CREWOS_PROBE_BASE=${input.target}`,
    '--env', `CREWOS_PROBE_TIMEOUT_MS=${requestTimeoutMs}`,
    input.image, 'node', '--input-type=module', '-e', containerProbeScript];
  try {
    const output = await input.docker.run(args, input.signal);
    return parseProbeOutput(output, input.requests);
  } finally {
    await input.docker.run(['rm', '-f', name]).catch(() => { /* --rm already removed it, or the daemon is gone. */ });
  }
}

export function evaluateProbePhase(phase: AcceptancePhase, responses: ProbeResponse[]): AcceptanceCheckResult[] {
  if (responses.length !== phase.requests.length) throw new Error('ACCEPTANCE_PROBE_OUTPUT_INVALID');
  return phase.requests.map((request, index) => {
    const raw = responses[index]!;
    const required = request.required !== false;
    let reason: string | undefined;
    let status: number | undefined;
    if (raw.error) {
      reason = raw.error;
    } else {
      status = raw.status;
      const text = raw.text ?? '';
      // 204/205/304 responses are not allowed to carry a body; passing an empty
      // string to the Response constructor throws and would mask a required failure.
      const bodyless = raw.status === 204 || raw.status === 205 || raw.status === 304;
      const response = new Response(bodyless ? null : text, { status: raw.status!, headers: raw.headers });
      reason = evaluateAcceptanceResponse(request, response, text);
    }
    return {
      id: request.id,
      phase: phase.name,
      description: request.description,
      required,
      status: reason ? 'failed' : 'passed',
      reasonCode: reason ?? 'ACCEPTANCE_CHECK_PASSED',
      observed: { method: request.method, path: request.path, status,
        durationMs: Math.round(raw.durationMs), sample: sample(raw.text ?? '') },
    };
  });
}

function failedCheckIds(checks: AcceptanceCheckResult[]): string[] {
  return checks.filter((check) => check.required && check.status === 'failed').map((check) => check.id);
}

function unevaluableCheck(phase: AcceptancePhase, request: AcceptanceRequest, reasonCode: string): AcceptanceCheckResult {
  return {
    id: request.id,
    phase: phase.name,
    description: request.description,
    required: request.required !== false,
    status: 'unevaluable',
    reasonCode,
    observed: { method: request.method, path: request.path, durationMs: 0 },
  };
}

export async function runContainerAcceptance(input: ContainerAcceptanceInput): Promise<ContainerAcceptanceResult> {
  validateAcceptanceSpec(input.spec);
  validateProbeSettings(input.image, input.network, input.target);
  return evaluatePhases(input);
}

// This entry point only reaches the network namespace of an isolated audit app.
// In particular it does not extend the public preview CLI's network allowlist.
export async function runAuditHttpChecks(input: Omit<ContainerAcceptanceInput, 'network' | 'target'> & {
  appName: string;
}): Promise<ContainerAcceptanceResult> {
  if (!/^crewos-audit-[a-f0-9-]{36}$/.test(input.appName)) throw new Error('ACCEPTANCE_TARGET_INVALID');
  if (!pinnedImage.test(input.image)) throw new Error('ACCEPTANCE_IMAGE_NOT_PINNED');
  validateAcceptanceSpec(input.spec);
  return evaluatePhases({ ...input, network: 'container:' + input.appName, target: 'http://127.0.0.1:8080' });
}

async function evaluatePhases(input: ContainerAcceptanceInput): Promise<ContainerAcceptanceResult> {
  const requestTimeoutMs = input.requestTimeoutMs ?? 5_000;
  const checks: AcceptanceCheckResult[] = [];
  let restarts = 0;
  let runs = 0;
  let restartSkipped = false;
  let infrastructureError: string | undefined;
  try {
    for (const phase of input.spec.phases) {
      let requests = phase.requests;
      let skipped: AcceptanceRequest[] = [];
      if (phase.restart) {
        if (input.restartTarget) {
          await input.restartTarget();
          restarts++;
        } else {
          restartSkipped = true;
          skipped = phase.requests.filter((request) => request.requiresRestart !== false);
          requests = phase.requests.filter((request) => request.requiresRestart === false);
        }
      }
      if (requests.length) {
        const responses = await executeProbe({ docker: input.docker, image: input.image,
          network: input.network, target: input.target, requests, requestTimeoutMs, signal: input.signal });
        runs++;
        const evaluated = new Map(evaluateProbePhase({ ...phase, requests }, responses)
          .map((check) => [check.id, check]));
        for (const request of phase.requests) {
          const check = evaluated.get(request.id);
          checks.push(check ?? unevaluableCheck(phase, request, 'ACCEPTANCE_RESTART_UNSUPPORTED'));
        }
      } else {
        checks.push(...skipped.map((request) => unevaluableCheck(phase, request, 'ACCEPTANCE_RESTART_UNSUPPORTED')));
      }
    }
  } catch (error) {
    infrastructureError = error instanceof Error && /^ACCEPTANCE_[A-Z_]+/.test(error.message)
      ? error.message.split(':', 1)[0]! : 'ACCEPTANCE_PROBE_FAILED';
  }
  if (!infrastructureError && restartSkipped) infrastructureError = 'ACCEPTANCE_RESTART_UNSUPPORTED';
  const failedRequired = failedCheckIds(checks);
  const unevaluable = checks.some((check) => check.status === 'unevaluable');
  const verdict = failedRequired.length ? 'failed' : infrastructureError || unevaluable ? 'unevaluable' : 'passed';
  return { schemaVersion: acceptanceSchemaVersion, specId: input.spec.id, title: input.spec.title,
    verdict, checks, failedRequired,
    app: { entry: 'app/server.mjs', restarts, stdoutTail: '' },
    ...(infrastructureError ? { infrastructureError } : {}),
    executionMode: containerAcceptanceMode,
    probe: { image: input.image, network: input.network, target: input.target, runs } };
}

function main(argv: string[]): void {
  const options = new Map<string, string>();
  const valueFlags = new Set(['--tier', '--network', '--target', '--image']);
  const booleanFlags = new Set(['--approved-preview']);
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]!;
    if (booleanFlags.has(key)) {
      if (options.has(key)) throw new Error('ACCEPTANCE_ARGUMENT_INVALID');
      options.set(key, 'true');
      continue;
    }
    if (!valueFlags.has(key) || options.has(key)) throw new Error('ACCEPTANCE_ARGUMENT_INVALID');
    const value = argv[++i];
    if (!value || value.startsWith('--')) throw new Error('ACCEPTANCE_ARGUMENT_INVALID');
    options.set(key, value);
  }
  const tier = options.get('--tier') ?? 'medium';
  const network = options.get('--network');
  const target = options.get('--target');
  if (!network || !target) throw new Error('ACCEPTANCE_ARGUMENT_INVALID');
  if (tier !== 'simple' && tier !== 'medium' && tier !== 'complex') throw new Error('ACCEPTANCE_ARGUMENT_INVALID');
  if (!options.has('--approved-preview')) {
    process.stderr.write('ACCEPTANCE_PREVIEW_REQUIRED: eval:probe only probes an approved preview container on its '
      + 'internal lease network. Review the preview, then pass --approved-preview. It never targets arbitrary hosts.\n');
    process.exitCode = 1;
    return;
  }
  const binary = resolveProbeDockerBinary();
  const host = process.env.CREWOS_PROBE_DOCKER_HOST ?? process.env.CREWOS_PREVIEW_DOCKER_HOST;
  if (!host) throw new Error('ACCEPTANCE_DOCKER_HOST_REQUIRED');
  const image = options.get('--image') ?? DEFAULT_NODE_IMAGE;
  const docker = new DockerCliProbeCommand(binary, host);
  void runContainerAcceptance({ docker, image, network, target, spec: tierAcceptance(tier as Tier) })
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      if (result.verdict !== 'passed') process.exitCode = 2;
    })
    .catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error && /^(?:ACCEPTANCE|TIER)_[A-Z_]+$/.test(error.message)
        ? error.message : 'ACCEPTANCE_PROBE_ERROR'}\n`);
      process.exitCode = 1;
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
