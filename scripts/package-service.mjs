import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
execFileSync('tar', ['--exclude=scripts/mermaid-runtime/node_modules', '-czf', archive, ...inputs], {
  cwd: root, stdio: 'inherit', env: { ...process.env, COPYFILE_DISABLE: '1' },
});

const entries = new Set(execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).split('\n'));
for (const file of [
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
]) {
  if (!entries.has(file)) throw new Error('Missing service archive input: ' + file);
}
for (const file of entries) {
  if (/(^|\/)(node_modules|\.env(?:\.local)?|workspace|data|[^/]*\.sqlite(?:-wal|-shm)?)(\/|$)/.test(file)) {
    throw new Error('Service archive contains local state or dependencies');
  }
}
