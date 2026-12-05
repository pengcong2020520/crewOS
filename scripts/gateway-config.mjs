import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBifrostArtifacts, serializeBifrostArtifacts } from '../dist/packages/protocol/src/model-gateway-config.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const defaultGatewayConfigDir = path.join(root, 'data/model-gateway/generated');

export async function expectedGatewayFiles(projectRoot = root) {
  const manifest = JSON.parse(await readFile(path.join(projectRoot, 'config/models.json'), 'utf8'));
  const pricing = JSON.parse(await readFile(path.join(projectRoot, 'config/bifrost-pricing.json'), 'utf8'));
  return serializeBifrostArtifacts(buildBifrostArtifacts(manifest, pricing, { useLedgerEgress: true }));
}

export async function writeGatewayConfig(projectRoot = root, outputDir = defaultGatewayConfigDir) {
  const files = await expectedGatewayFiles(projectRoot);
  await mkdir(outputDir, { recursive: true, mode: 0o755 });
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(outputDir, name);
    const temporary = `${target}.${process.pid}.tmp`;
    await writeFile(temporary, content, { mode: 0o644, flag: 'wx' });
    await rename(temporary, target);
  }
  return { outputDir, model: 'opencode-go/gpt-6-luna' };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 0 && (args.length !== 2 || args[0] !== '--output-dir' || !path.isAbsolute(args[1]))) {
      throw new Error('GATEWAY_CONFIG_ARGUMENTS_INVALID');
    }
    const result = await writeGatewayConfig(root, args.length ? args[1] : defaultGatewayConfigDir);
    console.log(`GATEWAY_CONFIG_READY ${path.relative(root, result.outputDir)} ${result.model}`);
  } catch (error) {
    console.error(error.message?.startsWith('INVALID_') || error.message?.startsWith('GATEWAY_')
      ? error.message : 'GATEWAY_CONFIG_FAILED');
    process.exitCode = 1;
  }
}
