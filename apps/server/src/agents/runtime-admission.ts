import { runtimeCapabilities, type HostEnvironment } from '../../../../packages/cli/src/doctor.js';

/** Host JSON is a claim; only a separately configured adapter can admit an external runtime. */
export function serviceRuntimeCapabilities(host?: HostEnvironment,
  configuredAdapters?: ReadonlySet<string>): ReadonlySet<string> {
  const declared = runtimeCapabilities(host);
  // An explicit service inventory admits the legacy executor only if that
  // process actually constructed it. An omitted inventory keeps CLI defaults.
  return new Set([...(configuredAdapters === undefined || configuredAdapters.has('messages-tool-use')
    ? ['messages-tool-use'] : []),
    ...[...(configuredAdapters ?? [])].filter(id => (id === 'acp:codex' && declared.has(id)) || id === 'pi')]);
}
