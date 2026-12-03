import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync, writeFileSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkResidentMermaidConfig, readResidentMermaidConfig } from './mermaid-runtime.mjs';
import { delegateLinuxService } from './linux-runtime.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const label = 'cn.crewos.feishu-business';
const target = `gui/${process.getuid()}/${label}`;
const agentDir = path.join(os.homedir(), 'Library', 'LaunchAgents');
const plist = path.join(agentDir, `${label}.plist`);
const dataDir = path.join(root, 'data');
const envFile = path.join(root, '.env.local');
const entry = path.join(root, 'dist/apps/server/src/feishu-dev.js');

function xml(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}
function launchctl(...args) {
  return execFileSync('launchctl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
function installed() { return existsSync(plist); }
function loaded() {
  try { return launchctl('print', target); } catch { return undefined; }
}
function install() {
  if (process.platform !== 'darwin') throw new Error('CrewOS LaunchAgent requires macOS');
  if (!existsSync(envFile) || !existsSync(entry)) throw new Error('Build and .env.local are required before service install');
  if (statSync(envFile).mode & 0o077) throw new Error('.env.local must be private (chmod 600 .env.local)');
  // Validate the new service before stopping the existing long connection.
  const mermaid = checkResidentMermaidConfig(readResidentMermaidConfig(envFile));
  const dockerBin = execFileSync('which', ['docker'], { encoding: 'utf8' }).trim();
  if (!path.isAbsolute(dockerBin) || !existsSync(dockerBin)) throw new Error('Docker CLI must be installed before CrewOS service install');
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  if (installed() && loaded()) {
    launchctl('bootout', target);
    for (let attempt = 0; attempt < 20 && loaded(); attempt++)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
    if (loaded()) throw new Error('Existing CrewOS service did not stop before reinstall');
  }
  const args = [process.execPath, `--env-file=${envFile}`, entry];
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${args.map((arg) => `<string>${xml(arg)}</string>`).join('')}</array>
<key>WorkingDirectory</key><string>${xml(root)}</string>
<key>EnvironmentVariables</key><dict><key>CREWOS_DOCKER_BIN</key><string>${xml(dockerBin)}</string></dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>10</integer>
<key>StandardOutPath</key><string>${xml(path.join(dataDir, 'service.stdout.log'))}</string>
<key>StandardErrorPath</key><string>${xml(path.join(dataDir, 'service.stderr.log'))}</string>
</dict></plist>`;
  writeFileSync(plist, body, { mode: 0o600 });
  launchctl('bootstrap', `gui/${process.getuid()}`, plist);
  console.log(`CrewOS service started: ${target}; Mermaid mode: ${mermaid.mode}`);
}
function start() {
  if (!installed()) throw new Error('Install CrewOS LaunchAgent first');
  if (loaded()) launchctl('kickstart', '-k', target);
  else launchctl('bootstrap', `gui/${process.getuid()}`, plist);
  console.log(`CrewOS service started: ${target}`);
}
function stop() {
  if (loaded()) launchctl('bootout', target);
  console.log(`CrewOS service stopped: ${target}`);
}
function status() {
  const info = loaded();
  const pid = info?.match(/\bpid = (\d+)/)?.[1];
  const state = info?.match(/\bstate = ([^\n]+)/)?.[1]?.trim();
  console.log(JSON.stringify({ label, installed: installed(), loaded: Boolean(info), state: state ?? null, pid: pid ? Number(pid) : null,
    stdout: path.join(dataDir, 'service.stdout.log'), stderr: path.join(dataDir, 'service.stderr.log') }));
}
function uninstall() {
  stop();
  if (installed()) unlinkSync(plist);
  console.log('CrewOS LaunchAgent removed; local data and credentials retained.');
}
const command = process.argv[2];
if (delegateLinuxService(root, 'business', command)) { /* The native service stays stopped after migration. */ }
else if (command === 'install') install();
else if (command === 'start') start();
else if (command === 'stop') stop();
else if (command === 'status') status();
else if (command === 'uninstall') uninstall();
else throw new Error('Usage: node scripts/service.mjs install|start|stop|status|uninstall');
