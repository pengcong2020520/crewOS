import { execFile as execFileCallback } from 'node:child_process';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { WhisperExecFile } from './asr-client.js';
import { createLocalProbeRunner, type MediaProbeSnapshot } from './media-preprocessor.js';

const PINNED_IMAGE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*@sha256:[a-f0-9]{64}$/;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'cmd', 'cmd.exe', 'powershell', 'powershell.exe']);

async function runDocker(file: string, args: readonly string[], options: Parameters<WhisperExecFile>[2]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFileCallback(file, args, {
      encoding: 'utf8', timeout: options.timeout, maxBuffer: options.maxBuffer,
      windowsHide: true, ...(options.signal ? { signal: options.signal } : {}),
    }, (error, stdout, stderr) => {
      if (error) reject(new Error('MEDIA_PROBE_FAILED'));
      else resolve({ stdout, stderr });
    });
  });
}

/** Probe an already fenced inbox file with the same pinned image used for rendering. */
export function createPinnedDockerProbeRunner(image: string, options: {
  dockerBin?: string;
  timeoutMs?: number;
  execFileImpl?: WhisperExecFile;
  stagingRoot?: string;
} = {}): (filePath: string) => Promise<MediaProbeSnapshot> {
  if (!PINNED_IMAGE.test(image)) throw new Error('MEDIA_IMAGE_NOT_PINNED');
  const dockerBin = options.dockerBin ?? 'docker';
  if (!dockerBin || dockerBin.includes('\0') || SHELLS.has(path.basename(dockerBin).toLowerCase())) {
    throw new Error('MEDIA_PROBE_BINARY');
  }
  const exec = options.execFileImpl ?? runDocker;
  return async (source: string) => {
    if (!path.isAbsolute(source) || source.includes('\0') || source.includes(',')
      || !/^[A-Za-z0-9._-]+$/.test(path.basename(source))) throw new Error('MEDIA_PROBE_PATH');
    const root = options.stagingRoot ?? path.join(tmpdir(), 'crewos-media-probe-staging');
    await mkdir(root, { recursive: true, mode: 0o700 });
    const rootInfo = await lstat(root);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || (rootInfo.mode & 0o077)) throw new Error('MEDIA_PROBE_STAGING');
    const stage = await mkdtemp(path.join(root, 'probe-'));
    try {
      const stagedFile = path.join(stage, path.basename(source));
      const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if (!(await input.stat()).isFile()) throw new Error('MEDIA_PROBE_PATH');
        const output = await open(stagedFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
        try {
          const buffer = Buffer.allocUnsafe(1024 * 1024);
          for (;;) {
            const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
            if (!bytesRead) break;
            let offset = 0;
            while (offset < bytesRead) offset += (await output.write(buffer, offset, bytesRead - offset)).bytesWritten;
          }
        } finally { await output.close(); }
      } finally { await input.close(); }
      await chmod(stagedFile, 0o444);
      await chmod(stage, 0o555);
      const probe = createLocalProbeRunner({
        ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
        execFileImpl: async (command, args, execOptions) => {
          if (command !== 'ffmpeg' && command !== 'ffprobe') throw new Error('MEDIA_PROBE_ARGV');
          const commandSource = command === 'ffprobe' ? args.at(-1) : args[args.indexOf('-i') + 1];
          if (commandSource !== source) throw new Error('MEDIA_PROBE_ARGV');
          const dockerArgs = [
            'run', '--rm', '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL',
            '--security-opt=no-new-privileges:true', '--user=65534:65534', '--pids-limit=64',
            '--memory=512m', '--cpus=1', '--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=16m',
            '--mount', `type=bind,source=${stage},target=/inputs,readonly`,
            image, command, ...args.map((arg) => arg === source ? `/inputs/${path.basename(source)}` : arg),
          ];
          try { return await exec(dockerBin, dockerArgs, execOptions); }
          catch { throw new Error('MEDIA_PROBE_FAILED'); }
        },
      });
      return await probe(source);
    } finally { await chmod(stage, 0o700).catch(() => {}); await rm(stage, { recursive: true, force: true }); }
  };
}
