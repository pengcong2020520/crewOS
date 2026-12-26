/** Restrict correlation headers to the configured OpenCode Go routes. */
export function isOpenCodeGoEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    return url.origin === 'https://opencode.ai' && !url.username && !url.password
      && (url.pathname.startsWith('/inference/go/') || url.pathname.startsWith('/zen/go/'));
  } catch {
    return false;
  }
}
