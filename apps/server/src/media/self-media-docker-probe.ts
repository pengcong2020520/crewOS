import { execFile as execFileCallback } from 'node:child_process';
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
} = {}): (filePath: string) => Promise<MediaProbeSnapshot> {
  if (!PINNED_IMAGE.test(image)) throw new Error('MEDIA_IMAGE_NOT_PINNED');
  const dockerBin = options.dockerBin ?? 'docker';
  if (!dockerBin || dockerBin.includes('\0') || SHELLS.has(path.basename(dockerBin).toLowerCase())) {
    throw new Error('MEDIA_PROBE_BINARY');
  }
  const exec = options.execFileImpl ?? runDocker;
  return createLocalProbeRunner({
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    execFileImpl: async (command, args, execOptions) => {
      if (command !== 'ffmpeg' && command !== 'ffprobe') throw new Error('MEDIA_PROBE_ARGV');
      const source = command === 'ffprobe' ? args.at(-1) : args[args.indexOf('-i') + 1];
      if (!source || !path.isAbsolute(source) || source.includes('\0') || source.includes(',')
        || !/^[A-Za-z0-9._-]+$/.test(path.basename(source))) throw new Error('MEDIA_PROBE_PATH');
      const containerFile = `/inputs/${path.basename(source)}`;
      const dockerArgs = [
        'run', '--rm', '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL',
        '--security-opt=no-new-privileges:true', '--user=0:0', '--pids-limit=64',
        '--memory=512m', '--cpus=1', '--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=16m',
        '--mount', `type=bind,source=${path.dirname(source)},target=/inputs,readonly`,
        image, command, ...args.map((arg) => arg === source ? containerFile : arg),
      ];
      try { return await exec(dockerBin, dockerArgs, execOptions); }
      catch { throw new Error('MEDIA_PROBE_FAILED'); }
    },
  });
}
