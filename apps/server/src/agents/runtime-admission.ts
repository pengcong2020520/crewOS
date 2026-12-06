import { runtimeCapabilities, type HostEnvironment } from '../../../../packages/cli/src/doctor.js';

const supportedExternalRuntimes = new Set(['pi', 'codex']);

/** Host JSON is a claim; only a separately configured adapter can admit an external runtime. */
export function serviceRuntimeCapabilities(host?: HostEnvironment,
  configuredAdapters?: ReadonlySet<string>): ReadonlySet<string> {
  const declared = runtimeCapabilities(host);
  return new Set([...(configuredAdapters ?? [])].filter(id => supportedExternalRuntimes.has(id)
    && (!host?.runtimeCapabilities || declared.has(id))));
}
