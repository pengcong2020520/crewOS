import assert from 'node:assert/strict';
import { test } from 'node:test';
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
