import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseRuntimeManifest } from './linux-runtime.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (process.platform !== 'darwin' || process.argv[2] !== 'install') throw new Error('Usage on macOS: node scripts/linux-runtime-install.mjs install');
const manifest = parseRuntimeManifest(readFileSync(path.join(root, '.crewos-linux-runtime.json'), 'utf8'), root);
const domain = `gui/${process.getuid()}`;
for (const label of ['cn.crewos.feishu-business', 'cn.crewos.feishu-admin']) {
  let loaded = false;
  try { execFileSync('launchctl', ['print', `${domain}/${label}`], { stdio: 'pipe' }); loaded = true; } catch { /* Already stopped. */ }
  if (loaded) throw new Error('NATIVE_CREWOS_CONSUMER_MUST_BE_STOPPED');
}
const escape = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const label = 'cn.crewos.linux-runtime';
const agentDir = path.join(os.homedir(), 'Library/LaunchAgents');
const plist = path.join(agentDir, `${label}.plist`);
const args = [manifest.limactl, 'start', '--foreground', manifest.instance];
const logRoot = path.join(root, 'data');
mkdirSync(logRoot, { recursive: true });
mkdirSync(agentDir, { recursive: true });
writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${args.map(arg => `<string>${escape(arg)}</string>`).join('')}</array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>30</integer>
<key>StandardOutPath</key><string>${escape(path.join(logRoot, 'linux-runtime.stdout.log'))}</string>
<key>StandardErrorPath</key><string>${escape(path.join(logRoot, 'linux-runtime.stderr.log'))}</string>
</dict></plist>`, { mode: 0o600 });
for (const native of ['cn.crewos.feishu-business', 'cn.crewos.feishu-admin'])
  execFileSync('launchctl', ['disable', `${domain}/${native}`]);
try { execFileSync('launchctl', ['bootout', `${domain}/${label}`], { stdio: 'pipe' }); } catch { /* First install. */ }
execFileSync('launchctl', ['bootstrap', domain, plist]);
console.log('Linux VM login startup installed; native CrewOS LaunchAgents disabled.');
