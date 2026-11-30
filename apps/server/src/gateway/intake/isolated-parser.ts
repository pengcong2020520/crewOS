import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { AttachmentKind, ParsedAttachment } from './types.js';
import { IntakeError } from './types.js';

const MAX_OUTPUT_BYTES = 6 * 1024 * 1024;

export function parseIsolated(kind: AttachmentKind, bytes: Buffer, signal?: AbortSignal, timeoutMs = 20_000): Promise<ParsedAttachment> {
  if (signal?.aborted) return Promise.reject(new IntakeError('INTAKE_CANCELLED'));
  const worker = fileURLToPath(new URL('./parse-worker.js', import.meta.url));
  const distRoot = path.resolve(path.dirname(worker), '../../../../..');
  const dependencyRoot = path.resolve(distRoot, '../node_modules');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      '--max-old-space-size=192', '--permission',
      `--allow-fs-read=${distRoot}`, `--allow-fs-read=${dependencyRoot}`,
      worker, kind,
    ], { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH ?? '' } });
    const output: Buffer[] = [];
    let outputSize = 0;
    let settled = false;
    const finish = (error?: Error, parsed?: ParsedAttachment): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else if (parsed) resolve(parsed);
      else reject(new IntakeError('INTAKE_PARSE_FAILED'));
    };
    const onAbort = (): void => { child.kill('SIGKILL'); finish(new IntakeError('INTAKE_CANCELLED')); };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(new IntakeError('INTAKE_TIMEOUT')); }, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      outputSize += chunk.length;
      if (outputSize > MAX_OUTPUT_BYTES) { child.kill('SIGKILL'); finish(new IntakeError('INTAKE_OUTPUT_LIMIT')); }
      else output.push(chunk);
    });
    child.stderr.on('data', () => { /* Never surface parser/library stderr containing document text. */ });
    child.on('error', () => finish(new IntakeError('INTAKE_WORKER_FAILED')));
    child.on('close', () => {
      if (settled) return;
      try {
        const result = JSON.parse(Buffer.concat(output).toString('utf8')) as { ok: boolean; parsed?: ParsedAttachment; code?: string };
        if (result.ok && result.parsed) finish(undefined, result.parsed);
        else finish(new IntakeError(result.code ?? 'INTAKE_PARSE_FAILED'));
      } catch { finish(new IntakeError('INTAKE_WORKER_FAILED')); }
    });
    child.stdin.on('error', () => { /* The child may reject input before stdin finishes. */ });
    child.stdin.end(bytes);
  });
}
