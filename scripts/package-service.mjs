import { execFileSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPrivateFile } from './privacy-check.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const target = process.argv[2];
if (process.argv.length !== 3 || !target?.endsWith('.tar.gz')) {
  throw new Error('Usage: node scripts/package-service.mjs <archive.tar.gz>');
}
const archive = path.resolve(target);
const inputs = [
  'dist', 'apps', 'packages', 'scripts', 'test', 'crews', 'docs', 'deploy',
  'config/models.json', 'config/bifrost-pricing.json',
  '.dockerignore', 'AGENTS.md', 'tsconfig.json', 'package.json', 'package-lock.json', 'README.md', '.env.local.example',
];
const required = [
  'crews/mvp-fullstack-crew/workflow.yaml',
  'apps/server/src/engine/workflow.ts',
  'deploy/preview.compose.yaml',
  'config/models.json',
  'config/bifrost-pricing.json',
  'deploy/model-gateway.compose.yaml',
  'deploy/egress-ledger.Dockerfile',
  'dist/apps/server/src/gateway/egress-ledger-proxy.js',
  'dist/apps/server/src/gateway/egress-lease-store.js',
  'scripts/gateway-config.mjs',
  'deploy/resident-model-gateway.service',
  'scripts/mermaid-runtime/package-lock.json',
];

// Git ignores local files, but a recursive tar would still include them. Authorize
// the exact entries first, then feed that list to tar without another traversal.
const files = [];
function collect(relative) {
  if (relative === 'scripts/mermaid-runtime/node_modules') return;
  const file = path.join(root, relative);
  if (file === archive || isPrivateFile(relative) || ['.git', 'node_modules', 'workspace', 'data'].includes(path.basename(file))) {
    throw new Error('Service archive contains local state or dependencies');
  }
  const stat = lstatSync(file);
  if (stat.isFile()) files.push(relative);
  else if (stat.isDirectory()) {
    for (const entry of readdirSync(file)) collect(path.posix.join(relative, entry));
  } else throw new Error('Service archive contains a link or special file');
}

// The two explicit config inputs share the only parent not traversed by collect.
if (!lstatSync(path.join(root, 'config')).isDirectory()) throw new Error('Service archive contains a linked config directory');
for (const input of inputs) collect(input);

const staging = mkdtempSync(path.join(path.dirname(archive), '.crewos-package-'));
try {
  const pending = path.join(staging, 'service.tar.gz');
  execFileSync('tar', ['-czf', pending, '--no-recursion', '--null', '-T', '-'], {
    cwd: root, input: files.join('\0') + '\0', env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  const entries = new Set(execFileSync('tar', ['-tzf', pending], { encoding: 'utf8' }).trimEnd().split('\n'));
  for (const file of required) {
    if (!entries.has(file)) throw new Error('Missing service archive input: ' + file);
  }
  if (entries.size !== files.length) throw new Error('Service archive entry count mismatch');
  renameSync(pending, archive);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
