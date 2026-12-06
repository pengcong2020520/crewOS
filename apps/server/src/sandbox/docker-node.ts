import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, open, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { CrewPack } from '../../../../packages/protocol/src/crew.js';

export type SandboxRunFile = (file: string, args: readonly string[], options: {
  timeout: number; maxBuffer?: number; signal?: AbortSignal;
}) => Promise<{ stdout: string; stderr: string }>;
const executeFile = promisify(execFile);
const runFile: SandboxRunFile = (file, args, options) => executeFile(file, [...args], options);
export const DEFAULT_NODE_IMAGE = 'node@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54';
const probeScript = "const fs=require('node:fs'),crypto=require('node:crypto');process.stdout.write(crypto.createHash('sha256').update(fs.readFileSync('/work/'+process.argv[1])).digest('hex'))";

export class SandboxInfrastructureError extends Error {
  constructor(code: string) { super(code); this.name = 'SandboxInfrastructureError'; }
}

export const SANDBOX_FAILURE_EXCERPT_MAX_CHARS = 4096;

/** Redacts credentials and host paths from sandbox test output and bounds to <= 4096 chars. */
export function redactSandboxFailureExcerpt(
  output: string,
  extraSecrets: readonly string[] = [],
  maxChars = SANDBOX_FAILURE_EXCERPT_MAX_CHARS,
): string {
  const limit = Math.max(1, Math.min(maxChars, SANDBOX_FAILURE_EXCERPT_MAX_CHARS));
  let safe = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6) safe = safe.replaceAll(secret, '[REDACTED]');
  }
  safe = safe
    .replace(/\bAuthorization[ \t]*:[ \t]*[^\r\n]+/gi, 'Authorization: [REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b([A-Za-z0-9_-]*(?:api[_-]?key|secret|token|password))[ \t]*([=:])[ \t]*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1$2[REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[REDACTED]@')
    .replace(/\/(?:Users|home|root)\/[^\s:'"()]+/g, '[HOST_PATH]')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  const trimmed = safe.slice(-limit).trim();
  return trimmed || '(no sandbox stdout/stderr)';
}

export interface SandboxResult {
  exitCode: number;
  output: string;
  durationMs: number;
  image: string;
  timedOut: boolean;
}
export interface NodeSandbox {
  preflight?(sourceDir: string, signal?: AbortSignal): Promise<void>;
  runTests(sourceDir: string, command?: readonly string[], signal?: AbortSignal): Promise<SandboxResult>;
}

/** Current admitted crews decide whether startup needs Docker; document-only crews do not. */
export async function preflightNodeWorkspace(repoRoot: string, packs: readonly CrewPack[],
  sandbox: Pick<DockerNodeSandbox, 'preflight'>, signal?: AbortSignal): Promise<void> {
  const required = packs.some(pack => {
    const tools = pack.manifest.environmentContract.requiredMcpTools;
    return (Array.isArray(tools) && tools.includes('docker_no_network'))
      || pack.workflow.nodes.some(node => node.validators?.some(name =>
        name === 'sandbox_unit_tests_exit_zero' || name === 'auditor_verified_real_files'));
  });
  if (!required) return;
  signal?.throwIfAborted();
  const workspace = path.join(repoRoot, 'workspace');
  try { await mkdir(workspace, { recursive: true }); }
  catch { throw new SandboxInfrastructureError('SANDBOX_SOURCE_UNAVAILABLE'); }
  await sandbox.preflight(workspace, signal);
}

type FailedCommand = Error & { code?: number | string; killed?: boolean; stdout?: string; stderr?: string };
function unavailable(error: FailedCommand): boolean {
  return error.code === 'ENOENT' || /cannot connect to the docker daemon|is the docker daemon running|error during connect|dial unix|failed to connect|context deadline exceeded/i
    .test(`${error.stderr ?? ''}\n${error.message}`);
}

export class DockerNodeSandbox implements NodeSandbox {
  constructor(readonly image = DEFAULT_NODE_IMAGE, readonly dockerBin = process.env.CREWOS_DOCKER_BIN ?? 'docker',
    private readonly execute: SandboxRunFile = runFile) {
    if (!/^node@sha256:[a-f0-9]{64}$/.test(image)) throw new Error('SANDBOX_IMAGE_NOT_PINNED');
  }

  private async sourcePath(sourceDir: string): Promise<string> {
    try {
      const source = await realpath(sourceDir);
      if (!(await stat(source)).isDirectory() || /[,\x00-\x1f\x7f]/.test(source)) throw new Error('INVALID_SOURCE');
      return source;
    } catch { throw new SandboxInfrastructureError('SANDBOX_SOURCE_UNAVAILABLE'); }
  }

  private containerArgs(source: string, name: string): string[] {
    return [
      'run', '--rm', '--pull=never', '--name', name,
      '--network=none', '--read-only', '--user=65534:65534',
      '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--pids-limit=64', '--memory=256m', '--cpus=1',
      '--tmpfs=/tmp:rw,nosuid,nodev,size=64m',
      '--env=HOME=/tmp', '--env=CREWOS_TEST_TMP=/tmp',
      '--mount', `type=bind,source=${source},target=/work,readonly`, '--workdir=/work', this.image,
    ];
  }

  private async removeContainer(name: string): Promise<void> {
    try { await this.execute(this.dockerBin, ['rm', '-f', name], { timeout: 10_000 }); }
    catch { /* Best effort when the daemon or its CLI is already unavailable. */ }
  }

  /** Verify this exact host directory through a fixed trusted script, never project code. */
  async preflight(sourceDir: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const source = await this.sourcePath(sourceDir);
    signal?.throwIfAborted();
    const filename = `.crewos-mount-canary-${randomUUID()}`;
    const file = path.join(source, filename);
    const bytes = randomBytes(32);
    const expected = createHash('sha256').update(bytes).digest('hex');
    const name = `crewos-test-canary-${randomUUID()}`;
    let created = false;
    try {
      try {
        const handle = await open(file, 'wx', 0o644);
        created = true;
        try { await handle.writeFile(bytes); } finally { await handle.close(); }
      }
      catch { throw new SandboxInfrastructureError('SANDBOX_SOURCE_UNAVAILABLE'); }
      signal?.throwIfAborted();
      const args = [...this.containerArgs(source, name), 'node', '--input-type=commonjs', '--eval', probeScript, filename];
      let output: { stdout: string; stderr: string };
      try { output = await this.execute(this.dockerBin, args, { timeout: 10_000, maxBuffer: 4096, signal }); }
      catch (error) {
        await this.removeContainer(name);
        signal?.throwIfAborted();
        const failed = error as FailedCommand;
        const missingSource = /bind source path does not exist|(?:ENOENT|EACCES)[^\n]*\/work\//i
          .test(`${failed.stderr ?? ''}\n${failed.message}`);
        throw new SandboxInfrastructureError(unavailable(failed) ? 'DOCKER_UNAVAILABLE'
          : failed.killed ? 'SANDBOX_PREFLIGHT_TIMEOUT' : missingSource ? 'SANDBOX_SOURCE_NOT_VISIBLE' : 'SANDBOX_PREFLIGHT_FAILED');
      }
      signal?.throwIfAborted();
      if (output.stdout.trim() !== expected) throw new SandboxInfrastructureError('SANDBOX_SOURCE_MISMATCH');
    } finally {
      if (created) {
        try { await rm(file, { force: true }); }
        catch { if (!signal?.aborted) throw new SandboxInfrastructureError('SANDBOX_PREFLIGHT_CLEANUP_FAILED'); }
      }
    }
  }

  async runTests(sourceDir: string, command?: readonly string[], signal?: AbortSignal): Promise<SandboxResult> {
    signal?.throwIfAborted();
    if (!command || command.length < 3 || command[0] !== 'node' || command[1] !== '--test'
      || command.slice(2).some((arg) => !/^[a-zA-Z0-9_./-]+$/.test(arg) || arg.startsWith('-') || arg.startsWith('/') || arg.split('/').includes('..')))
      throw new Error('SANDBOX_TEST_COMMAND_INVALID');
    const source = await this.sourcePath(sourceDir);
    await this.preflight(source, signal);
    signal?.throwIfAborted();
    const name = `crewos-test-${randomUUID()}`;
    const started = performance.now();
    const args = [...this.containerArgs(source, name), ...command];
    try {
      const { stdout, stderr } = await this.execute(this.dockerBin, args, { timeout: 20_000, maxBuffer: 1_000_000, signal });
      signal?.throwIfAborted();
      return { exitCode: 0, output: `${stdout}\n${stderr}`.slice(-16_000), durationMs: Math.round(performance.now() - started), image: this.image, timedOut: false };
    } catch (error) {
      const failed = error as FailedCommand;
      if (signal?.aborted) {
        await this.removeContainer(name);
        throw signal.reason ?? new Error('PROJECT_STOPPED');
      }
      if (failed.code === 'ENOENT' || failed.code === 125) {
        await this.removeContainer(name);
        throw new SandboxInfrastructureError(unavailable(failed) ? 'DOCKER_UNAVAILABLE' : 'SANDBOX_EXECUTION_UNAVAILABLE');
      }
      let diagnostic = '';
      if (failed.killed) {
        await this.removeContainer(name);
        const diagnosticArgs = [...args];
        diagnosticArgs[4] = `${name}-diag`;
        diagnosticArgs.splice(diagnosticArgs.indexOf(this.image) + 2, 0, '--test-force-exit');
        try {
          const details = await this.execute(this.dockerBin, diagnosticArgs, { timeout: 15_000, maxBuffer: 1_000_000, signal });
          signal?.throwIfAborted();
          diagnostic = `${details.stdout}\n${details.stderr}`;
        } catch (diagnosticError) {
          if (signal?.aborted) {
            await this.removeContainer(`${name}-diag`);
            throw signal.reason ?? new Error('PROJECT_STOPPED');
          }
          const details = diagnosticError as FailedCommand;
          if (details.code === 'ENOENT' || details.code === 125) {
            await this.removeContainer(`${name}-diag`);
            throw new SandboxInfrastructureError(unavailable(details) ? 'DOCKER_UNAVAILABLE' : 'SANDBOX_EXECUTION_UNAVAILABLE');
          }
          if (details.killed) await this.removeContainer(`${name}-diag`);
          diagnostic = `${details.stdout ?? ''}\n${details.stderr ?? ''}`;
        }
      }
      return { exitCode: typeof failed.code === 'number' ? failed.code : -1,
        output: `${failed.stdout ?? ''}\n${failed.stderr ?? failed.message}${diagnostic ? `\nDiagnostic only (forced test exit; never counts as pass):\n${diagnostic}` : ''}`.slice(-16_000),
        durationMs: Math.round(performance.now() - started), image: this.image, timedOut: Boolean(failed.killed) };
    }
  }
}
