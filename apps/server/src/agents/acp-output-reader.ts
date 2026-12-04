import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';

export async function readAcpOutput(root: string, relative: string,
  /** Trusted boundary probe for deterministic adversarial I/O tests; never a model tool option. */
  ioProbe?: { afterReadChunk(): Promise<void> }): Promise<string> {
  const safe = await assertSafePath(root, relative);
  const before = await lstat(safe);
  const handle = await open(safe, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await handle.stat();
    if (!before.isFile() || !st.isFile() || st.size > 60_000 || before.dev !== st.dev || before.ino !== st.ino
      || before.size !== st.size || before.mtimeMs !== st.mtimeMs || before.ctimeMs !== st.ctimeMs) throw new Error('ACP_OUTPUT_INVALID');
    const data = Buffer.alloc(60_001); let bytesRead = 0;
    while (bytesRead < data.length) {
      const chunk = await handle.read(data,bytesRead,Math.min(16*1024,data.length-bytesRead),bytesRead);
      if (!chunk.bytesRead) break;
      bytesRead += chunk.bytesRead;
      await ioProbe?.afterReadChunk();
    }
    if (bytesRead !== st.size || bytesRead > 60_000) throw new Error('ACP_OUTPUT_INVALID');
    const after = await handle.stat();
    const current = await lstat(await assertSafePath(root,relative));
    if (!current.isFile() || after.dev !== st.dev || after.ino !== st.ino || current.dev !== st.dev || current.ino !== st.ino
      || after.size !== bytesRead || current.size !== bytesRead || after.mtimeMs !== st.mtimeMs || current.mtimeMs !== st.mtimeMs
      || after.ctimeMs !== st.ctimeMs || current.ctimeMs !== st.ctimeMs) throw new Error('ACP_OUTPUT_CHANGED_DURING_READ');
    const bytes = data.subarray(0, bytesRead);
    const text = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!text.trim() || !Buffer.from(text).equals(bytes)) throw new Error('ACP_OUTPUT_INVALID');
    return text;
  } finally { await handle.close(); }
}
