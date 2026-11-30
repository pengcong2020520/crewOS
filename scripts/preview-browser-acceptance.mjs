import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CrewDb } from '../dist/apps/server/src/store/db.js';
import { PreviewLeaseStore } from '../dist/apps/server/src/preview/lease-store.js';
import { createPreviewGateway } from '../dist/apps/server/src/preview/gateway.js';
import { startConsoleServer } from '../dist/apps/server/src/web/console-server.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const browserBin = process.env.CREWOS_PREVIEW_BROWSER_BIN ??
  (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    : '/usr/bin/chromium');
const evidenceDir = path.resolve(process.env.CREWOS_PREVIEW_EVIDENCE_DIR ??
  path.join(repoRoot, 'data', 'preview-browser-acceptance'));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const listen = (server, port) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => resolve(server.address().port));
});
const close = (server) => server
  ? new Promise((resolve) => server.close(() => resolve()))
  : Promise.resolve();

async function waitFor(check, label) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await check();
    if (result) return result;
    await delay(100);
  }
  throw new Error(`PREVIEW_BROWSER_TIMEOUT: ${label}`);
}

async function main() {
  const temporary = await mkdtemp(path.join(tmpdir(), 'crewos-preview-browser-'));
  const db = new CrewDb(path.join(temporary, 'state.sqlite'));
  let upstream;
  let gateway;
  let consoleHandle;
  let browser;
  let socket;
  try {
    db.raw.prepare(`INSERT INTO channels(chat_id,name,default_pack_id,created_at)
      VALUES ('synthetic-preview','隔离预览验收','mvp-fullstack-crew','now')`).run();
    const project = db.createProject({
      title: 'W-07 合成预览', demand: 'browser acceptance synthetic',
      chatId: 'synthetic-preview', rootId: 'root', ownerId: 'owner',
      packId: 'mvp-fullstack-crew', packVersion: '0.2.0', packHash: 'a'.repeat(64),
      entryNodeId: 'done', budgetLimitUsd: 2, stepLimitUsd: 0.4,
    });
    db.setProjectState(project.id, 'done', 'done');
    const leases = new PreviewLeaseStore(db);
    const lease = leases.begin(project.id, 'b'.repeat(64));
    leases.healthy(lease.lease_id);

    upstream = createServer((_request, response) => {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': 'must-not-escape=1',
      });
      response.end(`<!doctype html><meta charset="utf-8"><title>隔离预览</title>
        <style>body{font:22px system-ui;background:#dff7e6;color:#123;padding:24px}</style>
        <h1 id="app">预览脚本未运行</h1>
        <script>
          document.querySelector('#app').textContent='隔离预览已运行';
          document.body.dataset.previewJs='yes';
          try {
            window.top.document.body.dataset.escaped='yes';
            document.body.dataset.topRead='allowed';
          } catch { document.body.dataset.topRead='denied'; }
          document.addEventListener('securitypolicyviolation', event => {
            document.body.dataset.blocked=event.blockedURI;
          });
          window.addEventListener('message', event => {
            if (event.data==='crewos-probe') window.parent.postMessage({
              kind:'crewos-probe',
              script:document.body.dataset.previewJs,
              topRead:document.body.dataset.topRead,
              blocked:document.body.dataset.blocked||null,
              origin:location.origin,
            }, 'http://127.0.0.1:4870');
          });
          fetch('https://example.com/').catch(()=>{});
        </script>`);
    });
    const upstreamPort = await listen(upstream, 0);
    gateway = createPreviewGateway(leases, {
      upstreamForLease: () => ({ host: '127.0.0.1', port: upstreamPort }),
    });
    await listen(gateway, 4871);
    consoleHandle = await startConsoleServer({
      db, repoRoot, allowedChatIds: new Set(['synthetic-preview']), port: 4870,
    });

    const profile = path.join(temporary, 'chrome');
    browser = spawn(browserBin, [
      '--headless=new', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--disable-background-networking', '--disable-gpu',
      '--remote-debugging-port=0', `--user-data-dir=${profile}`,
      '--window-size=1280,900', 'about:blank',
    ], { stdio: 'ignore' });
    const debugPort = await waitFor(async () => {
      try { return Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); }
      catch { return undefined; }
    }, 'Chrome debugger');
    const tabs = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
    const page = tabs.find((item) => item.type === 'page');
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
      const result = await send('Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: true,
      });
      assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.text);
      return result.result.value;
    };
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.navigate', { url: 'http://127.0.0.1:4870/' });
    await waitFor(() => evaluate("document.querySelector('.project-card')!==null"), 'project card');
    await evaluate("document.querySelector('.project-card').click()");
    await waitFor(() => evaluate("document.querySelector('#preview iframe')!==null"), 'W-07 iframe');
    await evaluate("document.querySelector('#preview').scrollIntoView({block:'center'})");
    await waitFor(() => evaluate("document.querySelector('#preview iframe')?.contentDocument===null"), 'cross-origin frame');
    await delay(300);
    const parent = await evaluate(`({
      iframe:document.querySelector('#preview iframe')?.src,
      sandbox:document.querySelector('#preview iframe')?.getAttribute('sandbox'),
      crossOrigin:document.querySelector('#preview iframe')?.contentDocument===null,
      escaped:document.body.dataset.escaped||null
    })`);
    await evaluate(`window.__crewosReplies=[];
      window.addEventListener('message', event => window.__crewosReplies.push({
        origin:event.origin, data:event.data
      }));
      document.querySelector('#preview iframe').contentWindow.postMessage(
        'crewos-probe', new URL(document.querySelector('#preview iframe').src).origin)`);
    const reply = await waitFor(() => evaluate(
      "window.__crewosReplies.find(item=>item.data?.kind==='crewos-probe')||null"),
    'preview frame response');
    const previewUrl = `http://${lease.lease_id}.localhost:4871/`;
    assert.equal(parent.iframe, previewUrl);
    assert.equal(parent.sandbox, 'allow-scripts allow-forms allow-same-origin');
    assert.equal(parent.crossOrigin, true);
    assert.equal(parent.escaped, null);
    assert.equal(reply.origin, new URL(previewUrl).origin);
    assert.equal(reply.data.origin, reply.origin);
    assert.equal(reply.data.script, 'yes');
    assert.equal(reply.data.topRead, 'denied');
    assert.equal(reply.data.blocked, 'https://example.com/');
    // SSE refreshes re-render the detail; an unchanged lease must keep the same, unreloaded iframe.
    await evaluate("document.querySelector('#preview iframe').dataset.stableProbe='1'");
    const seqBefore = await evaluate("document.querySelector('#event-seq').textContent");
    db.emitEvent(project.id, 'synthetic_refresh', {});
    await waitFor(async () => (await evaluate("document.querySelector('#event-seq').textContent")) !== seqBefore,
      'SSE refresh');
    await delay(300);
    assert.equal(await evaluate("document.querySelector('#preview iframe')?.dataset.stableProbe ?? null"), '1');
    const previewResponse = await fetch(previewUrl);
    assert.equal(previewResponse.headers.get('set-cookie'), null);
    assert.match(previewResponse.headers.get('content-security-policy') ?? '',
      /sandbox allow-scripts allow-forms allow-same-origin/);
    const screenshot = await send('Page.captureScreenshot', {
      format: 'png', captureBeyondViewport: false,
    });
    await mkdir(evidenceDir, { recursive: true });
    const screenshotPath = path.join(evidenceDir, `w07-${randomUUID()}.png`);
    await writeFile(screenshotPath, Buffer.from(screenshot.data, 'base64'));
    const otherProject = db.createProject({
      title: 'W-07 第二租约', demand: 'browser origin isolation synthetic',
      chatId: 'synthetic-preview', rootId: 'other-root', ownerId: 'owner',
      packId: 'mvp-fullstack-crew', packVersion: '0.2.0', packHash: 'a'.repeat(64),
      entryNodeId: 'done', budgetLimitUsd: 2, stepLimitUsd: 0.4,
    });
    db.setProjectState(otherProject.id, 'done', 'done');
    const otherLease = leases.begin(otherProject.id, 'c'.repeat(64));
    leases.healthy(otherLease.lease_id);
    const otherOrigin = `http://${otherLease.lease_id}.localhost:4871`;
    await send('Page.navigate', { url: previewUrl });
    await waitFor(async () => {
      try { return await evaluate(`location.origin===${JSON.stringify(new URL(previewUrl).origin)}`); }
      catch { return false; }
    }, 'first lease origin');
    await evaluate("localStorage.setItem('crewos-preview-origin-probe','first-lease')");
    await send('Page.navigate', { url: `${otherOrigin}/` });
    await waitFor(async () => {
      try { return await evaluate(`location.origin===${JSON.stringify(otherOrigin)}`); }
      catch { return false; }
    }, 'second lease origin');
    assert.equal(await evaluate("localStorage.getItem('crewos-preview-origin-probe')"), null);
    console.log(JSON.stringify({
      status: 'passed', scope: 'synthetic-browser-fixture',
      previewOrigin: reply.origin, parentCrossOrigin: parent.crossOrigin,
      childCannotReadParent: reply.data.topRead === 'denied',
      externalConnectBlocked: reply.data.blocked,
      upstreamCookieStripped: true, iframeStableAcrossSse: true, distinctLeaseStorage: true, screenshotPath,
    }));
  } finally {
    socket?.close();
    browser?.kill('SIGTERM');
    await delay(250);
    await consoleHandle?.close();
    await close(gateway);
    await close(upstream);
    db.close();
    await rm(temporary, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'PREVIEW_BROWSER_ACCEPTANCE_FAILED');
  process.exitCode = 1;
});
