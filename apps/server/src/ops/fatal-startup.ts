import { writeSync } from 'node:fs';

/** A failed resident initialization must terminate even when an SDK owns a referenced timer. */
export function fatalStartup(error: unknown, closeStorage?: () => void): never {
  const message = error instanceof Error ? error.message : String(error);
  const code = message.match(/^([A-Z][A-Z0-9_]+)(?=:|\s|$)/)?.[1] ?? 'STARTUP_FAILED';
  try { writeSync(2, `CrewOS startup failed: ${code}\n`); } catch { /* Exit even if stderr is unavailable. */ }
  try { closeStorage?.(); }
  catch {
    try { writeSync(2, 'CrewOS startup storage cleanup failed: STARTUP_CLEANUP_FAILED\n'); }
    catch { /* Exit even if stderr is unavailable. */ }
  }
  process.exit(1);
}
