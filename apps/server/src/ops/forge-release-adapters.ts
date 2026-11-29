import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import { evaluationScope, verifyEvalReport, type EvalReport } from '../../../../packages/cli/src/eval.js';
import { sha256 } from '../../../../packages/cli/src/pack.js';
import { packRelease } from '../../../../packages/cli/src/release.js';
import { loadCrewPack } from '../../../../packages/protocol/src/crew.js';
import type { ForgeAdapters, VerifiedEval } from './crew-forge.js';

const maxReportBytes = 1_000_000;

export function createForgeReleaseAdapters(repoRoot: string): Required<ForgeAdapters> {
  const root = path.resolve(repoRoot);
  const reportsRoot = path.join(root, 'data', 'forge-reports');
  const releasesRoot = path.join(root, 'data', 'forge-releases');

  const verifyEval = async (reportPath: string): Promise<VerifiedEval> => {
    await mkdir(reportsRoot, { recursive: true, mode: 0o700 });
    const file = await assertSafePath(reportsRoot, path.relative(reportsRoot, path.resolve(reportPath)));
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > maxReportBytes) throw new Error('FORGE_REPORT_FILE_INVALID');
    const bytes = await readFile(file);
    if (bytes.length > maxReportBytes) throw new Error('FORGE_REPORT_FILE_INVALID');
    const report = JSON.parse(bytes.toString('utf8')) as EvalReport;
    await verifyEvalReport(report);
    if (report.evaluationScope !== evaluationScope) throw new Error('FORGE_REPORT_SCOPE_INVALID');
    return { source: 'crewpack-eval', evaluationScope, packHash: report.packHash,
      reportPath: path.resolve(reportPath), reportSha256: sha256(bytes), total: report.total, passed: report.passed,
      failures: report.failures, errors: report.errors, providerId: report.providerId,
      costUsd: null }; // PR09's signed report has no usage or cost field.
  };

  const publish: Required<ForgeAdapters>['publish'] = async (packDir, reportPath) => {
    const pack = await loadCrewPack(path.resolve(packDir));
    const canonical = path.join(root, 'crews', pack.manifest.id);
    if (pack.dir !== canonical) throw new Error('FORGE_PACK_PATH_INVALID');
    await assertSafePath(root, path.join('crews', pack.manifest.id, 'crew.yaml'));
    const verified = await verifyEval(reportPath);
    await mkdir(releasesRoot, { recursive: true, mode: 0o700 });
    if ((await lstat(releasesRoot)).isSymbolicLink()) throw new Error('FORGE_RELEASE_PATH_INVALID');
    const output = path.join(releasesRoot,
      `${pack.manifest.id}-${pack.manifest.version}-${verified.reportSha256.slice(0, 16)}-${randomUUID()}.crew.zip`);
    await assertSafePath(root, path.relative(root, output));
    const result = await packRelease(pack.dir, verified.reportPath, output);
    return { archivePath: result.outputPath, archiveSha256: result.archiveSha256,
      evalPassed: true, evaluationScope: result.evaluationScope };
  };
  return { verifyEval, publish };
}
