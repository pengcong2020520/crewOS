import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const CODEX_PACKAGE_VERSION = '0.172.0';

const PLATFORM_TARGETS: Readonly<Record<string, { pkg: string; triple: string; bin: string }>> = {
  'linux:x64': { pkg: '@openai/codex-linux-x64', triple: 'x86_64-unknown-linux-musl', bin: 'codex' },
  'linux:arm64': { pkg: '@openai/codex-linux-arm64', triple: 'aarch64-unknown-linux-musl', bin: 'codex' },
  'darwin:x64': { pkg: '@openai/codex-darwin-x64', triple: 'x86_64-apple-darwin', bin: 'codex' },
  'darwin:arm64': { pkg: '@openai/codex-darwin-arm64', triple: 'aarch64-apple-darwin', bin: 'codex' },
  'win32:x64': { pkg: '@openai/codex-win32-x64', triple: 'x86_64-pc-windows-msvc', bin: 'codex.exe' },
  'win32:arm64': { pkg: '@openai/codex-win32-arm64', triple: 'aarch64-pc-windows-msvc', bin: 'codex.exe' },
};

/** Resolves the pinned official @openai/codex native binary without touching PATH or network. */
export function resolveCodexBinary(): string {
  const require = createRequire(import.meta.url);
  let pkg: { version?: unknown };
  try {
    pkg = require('@openai/codex/package.json') as { version?: unknown };
  } catch {
    throw new Error('CODEX_BINARY_UNAVAILABLE');
  }
  if (pkg.version !== CODEX_PACKAGE_VERSION) throw new Error('CODEX_BINARY_UNAVAILABLE');
  const target = PLATFORM_TARGETS[`${process.platform}:${process.arch}`];
  if (!target) throw new Error('CODEX_BINARY_UNAVAILABLE');
  let vendorRoot: string;
  try {
    vendorRoot = path.join(path.dirname(require.resolve(`${target.pkg}/package.json`)), 'vendor');
  } catch {
    vendorRoot = path.join(path.dirname(require.resolve('@openai/codex/package.json')), 'vendor');
  }
  const binaryPath = path.join(vendorRoot, target.triple, 'bin', target.bin);
  if (!existsSync(binaryPath)) throw new Error('CODEX_BINARY_UNAVAILABLE');
  return binaryPath;
}

/** Verifies local pinned @openai/codex CLI version offline with an isolated empty home directory. */
export async function verifyCodexBinary(binaryPath = resolveCodexBinary()): Promise<string> {
  const probeHome = await mkdtemp(path.join(tmpdir(), 'crewos-codex-probe-'));
  try {
    const { stdout } = await execFileAsync(binaryPath, ['--version'], {
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 64 * 1024,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        LANG: 'C.UTF-8',
        HOME: probeHome,
        CODEX_HOME: probeHome,
        CODEX_SQLITE_HOME: probeHome,
      },
    });
    if (stdout.trim() !== `codex-cli ${CODEX_PACKAGE_VERSION}`) {
      throw new Error('CODEX_BINARY_UNAVAILABLE');
    }
    return binaryPath;
  } catch (error) {
    if (error instanceof Error && error.message === 'CODEX_BINARY_UNAVAILABLE') throw error;
    throw new Error('CODEX_BINARY_UNAVAILABLE');
  } finally {
    await rm(probeHome, { recursive: true, force: true });
  }
}

export interface CodexJsonRpcOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  rpcTimeoutMs?: number;
  maxLineBytes?: number;
  secrets?: readonly string[];
  onNotification?: (method: string, params: Record<string, unknown>) => void;
  onFatal?: (error: Error) => void;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 6) out = out.replaceAll(secret, '[REDACTED]');
  }
  return out;
}

/** Direct JSON-RPC 2.0 over stdio client for `@openai/codex app-server`. */
export class CodexJsonRpcClient {
  private child?: ChildProcessByStdio<Writable, Readable, Readable>;
  private exited?: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private readonly pending = new Map<number, PendingRpc>();
  private sequence = 0;
  private closed = false;
  private failure?: Error;
  private closePromise?: Promise<void>;
  private readonly rpcTimeoutMs: number;
  private readonly maxLineBytes: number;
  private readonly secrets: readonly string[];

  constructor(private readonly options: CodexJsonRpcOptions) {
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 30_000;
    this.maxLineBytes = options.maxLineBytes ?? 2 * 1024 * 1024;
    this.secrets = options.secrets ?? [];
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  async open(): Promise<Record<string, unknown>> {
    if (this.child || this.closed) throw new Error('CODEX_PROTOCOL_ERROR');
    const child = spawn(this.options.command, this.options.args, {
      cwd: this.options.cwd,
      env: this.options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.exited = new Promise((resolve) => {
      child.once('close', (code, signal) => {
        if (!this.closed) {
          this.fail(new Error(`CODEX_PROTOCOL_ERROR: app-server exited (code=${String(code)}, signal=${String(signal)})`));
        }
        resolve({ code, signal });
      });
    });
    child.on('error', (error) => {
      this.fail(new Error(`CODEX_PROTOCOL_ERROR: ${redactSecrets(error.message, this.secrets)}`));
    });
    child.stdin.on('error', (error) => {
      this.fail(new Error(`CODEX_PROTOCOL_ERROR: ${redactSecrets(error.message, this.secrets)}`));
    });
    // Drain stderr without persisting unredacted logs to disk.
    child.stderr.resume();

    let buffer = '';
    const decoder = new TextDecoder('utf-8');
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += decoder.decode(chunk, { stream: true });
      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (Buffer.byteLength(line, 'utf8') > this.maxLineBytes) {
          this.fail(new Error('CODEX_PROTOCOL_ERROR: frame exceeds maxLineBytes'));
          return;
        }
        if (!line) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          this.fail(new Error('CODEX_PROTOCOL_ERROR: malformed JSON frame'));
          return;
        }
        this.handleMessage(parsed);
      }
      if (Buffer.byteLength(buffer, 'utf8') > this.maxLineBytes) {
        this.fail(new Error('CODEX_PROTOCOL_ERROR: buffered frame exceeds maxLineBytes'));
      }
    });

    const init = await this.request<Record<string, unknown>>('initialize', {
      clientInfo: { name: 'crewos', title: 'CrewOS', version: '0.2.0' },
      capabilities: null,
    });
    this.notify('initialized', {});
    return init;
  }

  private sendFrame(payload: Record<string, unknown>): void {
    if (this.closed || this.failure || !this.child || this.child.stdin.destroyed) {
      throw this.failure ?? new Error('CODEX_PROTOCOL_ERROR: connection closed');
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.sendFrame({ jsonrpc: '2.0', method, params });
  }

  request<T = Record<string, unknown>>(method: string, params: Record<string, unknown>,
    timeoutMs = this.rpcTimeoutMs): Promise<T> {
    if (this.closed || this.failure) {
      return Promise.reject(this.failure ?? new Error('CODEX_PROTOCOL_ERROR: connection closed'));
    }
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const error = new Error(`CODEX_PROTOCOL_ERROR: RPC timeout (${method})`);
        this.fail(error);
        reject(error);
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        method,
      });
      try {
        this.sendFrame({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error('CODEX_PROTOCOL_ERROR'));
      }
    });
  }

  async interruptTurn(threadId: string, turnId: string): Promise<void> {
    if (this.closed || this.failure) return;
    try {
      await this.request('turn/interrupt', { threadId, turnId }, 2_000);
    } catch {
      // Best-effort interrupt before bounded process teardown.
    }
  }

  private handleMessage(raw: unknown): void {
    if (!isRecord(raw)) {
      this.fail(new Error('CODEX_PROTOCOL_ERROR: non-object JSON-RPC frame'));
      return;
    }
    const hasId = raw.id !== undefined && raw.id !== null;
    const hasMethod = typeof raw.method === 'string' && raw.method.length > 0;
    if (hasId && hasMethod) {
      // Server-initiated request (e.g. approval prompt or unsupported tool): deny safely without hanging.
      try {
        this.sendFrame({
          jsonrpc: '2.0',
          id: raw.id,
          error: { code: -32601, message: 'Server requests are disabled in non-interactive CrewOS mode' },
        });
      } catch {
        // Ignore send errors while tearing down.
      }
      return;
    }
    if (hasId) {
      const id = typeof raw.id === 'number' ? raw.id : Number(raw.id);
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (raw.error !== undefined && raw.error !== null) {
        const msg = isRecord(raw.error) && typeof raw.error.message === 'string'
          ? redactSecrets(raw.error.message, this.secrets).slice(0, 500)
          : 'RPC error';
        pending.reject(new Error(`CODEX_PROTOCOL_ERROR: ${pending.method}: ${msg}`));
      } else {
        pending.resolve(raw.result ?? {});
      }
      return;
    }
    if (hasMethod) {
      const params = isRecord(raw.params) ? raw.params : {};
      this.options.onNotification?.(raw.method as string, params);
    }
  }

  private fail(error: Error): void {
    if (this.failure || this.closed) return;
    this.failure = error;
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.pending.clear();
    this.options.onFatal?.(error);
  }

  async close(gracefulMs = 1_500): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('CODEX_ABORTED'));
    }
    this.pending.clear();
    this.closePromise = (async () => {
      const child = this.child;
      if (!child) return;
      try { child.stdin.end(); } catch { /* ignore */ }
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
      }
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }, gracefulMs);
      killTimer.unref();
      try {
        await this.exited;
      } finally {
        clearTimeout(killTimer);
      }
    })();
    return this.closePromise;
  }
}
