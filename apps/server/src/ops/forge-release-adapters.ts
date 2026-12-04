import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import { evaluationScope, verifyEvalReport, type EvalReport } from '../../../../packages/cli/src/eval.js';
import { sha256 } from '../../../../packages/cli/src/pack.js';
import { packRelease } from '../../../../packages/cli/src/release.js';
import type { HostEnvironment } from '../../../../packages/cli/src/doctor.js';
import { loadCrewPack } from '../../../../packages/protocol/src/crew.js';
import type { ForgeAdapters, VerifiedEval } from './crew-forge.js';
import { serviceRuntimeCapabilities } from '../agents/runtime-admission.js';

const maxReportBytes = 1_000_000;

export function createForgeReleaseAdapters(repoRoot: string, host?: HostEnvironment,
  configuredAdapters?: ReadonlySet<string>): Required<ForgeAdapters> {
  const root = path.resolve(repoRoot);
  const reportsRoot = path.join(root, 'data', 'forge-reports');
  const releasesRoot = path.join(root, 'data', 'forge-releases');

  const verifyEval = async (reportPath: string,
    options?: { allowExpiredReport?: boolean }): Promise<VerifiedEval> => {
    await mkdir(reportsRoot, { recursive: true, mode: 0o700 });
    const file = await assertSafePath(reportsRoot, path.relative(reportsRoot, path.resolve(reportPath)));
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > maxReportBytes) throw new Error('FORGE_REPORT_FILE_INVALID');
    const bytes = await readFile(file);
    if (bytes.length > maxReportBytes) throw new Error('FORGE_REPORT_FILE_INVALID');
    const report = JSON.parse(bytes.toString('utf8')) as EvalReport;
    await verifyEvalReport(report, !options?.allowExpiredReport);
    if (report.evaluationScope !== evaluationScope) throw new Error('FORGE_REPORT_SCOPE_INVALID');
    return { source: 'crewpack-eval', evaluationScope, packHash: report.packHash,
      reportPath: path.resolve(reportPath), reportSha256: sha256(bytes), total: report.total, passed: report.passed,
      failures: report.failures, errors: report.errors, providerId: report.providerId,
      costUsd: null, ...(report.modelRequests ? { modelRequests: report.modelRequests } : {}) }; // PR09's signed report has no cost field.
  };

  const publish: Required<ForgeAdapters>['publish'] = async (packDir, reportPath, sessionId, options) => {
    if (!/^[a-f0-9-]{36}$/.test(sessionId)) throw new Error('FORGE_SESSION_ID_INVALID');
    const pack = await loadCrewPack(path.resolve(packDir));
    const canonical = path.join(root, 'crews', pack.manifest.id);
    if (pack.dir !== canonical) throw new Error('FORGE_PACK_PATH_INVALID');
    await assertSafePath(root, path.join('crews', pack.manifest.id, 'crew.yaml'));
    const verified = await verifyEval(reportPath, options);
    if (options?.expectedReportSha256 && verified.reportSha256 !== options.expectedReportSha256)
      throw new Error('FORGE_REPORT_CHANGED');
    await mkdir(releasesRoot, { recursive: true, mode: 0o700 });
    if ((await lstat(releasesRoot)).isSymbolicLink()) throw new Error('FORGE_RELEASE_PATH_INVALID');
    const output = path.join(releasesRoot, `${sessionId}.crew.zip`);
    const temporary = path.join(releasesRoot, `.pending-${randomUUID()}.crew.zip`);
    await assertSafePath(root, path.relative(root, output));
    await assertSafePath(root, path.relative(root, temporary));
    try {
      const result = await packRelease(pack.dir, verified.reportPath, temporary,
        { ...options, host, availableRuntimes: serviceRuntimeCapabilities(host, configuredAdapters) });
      if (options?.expectedReportSha256 && result.reportSha256 !== options.expectedReportSha256)
        throw new Error('FORGE_REPORT_CHANGED');
      if ((await lstat(temporary)).size > 10_000_000) throw new Error('FORGE_RELEASE_SIZE_LIMIT');
      let linked = false;
      try { await link(temporary, output); linked = true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      try {
        const safeOutput = await assertSafePath(root, path.relative(root, output));
        const info = await lstat(safeOutput);
        if (!info.isFile() || info.size > 10_000_000) throw new Error('FORGE_RELEASE_CONFLICT');
        const outputBytes = await readFile(safeOutput);
        const embeddedReport = unzipSync(outputBytes)['crewpack.eval.json'];
        if (sha256(outputBytes) !== result.archiveSha256 ||
          !embeddedReport || (options?.expectedReportSha256 && sha256(embeddedReport) !== options.expectedReportSha256)) {
          throw new Error('FORGE_RELEASE_CONFLICT');
        }
      } catch (error) {
        if (linked) await rm(output, { force: true });
        throw error;
      }
      return { archivePath: output, archiveSha256: result.archiveSha256,
        evalPassed: true, evaluationScope: result.evaluationScope };
    } finally { await rm(temporary, { force: true }); }
  };
  return { verifyEval, publish };
}
