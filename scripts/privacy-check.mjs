import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const patterns = [
  ['feishu-id', /\b(?:omt_[a-z0-9]{16,}|o[ucnm]_x?[a-f0-9]{24,}|cli_[a-f0-9]{16,})\b/i],
  ['tenant-url', /\b(?!(?:accounts|open|example|www)\.)(?=[a-z0-9-]*\d)[a-z0-9-]{8,}\.(?:feishu\.cn|larksuite\.com)\b/i],
  ['home-path', /(?:\/Users\/(?!Shared\/)|\/home\/(?!node(?:\/|\b))|[A-Z]:[\\/]Users[\\/])[\w.-]+(?:[\\/]|$)/],
  ['private-key', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/],
  ['access-token', /\b(?:github_pat_[\w]{24,}|gh[pousr]_[a-zA-Z0-9]{25,}|sk-[a-zA-Z0-9_-]{20,}|AKIA[A-Z0-9]{16})\b/],
  ['credential', /\b(?:api[_-]?key|(?:app|client)[_-]?secret|access[_-]?token|refresh[_-]?token|password|x-api-key)["']?\s*[:=]\s*["']?(?!process\.env\.|payload\.|meter\.broker\.)[\w+./=-]{20,}|Bearer\s+[a-z0-9_.~+/-]{24,}/i],
];

export function findPrivateData(file, text) {
  const fixture = /^(?:test\/.*\.ts|scripts\/.*\.test\.mjs)$/.test(file);
  const findings = [];
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    const allow = fixture && line.match(/\/\/ privacy-check: allow ([a-z-]+) \S.+$/)?.[1];
    for (const [label, re] of patterns) {
      if (label !== allow && re.test(line)) findings.push({ file, line: i + 1, label });
    }
  }
  return findings;
}

// The two tracked templates are allowed only at the repository root.
export function isPrivateFile(file) {
  if (file === '.env.example' || file === '.env.local.example') return false;
  return /(?:^|\/)(?:\.env(?:rc|[._-][^/]*)?|\.npmrc|[^/]*\.(?:pem|key|p12|pfx|crew\.zip|(?:sqlite3?|db)(?:-wal|-shm|-journal)?))$/i.test(file);
}

// A release archive has no Git metadata. Never descend into runtime storage or a linked directory.
function* archiveFiles(dir = '') {
  for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (['.git', 'node_modules', 'dist', 'workspace', 'data', 'coverage'].includes(entry.name)) continue;
    const relative = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) yield* archiveFiles(relative);
    else if (entry.isFile()) yield relative;
  }
}

function check() {
  const files = existsSync(path.join(root, '.git'))
    ? execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean)
    : archiveFiles();
  let checked = 0;
  let issues = 0;
  for (const file of files) {
    const absolute = path.join(root, file);
    if (!existsSync(absolute) || !lstatSync(absolute).isFile()) continue;
    if (isPrivateFile(file)) {
      console.error('privacy: forbidden local file');
      issues++;
      continue;
    }
    const buf = readFileSync(absolute);
    if (buf.includes(0)) continue;
    checked++;
    for (const { line, label } of findPrivateData(file, buf.toString('utf8'))) {
      console.error('%s:%s privacy: %s', file, line, label);
      issues++;
    }
  }
  console.log('Privacy: %d text files checked, %d findings', checked, issues);
  if (issues) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) check();
