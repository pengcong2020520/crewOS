export function externalRuntimeSelection(env: NodeJS.ProcessEnv): ReadonlySet<string> {
  const ids = (env.CREWOS_EXTERNAL_RUNTIMES ?? '').split(',').map(v => v.trim()).filter(Boolean);
  if (new Set(ids).size !== ids.length || ids.some(id => id !== 'pi')) {
    throw new Error('EXTERNAL_RUNTIME_SELECTION_INVALID');
  }
  return new Set(ids);
}
