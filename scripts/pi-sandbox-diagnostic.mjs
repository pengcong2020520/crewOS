import path from 'node:path';

// Local acceptance diagnostics only. Never return raw sandbox output here.
function safeSpecifier(value) {
  if (!value || value.length > 160) return undefined;
  const specifier = value.startsWith('file:///work/') ? value.slice('file://'.length) : value;
  if (specifier.startsWith('/work/')) {
    const parts = specifier.slice('/work/'.length).split('/');
    return parts.every((part) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part)) ? specifier : undefined;
  }
  return /^@?[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(specifier) && !specifier.split('/').includes('..')
    ? specifier : undefined;
}

export function summarizePiSandboxRun(result) {
  const output = String(result.output ?? '');
  const count = (label) => Number(output.match(new RegExp(`(?:^|\\n)(?:ℹ|#) ${label} (\\d+)`))?.[1] ?? 0);
  const missing = output.match(/Cannot find (?:module|package) ['"]([^'"\r\n]+)['"]/)?.[1];
  const importer = output.match(/imported from (?:file:\/\/)?(\/work\/[^\s'"\r\n]+)/)?.[1]
    ?? output.match(/Require stack:\s*(?:#\s*)?-\s*(\/work\/[^\s'"\r\n]+)/)?.[1];
  const safeImporter = safeSpecifier(importer);
  const resolvedMissing = missing?.startsWith('.') && safeImporter?.startsWith('/work/')
    ? path.posix.resolve(path.posix.dirname(safeImporter), missing) : missing;
  return {
    exitCode: result.exitCode, timedOut: result.timedOut,
    tests: count('tests'), pass: count('pass'), fail: count('fail'),
    failedCaseCount: [...output.matchAll(/(?:^|\n)(?:✖ |not ok \d+ - )/g)].length,
    classes: ['ERR_MODULE_NOT_FOUND', 'EACCES', 'ENOENT', 'SyntaxError',
      'ReferenceError', 'TypeError', 'AssertionError', 'ERR_ASSERTION',
      'ERR_TEST_FAILURE', 'testCodeFailure', 'Could not find']
      .filter((name) => output.includes(name)),
    ...(missing ? { missingSpecifier: safeSpecifier(resolvedMissing) ?? '[REDACTED]' } : {}),
    ...(importer ? { importedFrom: safeImporter ?? '[REDACTED]' } : {}),
  };
}
