import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { loadCrewPack } from '../../protocol/src/crew.js';
import { doctorCheckEnv, doctorCheckExecution, runtimeCapabilities, validatePackAssets, type HostEnvironment } from './doctor.js';
import { packDraft } from './pack.js';
import { doctorArchive } from './archive-doctor.js';
import { doctorCheckEvalDraft, evalCrewPack } from './eval.js';
import { exportEvalBundle, exportEvalCandidates } from './eval-bundle-export.js';
import { runEvalBridgeCli } from './eval-bridge.js';
import { initCrewPack, installCrewPack, packRelease } from './release.js';
import { PiGatewayClient, piGatewayConfigFromEnv } from '../../../apps/server/src/agents/pi-gateway-client.js';

function options(args: string[]): { positional: string[]; flags: Map<string, string> } {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index++) {
    const item = args[index]!;
    if (!item.startsWith('--')) { positional.push(item); continue; }
    const value = args[++index];
    if (!value || value.startsWith('--') || flags.has(item)) throw new Error('CREWPACK_OPTIONS_INVALID');
    flags.set(item, value);
  }
  return { positional, flags };
}
function requireFlags(flags: Map<string, string>, allowed: string[], required: string[]): void {
  if ([...flags.keys()].some((flag) => !allowed.includes(flag)) || required.some((flag) => !flags.has(flag))) {
    throw new Error('CREWPACK_OPTIONS_INVALID');
  }
}
async function hostEnvironment(file: string): Promise<HostEnvironment> {
  return JSON.parse(await readFile(path.resolve(file), 'utf8')) as HostEnvironment;
}

async function main(): Promise<void> {
  const [, , command, ...args] = process.argv;
  const { positional, flags } = options(args);
  const packArg = positional[0];
  if (command === 'init' && packArg && positional.length === 1) {
    requireFlags(flags, ['--template', '--root'], []);
    console.log(JSON.stringify(await initCrewPack(packArg, flags.get('--root') ?? path.resolve('crews'), flags.get('--template')), null, 2));
    return;
  }
  if (command === 'eval' && packArg && positional.length === 1) {
    requireFlags(flags, ['--host', '--report', '--diagnostics', '--max-cost-usd'], ['--host', '--report']);
    console.log(JSON.stringify(await evalCrewPack(path.resolve(packArg), await hostEnvironment(flags.get('--host')!),
      flags.get('--report')!, flags.get('--diagnostics'),
      flags.has('--max-cost-usd') ? { maxCostUsd: Number(flags.get('--max-cost-usd')) } : {}), null, 2));
    return;
  }
  if (command === 'pack' && packArg && positional.length === 1) {
    requireFlags(flags, ['--report', '--out', '--host'], ['--report', '--out']);
    const host = flags.has('--host') ? await hostEnvironment(flags.get('--host')!) : undefined;
    console.log(JSON.stringify(await packRelease(path.resolve(packArg), flags.get('--report')!, flags.get('--out')!, { host }), null, 2));
    return;
  }
  if (command === 'install' && packArg && positional.length === 1) {
    requireFlags(flags, ['--host', '--into'], ['--host', '--into']);
    console.log(JSON.stringify(await installCrewPack(packArg, await hostEnvironment(flags.get('--host')!), flags.get('--into')!), null, 2));
    return;
  }
  if (command === 'pack-draft' && packArg && positional[1] && positional.length === 2 && flags.size === 0) {
    console.log(JSON.stringify(await packDraft(path.resolve(packArg), path.resolve(positional[1])), null, 2));
    return;
  }
  if (command === 'export-eval-bundle' && packArg && positional[1] && positional.length === 2) {
    requireFlags(flags, ['--role'], []);
    console.log(JSON.stringify(await exportEvalBundle({
      packDir: path.resolve(packArg),
      outDir: path.resolve(positional[1]),
      roleId: flags.get('--role'),
    }), null, 2));
    return;
  }
  if (command === 'eval-bridge' && positional.length === 0) {
    requireFlags(flags, ['--pack-dir', '--mode'], []);
    await runEvalBridgeCli({
      packDir: flags.has('--pack-dir') ? path.resolve(flags.get('--pack-dir')!) : undefined,
      mode: flags.get('--mode'),
    });
    return;
  }
  if (command === 'export-eval-candidates' && packArg && positional[1] && positional.length === 2) {
    requireFlags(flags, ['--limit'], []);
    const limit = flags.has('--limit') ? Number(flags.get('--limit')) : undefined;
    console.log(JSON.stringify(await exportEvalCandidates({
      dbPath: path.resolve(packArg),
      outPath: path.resolve(positional[1]),
      ...(limit !== undefined ? { limit } : {}),
    }), null, 2));
    return;
  }
  if (command !== 'doctor' || !packArg || positional.length > 2 || flags.size) {
    throw new Error('Usage: npm run crewpack -- init|doctor|eval|pack|install|export-eval-bundle|eval-bridge|export-eval-candidates ... (see docs/reference/crewpack-cli.md)');
  }
  const hostArg = positional[1];
  if (packArg.endsWith('.zip')) {
    const host = hostArg ? await hostEnvironment(hostArg) : undefined;
    const result = await doctorArchive(path.resolve(packArg), host);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  const pack = await loadCrewPack(path.resolve(packArg));
  const assets = await validatePackAssets(pack);
  const host = hostArg ? await hostEnvironment(hostArg) : undefined;
  const execution = doctorCheckExecution(pack, runtimeCapabilities(host));
  const evaluation = await doctorCheckEvalDraft(pack);
  let gateway: { ok: boolean; issues: string[] } = { ok: true, issues: [] };
  if (pack.manifest.roles.some(role => role.runtime === 'pi' || role.runtime === 'codex')) {
    try { await new PiGatewayClient(piGatewayConfigFromEnv(process.env)).preflight(); }
    catch (error) { gateway = { ok: false, issues: [error instanceof Error ? error.message : 'PI_GATEWAY_UNAVAILABLE'] }; }
  }
  const environment = host
    ? doctorCheckEnv(pack.manifest.environmentContract, host)
    : { ok: false, issues: ['未提供 host-environment.json；环境能力尚未核验'] };
  const result = { pack: `${pack.manifest.id}@${pack.manifest.version}`, assets, execution, evaluation,
    environment, gateway, ready: assets.ok && execution.ok && evaluation.ok && environment.ok && gateway.ok };
  console.log(JSON.stringify(result, null, 2));
  if (!result.ready) process.exitCode = 1;
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : '';
  console.error(/^(?:EVAL_|PACK_|ARCHIVE_|CREWPACK_|PROMPTFOO_|INVALID_CREW_PACK:|Usage:)/.test(message) ? message : 'CREWPACK_UNEXPECTED_ERROR');
  process.exitCode = 1;
});
