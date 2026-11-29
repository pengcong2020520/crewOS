import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { loadCrewPack } from '../../protocol/src/crew.js';
import { doctorCheckEnv, doctorCheckExecution, validatePackAssets, type HostEnvironment } from './doctor.js';
import { packDraft } from './pack.js';
import { doctorArchive } from './archive-doctor.js';

async function main(): Promise<void> {
  const [, , command, packArg, hostArg] = process.argv;
  if (command === 'pack-draft' && packArg && hostArg) {
    console.log(JSON.stringify(await packDraft(path.resolve(packArg), path.resolve(hostArg)), null, 2));
    return;
  }
  if (command !== 'doctor' || !packArg) throw new Error('Usage: npm run doctor -- <pack-directory> [host-environment.json]');
  if (packArg.endsWith('.zip')) {
    const host = hostArg ? JSON.parse(await readFile(path.resolve(hostArg), 'utf8')) as HostEnvironment : undefined;
    const result = await doctorArchive(path.resolve(packArg), host);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  const pack = await loadCrewPack(path.resolve(packArg));
  const assets = await validatePackAssets(pack);
  const execution = doctorCheckExecution(pack);
  const environment = hostArg
    ? doctorCheckEnv(pack.manifest.environmentContract, JSON.parse(await readFile(path.resolve(hostArg), 'utf8')) as HostEnvironment)
    : { ok: false, issues: ['未提供 host-environment.json；环境能力尚未核验'] };
  const result = { pack: `${pack.manifest.id}@${pack.manifest.version}`, assets, execution, environment, ready: assets.ok && execution.ok && environment.ok };
  console.log(JSON.stringify(result, null, 2));
  if (!result.ready) process.exitCode = 1;
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
