import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';

async function regular(root: string, name: string) {
  const source = await assertSafePath(root, name).catch(() => { throw new Error('MEDIA_RENDER_PATH_ESCAPE'); });
  const stat = await lstat(source).catch(() => { throw new Error('MEDIA_RENDER_INPUT_MISSING'); });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('MEDIA_RENDER_NOT_REGULAR');
  return { source, stat };
}

async function copyRegular(root: string, name: string, dest: string, mode: number) {
  const before = await regular(root, name);
  await copyFile(before.source, dest, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  const after = await regular(root, name);
  if (after.stat.dev !== before.stat.dev || after.stat.ino !== before.stat.ino ||
      after.stat.size !== before.stat.size || after.stat.ctimeMs !== before.stat.ctimeMs) {
    throw new Error('MEDIA_RENDER_INPUT_CHANGED');
  }
  if (process.platform !== 'win32') await chmod(dest, mode);
}

/** Only child bind mounts grant access to mapped UID 65534. The parent stays owner-only. */
export async function privateRenderStage(input: string, output: string, sources: readonly string[]) {
  const root = await mkdtemp(path.join(await realpath(output), '.render-'));
  const inputs = path.join(root, 'inputs');
  const outputs = path.join(root, 'outputs');
  const close = () => rm(root, { recursive: true, force: true });
  try {
    if (process.platform !== 'win32') await chmod(root, 0o700);
    await mkdir(inputs);
    await mkdir(outputs);
    if (process.platform !== 'win32') {
      await chmod(inputs, 0o755);
      await chmod(outputs, 0o707);
    }
    for (const name of new Set(sources)) {
      const target = await assertSafePath(inputs, name);
      const dirs = path.relative(inputs, path.dirname(target)).split(path.sep).filter(Boolean);
      let dir = inputs;
      for (const part of dirs) {
        dir = path.join(dir, part);
        await mkdir(dir, { recursive: true });
        if (process.platform !== 'win32') await chmod(dir, 0o755);
      }
      await copyRegular(input, name, target, 0o644);
    }
    return { inputs, outputs, close, async publish(names: string[]) {
      const files = [];
      for (const name of names) {
        if (path.basename(name) !== name || !name || name === '.' || name === '..') throw new Error('MEDIA_RENDER_PATH_ESCAPE');
        const dest = path.join(output, name);
        const existing = await lstat(dest).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (existing?.isSymbolicLink()) throw new Error('MEDIA_RENDER_SYMLINK');
        if (existing && !existing.isFile()) throw new Error('MEDIA_RENDER_OUTPUT_DIR');
        const temp = path.join(root, 'result-' + name);
        await copyRegular(outputs, name, temp, 0o600);
        files.push({ temp, dest });
      }
      for (const { temp, dest } of files) await rename(temp, dest);
    } };
  } catch (error) {
    await close();
    throw error;
  }
}
