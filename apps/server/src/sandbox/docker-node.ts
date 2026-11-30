import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';

const runFile = promisify(execFile);
export const DEFAULT_NODE_IMAGE = 'node@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54';

export interface SandboxResult {
  exitCode: number;
  output: string;
  durationMs: number;
  image: string;
  timedOut: boolean;
  /** Forced diagnostic run after a timeout. Its result never counts as a passing test. */
  timeoutDiagnostic?: { exitCode: number; output: string };
}
export interface NodeSandbox { runTests(sourceDir: string, command?: readonly string[], signal?: AbortSignal): Promise<SandboxResult> }

export class DockerNodeSandbox implements NodeSandbox {
  constructor(readonly image = DEFAULT_NODE_IMAGE, readonly dockerBin = process.env.CREWOS_DOCKER_BIN ?? 'docker') {
    if (!/^node@sha256:[a-f0-9]{64}$/.test(image)) throw new Error('SANDBOX_IMAGE_NOT_PINNED');
  }

  async runTests(sourceDir: string, command?: readonly string[], signal?: AbortSignal): Promise<SandboxResult> {
    signal?.throwIfAborted();
    if (!command || command.length < 3 || command[0] !== 'node' || command[1] !== '--test'
      || command.slice(2).some((arg) => !/^[a-zA-Z0-9_./-]+$/.test(arg) || arg.startsWith('-') || arg.startsWith('/') || arg.split('/').includes('..')))
      throw new Error('SANDBOX_TEST_COMMAND_INVALID');
    const source = await realpath(sourceDir);
    const name = `crewos-test-${randomUUID()}`;
    const started = performance.now();
    const args = [
      'run', '--rm', '--pull=never', '--name', name,
      '--network=none', '--read-only', '--user=65534:65534',
      '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--pids-limit=64', '--memory=256m', '--cpus=1',
      '--tmpfs=/tmp:rw,nosuid,nodev,size=64m',
      '--env=HOME=/tmp', '--env=CREWOS_TEST_TMP=/tmp',
      '--volume', `${source}:/work:ro`, '--workdir=/work',
      this.image, ...command,
    ];
    try {
      const { stdout, stderr } = await runFile(this.dockerBin, args, { timeout: 20_000, maxBuffer: 1_000_000, signal });
      signal?.throwIfAborted();
      return { exitCode: 0, output: `${stdout}\n${stderr}`.slice(-16_000), durationMs: Math.round(performance.now() - started), image: this.image, timedOut: false };
    } catch (error) {
      const failed = error as Error & { code?: number | string; killed?: boolean; stdout?: string; stderr?: string };
      if (signal?.aborted) {
        try { await runFile(this.dockerBin, ['rm', '-f', name], { timeout: 10_000 }); } catch { /* container already gone */ }
        throw signal.reason ?? new Error('PROJECT_STOPPED');
      }
      let diagnostic = '';
      let timeoutDiagnostic: SandboxResult['timeoutDiagnostic'];
      if (failed.killed) {
        try { await runFile(this.dockerBin, ['rm', '-f', name], { timeout: 10_000 }); } catch { /* already removed */ }
        const diagnosticArgs = [...args];
        diagnosticArgs[4] = `${name}-diag`;
        diagnosticArgs.splice(diagnosticArgs.indexOf(this.image) + 2, 0, '--test-force-exit');
        try {
          const details = await runFile(this.dockerBin, diagnosticArgs, { timeout: 15_000, maxBuffer: 1_000_000, signal });
          diagnostic = `${details.stdout}\n${details.stderr}`;
          timeoutDiagnostic = { exitCode: 0, output: details.stdout.slice(-16_000) };
        } catch (diagnosticError) {
          if (signal?.aborted) {
            try { await runFile(this.dockerBin, ['rm', '-f', `${name}-diag`], { timeout: 10_000 }); } catch { /* container already gone */ }
            throw signal.reason ?? new Error('PROJECT_STOPPED');
          }
          const details = diagnosticError as Error & {
            code?: number | string; killed?: boolean; stdout?: string; stderr?: string };
          diagnostic = `${details.stdout ?? ''}\n${details.stderr ?? ''}`;
          if (!details.killed && typeof details.code === 'number' && details.code > 0
            && details.code <= 124 && typeof details.stdout === 'string') {
            timeoutDiagnostic = { exitCode: details.code, output: details.stdout.slice(-16_000) };
          }
        }
      }
      if (failed.code === 'ENOENT') throw new Error('DOCKER_UNAVAILABLE');
      return { exitCode: typeof failed.code === 'number' ? failed.code : -1,
        output: `${failed.stdout ?? ''}\n${failed.stderr ?? failed.message}${diagnostic ? `\nDiagnostic only (forced test exit; never counts as pass):\n${diagnostic}` : ''}`.slice(-16_000),
        durationMs: Math.round(performance.now() - started), image: this.image, timedOut: Boolean(failed.killed),
        ...(timeoutDiagnostic ? { timeoutDiagnostic } : {}) };
    }
  }
}
