#!/usr/bin/env node
// Opens W-07 against a console and gateway that serve real preview containers (see preview-live-acceptance.mjs).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const consoleUrl = process.argv[2] ?? 'http://127.0.0.1:4870/';
const browserBin = process.env.CREWOS_PREVIEW_BROWSER_BIN ??
  (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/chromium');
const evidenceDir = path.resolve(process.env.CREWOS_PREVIEW_EVIDENCE_DIR ?? path.join(repoRoot, 'data', 'preview-live-browser'));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, label) {
  for (let attempt = 0; attempt < 150; attempt++) {
    try {
      const result = await check();
      if (result) return result;
    } catch { /* Chrome may be navigating. */ }
    await delay(100);
  }
  throw new Error(`PREVIEW_LIVE_BROWSER_TIMEOUT: ${label}`);
}

async function main() {
  const profile = await mkdtemp(path.join(tmpdir(), 'crewos-preview-live-chrome-'));
  let browser;
  let socket;
  try {
    browser = spawn(browserBin, ['--headless=new', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--disable-background-networking', '--disable-gpu',
      '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--window-size=1280,900', 'about:blank'],
    { stdio: 'ignore' });
    const debugPort = await waitFor(async () =>
      Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]), 'Chrome debugger');
    const page = (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).find((item) => item.type === 'page');
    assert.ok(page, 'Chrome page target');
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    let nextId = 0;
    const pending = new Map();
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async (expression) => {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.text);
      return result.result.value;
    };
    const visit = async (url) => {
      await send('Page.navigate', { url });
      const origin = new URL(url).origin;
      await waitFor(() => evaluate(`location.origin===${JSON.stringify(origin)}&&document.readyState==='complete'`), url);
    };
    await send('Page.enable');
    await send('Runtime.enable');
    await visit(consoleUrl);
    await waitFor(() => evaluate("[...document.querySelectorAll('.project-card')].some(c=>c.textContent.includes('预览 alpha'))"), 'alpha card');
    await evaluate("[...document.querySelectorAll('.project-card')].find(c=>c.textContent.includes('预览 alpha')).click()");
    await waitFor(() => evaluate("document.querySelector('#preview iframe')!==null"), 'W-07 iframe');
    await evaluate("document.querySelector('#preview').scrollIntoView({block:'center'})");
    await delay(1500);
    const frame = await evaluate(`({
      src:document.querySelector('#preview iframe').src,
      sandbox:document.querySelector('#preview iframe').getAttribute('sandbox'),
      crossOrigin:document.querySelector('#preview iframe').contentDocument===null
    })`);
    const alphaUrl = frame.src;
    assert.match(alphaUrl, /^http:\/\/[0-9a-f-]{36}\.localhost:4871\/$/);
    assert.equal(frame.sandbox, 'allow-scripts allow-forms allow-same-origin');
    assert.equal(frame.crossOrigin, true);
    // A cross-site iframe runs out of process, so it is listed as its own target rather than in the frame tree.
    const child = await waitFor(async () => (await send('Target.getTargets')).targetInfos
      .find((item) => item.type === 'iframe' && item.url === alphaUrl), 'alpha iframe target');
    assert.ok(child, 'iframe navigated to the alpha lease origin');
    const screenshot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    await mkdir(evidenceDir, { recursive: true });
    const screenshotPath = path.join(evidenceDir, 'w07-live-alpha.png');
    await writeFile(screenshotPath, Buffer.from(screenshot.data, 'base64'));

    const betaUrl = await (async () => {
      await visit(consoleUrl);
      await waitFor(() => evaluate("[...document.querySelectorAll('.project-card')].some(c=>c.textContent.includes('预览 beta'))"), 'beta card');
      await evaluate("[...document.querySelectorAll('.project-card')].find(c=>c.textContent.includes('预览 beta')).click()");
      return waitFor(() => evaluate("document.querySelector('#preview iframe')?.src||null"), 'beta iframe');
    })();
    assert.notEqual(new URL(betaUrl).origin, new URL(alphaUrl).origin);

    // Each lease is its own origin: the real containers' pages run and keep separate storage.
    await visit(alphaUrl);
    await waitFor(() => evaluate("document.body.dataset.probe==='alpha'"), 'alpha probe');
    const alpha = await evaluate(`({ heading:document.querySelector('#preview-identity').textContent,
      probe:document.body.dataset.probe, mine:localStorage.getItem('crewos-preview-alpha') })`);
    await visit(betaUrl);
    await waitFor(() => evaluate("document.body.dataset.probe==='beta'"), 'beta probe');
    const beta = await evaluate(`({ heading:document.querySelector('#preview-identity').textContent,
      probe:document.body.dataset.probe, mine:localStorage.getItem('crewos-preview-beta'),
      other:localStorage.getItem('crewos-preview-alpha') })`);
    assert.deepEqual(alpha, { heading: 'CrewOS preview alpha', probe: 'alpha', mine: 'alpha' });
    assert.deepEqual(beta, { heading: 'CrewOS preview beta', probe: 'beta', mine: 'beta', other: null });
    console.log(JSON.stringify({ status: 'passed', scope: 'real-rootless-preview-containers', consoleUrl,
      alphaOrigin: new URL(alphaUrl).origin, betaOrigin: new URL(betaUrl).origin, iframeCrossOrigin: true,
      alpha, beta, distinctLeaseStorage: true, screenshotPath }));
  } finally {
    socket?.close();
    browser?.kill('SIGTERM');
    await delay(250);
    await rm(profile, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'PREVIEW_LIVE_BROWSER_FAILED');
  process.exitCode = 1;
});
