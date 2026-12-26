/** Shared before exporting evaluation records or persisting diagnostic text. */
export function redactSensitiveText(input: string): string {
  return input
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/gi, '[REDACTED_PRIVATE_KEY]')
    .replace(/\b(Bearer|Basic)[ \t]+[^\s"',;)\]}]+/gi, '$1 [REDACTED_TOKEN]')
    .replace(/\b(?:sk-ant-|sk-proj-|sk-|gh[pousr][_-]|github_pat_|xox[baprs]-|AIza)[A-Za-z0-9._-]{8,}/g, '[REDACTED_SECRET]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
    // Keep the location for diagnosis, but discard the whole query and fragment including signed values.
    .replace(/((?:https?:\/\/|\/)[^\s?#"'<>]*)[?#][^\s"'<>]*/gi, '$1?[REDACTED]')
    .replace(/\b(?:set-cookie|cookie|authorization)\s*:\s*[^\r\n]+/gi, '[REDACTED_HEADER]')
    .replace(/(\b(?:[A-Za-z0-9]+[_-])*(?:api[_-]?key|(?:access|refresh)?[_-]?token|secret|password|passwd|auth(?:orization)?|cookie|(?:app|client)[_-]?secret|encrypt[_-]?key|verification[_-]?token)["']?[ \t]*[:=][ \t]*)(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[^\r\n,;&}\]]+)/gi, '$1[REDACTED_SECRET]')
    .replace(/(?:\/(?:Users|home|root|private\/var\/folders)\/|[a-z]:[\\/]+Users[\\/]+)[^'"\r\n)]+/gi, '[HOST_PATH]')
    .replace(/\b(?:ou|on|oc|om|omt|cli)_[A-Za-z0-9]{6,}\b/g, '[REDACTED_FEISHU_ID]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[REDACTED_PHONE]')
    .replace(/(?<!\d)\d{17}[\dXx](?!\d)/g, '[REDACTED_GOV_ID]');
}
