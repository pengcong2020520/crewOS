#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { accessSync, constants, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const runtimeDir = path.join(repoRoot, 'scripts', 'mermaid-runtime');
export const bundledCliPath = path.join(runtimeDir, 'node_modules', '.bin', 'mmdc');
const pinnedVersion = '12.2.0';

function executableFile(file, errorCode) {
  if (!file || !path.isAbsolute(file)) throw new Error(`${errorCode}_NOT_ABSOLUTE`);
  try {
    if (!statSync(file).isFile()) throw new Error(errorCode);
    accessSync(file, constants.X_OK);
  } catch {
    throw new Error(`${errorCode}_NOT_EXECUTABLE`);
  }
}

export function readResidentMermaidConfig(envFile = path.join(repoRoot, '.env.local')) {
  const values = parseEnv(readFileSync(envFile, 'utf8'));
  return {
    cliPath: values.CREWOS_MERMAID_CLI_PATH?.trim() ?? '',
    browserPath: values.PUPPETEER_EXECUTABLE_PATH?.trim() ?? '',
  };
}

export function checkResidentMermaidConfig({ cliPath = '', browserPath = '' }, baseEnv = process.env) {
  if (!cliPath) return { mode: 'code-block-fallback' };
  executableFile(cliPath, 'MERMAID_CLI');
  executableFile(browserPath, 'MERMAID_BROWSER');
  let version;
  try {
    version = execFileSync(cliPath, ['--version'], {
      encoding: 'utf8', timeout: 10_000, maxBuffer: 32_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: [path.dirname(process.execPath), baseEnv.PATH || '/usr/bin:/bin'].join(path.delimiter),
        PUPPETEER_EXECUTABLE_PATH: browserPath },
    }).trim();
  } catch {
    throw new Error('MERMAID_CLI_VERSION_CHECK_FAILED');
  }
  if (version !== pinnedVersion) throw new Error('MERMAID_CLI_VERSION_MISMATCH');
  const dir = mkdtempSync(path.join(tmpdir(), 'crewos-mermaid-check-'));
  try {
    const input = path.join(dir, 'diagram.mmd');
    const output = path.join(dir, 'diagram.png');
    writeFileSync(input, 'graph TD\nA-->B\n', { mode: 0o600 });
    const env = Object.fromEntries(['HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'DISPLAY', 'XDG_RUNTIME_DIR',
      'PUPPETEER_CACHE_DIR', 'FONTCONFIG_PATH'].flatMap((key) => baseEnv[key] ? [[key, baseEnv[key]]] : []));
    env.PATH = [path.dirname(process.execPath), baseEnv.PATH || '/usr/bin:/bin'].join(path.delimiter);
    env.PUPPETEER_EXECUTABLE_PATH = browserPath;
    try {
      execFileSync(cliPath, ['-i', input, '-o', output, '-b', 'white', '-s', '1'], {
        timeout: 30_000, maxBuffer: 100_000, stdio: ['ignore', 'pipe', 'ignore'], env,
      });
      const bytes = readFileSync(output);
      if (bytes.length <= 8 || bytes.length > 20_000_000 ||
        !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
        throw new Error('INVALID_PNG');
      }
    } catch {
      throw new Error('MERMAID_CLI_RENDER_CHECK_FAILED');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return { mode: 'png', version };
}

function install() {
  execFileSync('npm', ['ci', '--prefix', runtimeDir, '--omit=dev', '--no-audit', '--no-fund'], {
    env: { ...process.env, PUPPETEER_SKIP_DOWNLOAD: '1' }, stdio: 'inherit', timeout: 300_000,
  });
  executableFile(bundledCliPath, 'MERMAID_CLI');
  const version = execFileSync(bundledCliPath, ['--version'], {
    encoding: 'utf8', timeout: 10_000, maxBuffer: 32_000,
    env: { PATH: [path.dirname(process.execPath), process.env.PATH || '/usr/bin:/bin'].join(path.delimiter) },
  }).trim();
  if (version !== pinnedVersion) throw new Error('MERMAID_CLI_VERSION_MISMATCH');
  console.log(JSON.stringify({ mode: 'installed', version, cliPath: bundledCliPath }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const command = process.argv[2];
    if (command === 'install') install();
    else if (command === 'check') console.log(JSON.stringify(checkResidentMermaidConfig(readResidentMermaidConfig(process.argv[3]))));
    else throw new Error('Usage: node scripts/mermaid-runtime.mjs install|check');
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
