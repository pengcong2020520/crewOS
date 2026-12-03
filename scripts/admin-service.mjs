#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { delegateLinuxService } from './linux-runtime.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const adminServiceLabel = 'cn.crewos.feishu-admin';
const target = `gui/${process.getuid()}/${adminServiceLabel}`;
const agentDir = path.join(os.homedir(), 'Library', 'LaunchAgents');
const plist = path.join(agentDir, `${adminServiceLabel}.plist`);
const dataDir = path.join(root, 'data');
const envFile = path.join(root, '.env.local');
const entry = path.join(root, 'dist/apps/server/src/admin-dev.js');

function xml(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

export function validateAdminServiceEnv(body) {
  let values;
  try { values = parseEnv(body); }
  catch { throw new Error('ADMIN_SERVICE_CONFIG_INVALID'); }
  const businessAppId = values.FEISHU_APP_ID?.trim();
  const adminAppId = values.FEISHU_ADMIN_APP_ID?.trim();
  const adminSecret = values.FEISHU_ADMIN_APP_SECRET?.trim();
  const notifyChatId = values.FEISHU_ADMIN_NOTIFY_CHAT_ID?.trim();
  const unionIds = new Set((values.FEISHU_ADMIN_UNION_IDS ?? '').split(',').map((value) => value.trim()).filter(Boolean));
  const opsChatIds = new Set((values.FEISHU_ADMIN_OPS_CHAT_IDS ?? '').split(',').map((value) => value.trim()).filter(Boolean));
  if (!businessAppId || !adminAppId || !adminSecret || !notifyChatId || !unionIds.size || !opsChatIds.size) {
    throw new Error('ADMIN_SERVICE_CONFIG_INVALID');
  }
  if (businessAppId === adminAppId) throw new Error('ADMIN_APP_MUST_BE_INDEPENDENT');
  if (!opsChatIds.has(notifyChatId)) throw new Error('ADMIN_NOTIFY_CHAT_NOT_ALLOWED');
}

export function checkAdminServicePreflight(configFile = envFile, compiledEntry = entry) {
  if (!existsSync(configFile) || !existsSync(compiledEntry) || !statSync(compiledEntry).isFile()) {
    throw new Error('ADMIN_SERVICE_BUILD_OR_CONFIG_MISSING');
  }
  const configStat = lstatSync(configFile);
  if (!configStat.isFile() || configStat.isSymbolicLink() || configStat.uid !== process.getuid() ||
    (configStat.mode & 0o077)) throw new Error('ADMIN_SERVICE_CONFIG_NOT_PRIVATE');
  validateAdminServiceEnv(readFileSync(configFile, 'utf8'));
}

export function renderAdminServicePlist(input = {}) {
  const serviceRoot = input.root ?? root;
  const serviceEnv = input.envFile ?? envFile;
  const serviceEntry = input.entry ?? entry;
  const serviceNode = input.node ?? process.execPath;
  const serviceData = input.dataDir ?? dataDir;
  const args = [serviceNode, `--env-file=${serviceEnv}`, serviceEntry];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${adminServiceLabel}</string>
<key>ProgramArguments</key><array>${args.map((arg) => `<string>${xml(arg)}</string>`).join('')}</array>
<key>WorkingDirectory</key><string>${xml(serviceRoot)}</string>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>10</integer>
<key>StandardOutPath</key><string>${xml(path.join(serviceData, 'admin-service.stdout.log'))}</string>
<key>StandardErrorPath</key><string>${xml(path.join(serviceData, 'admin-service.stderr.log'))}</string>
</dict></plist>`;
}

function launchctl(...args) {
  return execFileSync('launchctl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
function installed() { return existsSync(plist); }
function loaded() {
  try { return launchctl('print', target); } catch { return undefined; }
}
function ensurePlist() {
  if (!installed()) throw new Error('ADMIN_SERVICE_NOT_INSTALLED');
  const info = lstatSync(plist);
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error('ADMIN_SERVICE_PLIST_NOT_PRIVATE');
  }
}
function waitForUnload() {
  for (let attempt = 0; attempt < 20 && loaded(); attempt++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
  }
  if (loaded()) throw new Error('ADMIN_SERVICE_DID_NOT_STOP');
}
function install() {
  if (process.platform !== 'darwin') throw new Error('ADMIN_SERVICE_MACOS_REQUIRED');
  checkAdminServicePreflight();
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  if (installed()) ensurePlist();
  if (loaded()) {
    launchctl('bootout', target);
    waitForUnload();
  }
  writeFileSync(plist, renderAdminServicePlist(), { mode: 0o600 });
  chmodSync(plist, 0o600);
  launchctl('bootstrap', `gui/${process.getuid()}`, plist);
  console.log(`CrewOS admin service started: ${target}`);
}
function start() {
  if (process.platform !== 'darwin') throw new Error('ADMIN_SERVICE_MACOS_REQUIRED');
  checkAdminServicePreflight();
  ensurePlist();
  if (readFileSync(plist, 'utf8') !== renderAdminServicePlist()) throw new Error('ADMIN_SERVICE_PLIST_STALE');
  if (loaded()) launchctl('kickstart', '-k', target);
  else launchctl('bootstrap', `gui/${process.getuid()}`, plist);
  console.log(`CrewOS admin service started: ${target}`);
}
function stop() {
  if (loaded()) launchctl('bootout', target);
  console.log(`CrewOS admin service stopped: ${target}`);
}
function status() {
  const info = loaded();
  const pid = info?.match(/\bpid = (\d+)/)?.[1];
  const state = info?.match(/\bstate = ([^\n]+)/)?.[1]?.trim();
  console.log(JSON.stringify({ label: adminServiceLabel, installed: installed(), loaded: Boolean(info),
    state: state ?? null, pid: pid ? Number(pid) : null,
    stdout: path.join(dataDir, 'admin-service.stdout.log'), stderr: path.join(dataDir, 'admin-service.stderr.log') }));
}
function uninstall() {
  stop();
  if (installed()) {
    ensurePlist();
    unlinkSync(plist);
  }
  console.log('CrewOS admin LaunchAgent removed; local data and credentials retained.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const command = process.argv[2];
    if (command !== 'check' && delegateLinuxService(root, 'admin', command)) { /* Keep the native consumer stopped. */ }
    else if (command === 'install') install();
    else if (command === 'start') start();
    else if (command === 'stop') stop();
    else if (command === 'status') status();
    else if (command === 'uninstall') uninstall();
    else if (command === 'check') {
      checkAdminServicePreflight();
      console.log(JSON.stringify({ label: adminServiceLabel, ready: true }));
    } else throw new Error('Usage: node scripts/admin-service.mjs install|start|stop|status|uninstall|check');
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
