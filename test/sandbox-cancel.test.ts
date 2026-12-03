import assert from 'node:assert/strict';
import { test } from 'node:test';
import { access, chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DockerNodeSandbox } from '../apps/server/src/sandbox/docker-node.js';

test('aborting Docker test kills the CLI and force-removes its named container', { timeout: 15_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-docker-stop-'));
  const ready = path.join(root, 'ready');
  const removed = path.join(root, 'removed');
  const docker = path.join(root, 'docker.cjs');
  await writeFile(docker, `#!/usr/bin/env node
const { writeFileSync, readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const path = require('node:path');
if (process.argv[2] === 'run') {
  if (process.argv.includes('--eval')) {
    const mount = process.argv[process.argv.indexOf('--mount') + 1];
    const source = mount.slice('type=bind,source='.length, -',target=/work,readonly'.length);
    process.stdout.write(createHash('sha256').update(readFileSync(path.join(source, process.argv.at(-1)))).digest('hex'));
    return;
  }
  writeFileSync(${JSON.stringify(ready)}, 'ready');
  setInterval(() => {}, 1000);
} else if (process.argv[2] === 'rm') {
  writeFileSync(${JSON.stringify(removed)}, process.argv.slice(2).join(' '));
}
`);
  await chmod(docker, 0o755);
  const controller = new AbortController();
  const running = new DockerNodeSandbox(undefined, docker).runTests(root, ['node', '--test', 'tests/server.test.mjs'], controller.signal);
  try {
    let started = false;
    for (let i = 0; i < 250; i++) {
      started = await access(ready).then(() => true, () => false);
      if (started) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(started, true, 'fake Docker run should start before the stop');
    controller.abort(new Error('PROJECT_STOPPED'));
    await assert.rejects(running, /PROJECT_STOPPED/);
    assert.match(await readFile(removed, 'utf8'), /^rm -f crewos-test-/);
  } finally {
    controller.abort(new Error('PROJECT_STOPPED'));
    await running.catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});
