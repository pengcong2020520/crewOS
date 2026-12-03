import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

export interface MermaidRenderer { render(code: string, signal?: AbortSignal): Promise<Buffer> }
const run = promisify(execFile);
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const rendererEnvironment = () => ({
  ...Object.fromEntries([
  'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'DISPLAY', 'XDG_RUNTIME_DIR',
  'PUPPETEER_EXECUTABLE_PATH', 'PUPPETEER_CACHE_DIR', 'FONTCONFIG_PATH',
].flatMap((key) => process.env[key] ? [[key, process.env[key]!]] : [])),
  PATH: [path.dirname(process.execPath), process.env.PATH || '/usr/bin:/bin'].join(path.delimiter),
});

export class MmdcRenderer implements MermaidRenderer {
  private checked = false;
  constructor(readonly executablePath: string) {
    if (!path.isAbsolute(executablePath)) throw new Error('MERMAID_RENDERER_PATH_NOT_ABSOLUTE');
  }
  private async checkVersion(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.checked) return;
    const { stdout } = await run(this.executablePath, ['--version'], { timeout: 10_000, maxBuffer: 32_000, env: rendererEnvironment(), signal });
    if (stdout.trim() !== '12.2.0') throw new Error('MERMAID_RENDERER_VERSION_MISMATCH');
    this.checked = true;
  }
  async render(code: string, signal?: AbortSignal): Promise<Buffer> {
    signal?.throwIfAborted();
    if (!code.trim() || code.length > 30_000) throw new Error('MERMAID_RENDERER_INPUT_REJECTED');
    // Treat only these bare label breaks as spacing; HTML never reaches mmdc.
    const renderedCode = code.replace(/<br(?: ?\/)?>/gi, ' ');
    if (!renderedCode.trim() || /%%\{|(?:https?|file|data|javascript):|<\/?[a-z!]|^\s*click\b/mi.test(renderedCode)) {
      throw new Error('MERMAID_RENDERER_INPUT_REJECTED');
    }
    await this.checkVersion(signal);
    signal?.throwIfAborted();
    const dir = await mkdtemp(path.join(tmpdir(), 'crewos-mermaid-'));
    const input = path.join(dir, 'diagram.mmd');
    const output = path.join(dir, 'diagram.png');
    try {
      await writeFile(input, renderedCode, { mode: 0o600, signal });
      signal?.throwIfAborted();
      await run(this.executablePath, ['-i', input, '-o', output, '-b', 'white', '-s', '2'], { timeout: 30_000, maxBuffer: 100_000, env: rendererEnvironment(), signal });
      const bytes = await readFile(output, { signal });
      if (bytes.length <= pngSignature.length || bytes.length > 20_000_000 || !bytes.subarray(0, pngSignature.length).equals(pngSignature)) {
        throw new Error('MERMAID_RENDERER_PNG_INVALID');
      }
      return bytes;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
