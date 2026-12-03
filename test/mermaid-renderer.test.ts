import assert from 'node:assert/strict';
import { test } from 'node:test';
import { access, chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MmdcRenderer } from '../apps/server/src/gateway/mermaid-renderer.js';

test('Mermaid CLI adapter requires an absolute executable and exact pinned version', async () => {
  assert.throws(() => new MmdcRenderer('mmdc'), /MERMAID_RENDERER_PATH_NOT_ABSOLUTE/);
  const renderer = new MmdcRenderer(process.execPath);
  await assert.rejects(renderer.render('graph TD\nA-->B'), /MERMAID_RENDERER_VERSION_MISMATCH/);
});

test('Mermaid CLI adapter rejects remote URLs, directives, links and excessive input before launching a browser', async () => {
  const renderer = new MmdcRenderer(process.execPath);
  for (const code of ['graph TD\nA-->https://example.com', '%%{init: {securityLevel: "loose"}}%%\ngraph TD',
    'graph TD\nclick A "https://example.com"', 'graph TD\nA[<img src=x>]', 'x'.repeat(30_001)]) {
    await assert.rejects(renderer.render(code), /MERMAID_RENDERER_INPUT_REJECTED/);
  }
});

test('Mermaid CLI adapter finds the service Node even with a minimal LaunchAgent PATH', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'crewos-renderer-path-'));
  const executable = path.join(dir, 'mmdc');
  const priorPath = process.env.PATH;
  try {
    await writeFile(executable, `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) console.log('12.2.0');
else {
  const output = process.argv[process.argv.indexOf('-o') + 1];
  fs.writeFileSync(output, Buffer.from([137,80,78,71,13,10,26,10,1]));
}
`);
    await chmod(executable, 0o755);
    process.env.PATH = '/usr/bin:/bin';
    const image = await new MmdcRenderer(executable).render('graph TD\nA-->B');
    assert.equal(image.length, 9);
    assert.equal(image.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  } finally {
    if (priorPath === undefined) delete process.env.PATH;
    else process.env.PATH = priorPath;
    await rm(dir, { recursive: true, force: true });
  }
});

test('Mermaid CLI receives plain whitespace for bare label breaks while the original source stays unchanged', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'crewos-renderer-breaks-'));
  const executable = path.join(dir, 'mmdc'), captured = path.join(dir, 'captured.mmd');
  const source = 'flowchart TD\nDisk[(服务端磁盘<br/>records.json)]\nUI[巡检<br>记录] --> Disk\nAudit[审计<BR />完成]';
  try {
    await writeFile(executable, `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) console.log('12.2.0');
else {
  fs.copyFileSync(process.argv[process.argv.indexOf('-i') + 1], ${JSON.stringify(captured)});
  fs.writeFileSync(process.argv[process.argv.indexOf('-o') + 1], Buffer.from([137,80,78,71,13,10,26,10,1]));
}
`);
    await chmod(executable, 0o755);
    const image = await new MmdcRenderer(executable).render(source);
    assert.equal(image.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(await readFile(captured, 'utf8'),
      'flowchart TD\nDisk[(服务端磁盘 records.json)]\nUI[巡检 记录] --> Disk\nAudit[审计 完成]');
    assert.match(source, /磁盘<br\/>records/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('bare-break normalization never permits HTML attributes, other tags, URLs, directives or oversized originals', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'crewos-renderer-break-fence-'));
  const executable = path.join(dir, 'mmdc'), launched = path.join(dir, 'launched');
  try {
    await writeFile(executable, `#!/usr/bin/env node
require('node:fs').writeFileSync(${JSON.stringify(launched)}, 'CLI started');
console.log('12.2.0');
`);
    await chmod(executable, 0o755);
    const renderer = new MmdcRenderer(executable);
    for (const code of [
      'graph TD\nA[hello<br onclick="alert(1)">world]',
      'graph TD\nA[hello<BR class="x"/>world]',
      'graph TD\nA[hello<br/><script>alert(1)</script>]',
      'graph TD\nA[hello<br><img src=x>]',
      'graph TD\nA[<br />https://example.com]',
      '%%{init: {securityLevel: "loose"}}%%\ngraph TD\nA[hello<br>world]',
      'graph TD\nA[hello<br>world]\nclick A callback',
      '<br>',
      'graph TD\nA[' + '<br>'.repeat(7500) + ']',
    ]) await assert.rejects(renderer.render(code), /MERMAID_RENDERER_INPUT_REJECTED/);
    await assert.rejects(access(launched), 'Rejected content must not even launch the CLI version probe');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
