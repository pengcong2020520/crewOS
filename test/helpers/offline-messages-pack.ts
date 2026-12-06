import { cp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';

/** Legacy Messages behavior fixtures; never installed as a production pack. */
export async function markOfflineMessagesPack(packDir: string): Promise<void> {
  const file = path.join(packDir, 'crew.yaml');
  const manifest = YAML.parse(await readFile(file, 'utf8')) as {
    description?: string; roles: Array<{ runtime: string }> };
  for (const role of manifest.roles) role.runtime = 'messages-tool-use';
  manifest.description = `${manifest.description ?? ''} [offline Messages test fixture]`.trim();
  await writeFile(file, YAML.stringify(manifest));
}

export async function copyOfflineMessagesPack(source: string, destination: string): Promise<void> {
  await cp(source, destination, { recursive: true });
  await markOfflineMessagesPack(destination);
}
