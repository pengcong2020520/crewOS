import { runtimeCapabilities, type HostEnvironment } from '../../../../packages/cli/src/doctor.js';

/** Host JSON is a claim; only a separately configured adapter can admit an external runtime. */
export function serviceRuntimeCapabilities(host?: HostEnvironment,
  configuredAdapters: ReadonlySet<string> = new Set()): ReadonlySet<string> {
  const declared = runtimeCapabilities(host);
  return new Set(['harness', 'messages-tool-use',
    ...[...configuredAdapters].filter(id => /^(?:openclaw|acp:codex)$/.test(id) && declared.has(id))]);
}
