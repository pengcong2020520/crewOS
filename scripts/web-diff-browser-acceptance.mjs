import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CrewDb } from '../dist/apps/server/src/store/db.js';
import { ConsoleSessions } from '../dist/apps/server/src/web/console-sessions.js';
import { startConsoleServer } from '../dist/apps/server/src/web/console-server.js';
import { loadCrewPack } from '../dist/packages/protocol/src/crew.js';
import { hashPack } from '../dist/packages/protocol/src/hash.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const browserBin = process.env.CREWOS_DIFF_BROWSER_BIN ??
  (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    : '/usr/bin/chromium');
const evidenceDir = path.resolve(process.env.CREWOS_DIFF_EVIDENCE_DIR ??
  path.join(repoRoot, 'data', 'web-diff-browser-acceptance'));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

async function waitFor(check, label) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const result = await check();
      if (result) return result;
    } catch { /* Chrome may be navigating or the UI may still be loading. */ }
    await delay(100);
  }
  throw new Error(`WEB_DIFF_BROWSER_TIMEOUT: ${label}`);
}

async function seedRevision(db, root, projectId, version, content) {
  const digest = sha256(content);
  const relative = `.revisions/scope_brief/${digest}.txt`;
  const absolute = path.join(root, 'workspace', projectId, relative);
  await mkdir(path.dirname(absolute), { recursive: true, mode: 0o700 });
  await writeFile(absolute, content, { mode: 0o600 });
  db.raw.prepare(`INSERT INTO artifact_revisions
    (project_id,artifact_id,version,rel_path,content_sha256,snapshot_path,upstream_hashes,created_by_agent,trigger_reason,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(projectId, 'scope_brief', version,
      'brief/scope-brief.md', digest, relative, '{}', 'coordinator', 'synthetic-browser-acceptance',
      new Date().toISOString());
  return absolute;
}

async function main() {
  const temporary = await mkdtemp(path.join(tmpdir(), 'crewos-web-diff-browser-'));
  const db = new CrewDb(path.join(temporary, 'state.sqlite'));
  let consoleHandle;
  let browser;
  let socket;
  try {
    const packDir = path.join(temporary, 'crews', 'mvp-brief-spec-crew');
    await cp(path.join(repoRoot, 'crews', 'mvp-brief-spec-crew'), packDir, { recursive: true });
    const { manifest, workflow } = await loadCrewPack(packDir);
    const packHash = await hashPack(packDir);
    db.raw.prepare(`INSERT INTO channels(chat_id,name,default_pack_id,created_at)
      VALUES ('synthetic-diff','合成版本验收',?,'now')`).run(manifest.id);
    const createProject = (title, rootId) => db.createProject({
      title, demand: 'synthetic browser acceptance', chatId: 'synthetic-diff', rootId,
      ownerId: 'synthetic-owner', packId: manifest.id, packVersion: manifest.version,
      packHash, entryNodeId: workflow.entry,
      budgetLimitUsd: manifest.budget.defaultProjectLimitUsd, stepLimitUsd: manifest.budget.defaultStepLimitUsd,
    });
    const comparison = createProject('版本对照项目', 'diff-root');
    const empty = createProject('空白项目', 'empty-root');
    db.setProjectState(comparison.id, 'done', 'done');
    db.setProjectState(empty.id, 'done', 'done');
    const first = '# 社区志愿活动\n报名上限：20 人\n仅用于合成测试';
    const second = '# 社区志愿活动\n报名上限：19 人\n仅用于合成测试';
    const third = '# 社区志愿活动\n报名上限：18 人\n仅用于合成测试\n范围已收窄';
    const snapshots = [
      await seedRevision(db, temporary, comparison.id, 1, first),
      await seedRevision(db, temporary, comparison.id, 2, second),
      await seedRevision(db, temporary, comparison.id, 3, third),
    ];
    const sessions = new ConsoleSessions(new Set(['synthetic-diff']));
    consoleHandle = await startConsoleServer({ sessions,
      db, repoRoot: temporary, allowedChatIds: new Set(['synthetic-diff']), port: 0,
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
    const pages = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
    const page = pages.find((item) => item.type === 'page');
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
    const click = async (expression) => {
      const point = await evaluate(`(() => {
        const item = ${expression};
        if (!item) return null;
        item.scrollIntoView({block:'center',inline:'center'});
        const rect = item.getBoundingClientRect();
        return { x:rect.left+rect.width/2, y:rect.top+rect.height/2 };
      })()`);
      assert.ok(point, `click target missing: ${expression}`);
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y,
        button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y,
        button: 'left', clickCount: 1 });
    };
    const projectCard = (title) =>
      `Array.from(document.querySelectorAll('.project-card')).find(item=>item.textContent.includes(${JSON.stringify(title)}))`;
    const select = async (label, version) => {
      assert.equal(await evaluate(`(() => {
        const input = document.querySelector(${JSON.stringify(`select[aria-label="scope_brief ${label}"]`)});
        if (!input) return false;
        input.value = ${JSON.stringify(String(version))};
        input.dispatchEvent(new Event('change', {bubbles:true}));
        return input.value === ${JSON.stringify(String(version))};
      })()`), true);
    };
    const capture = async (name) => {
      const screenshot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      await mkdir(evidenceDir, { recursive: true });
      const file = path.join(evidenceDir, name);
      await writeFile(file, Buffer.from(screenshot.data, 'base64'));
      return file;
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.navigate', { url: consoleHandle.address });
    await waitFor(() => evaluate("document.getElementById('access-status')?.textContent.includes('连接飞书后')"), 'pairing prompt');
    assert.equal(await evaluate("document.querySelectorAll('.project-card').length"), 0);
    assert.equal(await evaluate("fetch('/api/snapshot').then(r => r.status)"), 401);
    await click("document.getElementById('pair-button')");
    const code = await waitFor(() => evaluate("document.getElementById('pairing-code').textContent.split(' ')[1]"), 'pairing code');
    assert.ok(sessions.authorize(code, { actorUnionId: 'synthetic-owner', chatId: 'synthetic-diff' }));
    await waitFor(() => evaluate("document.querySelectorAll('.project-card').length===2"), 'project board');
    await click(projectCard('版本对照项目'));
    await waitFor(() => evaluate("document.querySelectorAll('#artifacts .revision-select').length===2"), 'revision selectors');
    await select('基线版本', 1);
    await select('对照版本', 3);
    await click("document.querySelector('#artifacts .revision-compare')");
    await waitFor(() => evaluate("document.querySelector('#artifact-diff')?.textContent.includes('v1 → v3')"),
      'nonadjacent comparison');
    const wide = await evaluate(`({
      title:document.querySelector('#project-title').textContent,
      heading:document.querySelector('#artifact-diff strong')?.textContent,
      removed:Array.from(document.querySelectorAll('#artifact-diff .removed')).map(item=>item.textContent.trim()),
      added:Array.from(document.querySelectorAll('#artifact-diff .added')).map(item=>item.textContent.trim()),
      bodyOverflow:document.documentElement.scrollWidth>innerWidth,
      controls:Array.from(document.querySelectorAll('#artifacts select')).map(item=>item.value),
    })`);
    assert.match(wide.title, /版本对照项目/);
    assert.equal(wide.heading, 'scope_brief · v1 → v3');
    assert.ok(wide.removed.some((line) => line.includes('报名上限：20 人')));
    assert.ok(wide.added.some((line) => line.includes('报名上限：18 人')));
    assert.deepEqual(wide.controls, ['1', '3']);
    assert.equal(wide.bodyOverflow, false);
    await evaluate("document.querySelector('#artifact-diff').scrollIntoView({block:'center'})");
    const wideScreenshot = await capture('w06-wide.png');

    await select('基线版本', 2);
    await select('对照版本', 2);
    await click("document.querySelector('#artifacts .revision-compare')");
    await waitFor(() => evaluate("document.querySelector('#artifact-diff strong')?.textContent.includes('v2 内容')"),
      'same-version view');
    assert.equal(await evaluate("document.querySelectorAll('#artifact-diff .removed').length"), 0);
    await click(projectCard('空白项目'));
    await waitFor(() => evaluate("document.querySelector('#project-title')?.textContent.includes('空白项目')"),
      'project switch');
    assert.equal(await evaluate("document.querySelector('#artifact-diff')?.textContent"), '');
    await click(projectCard('版本对照项目'));
    await waitFor(() => evaluate("document.querySelectorAll('#artifacts .revision-select').length===2"),
      'return to revisions');

    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await select('基线版本', 1);
    await select('对照版本', 3);
    await click("document.querySelector('#artifacts .revision-compare')");
    await waitFor(() => evaluate("document.querySelector('#artifact-diff strong')?.textContent.includes('v1 → v3')"),
      'mobile comparison');
    const narrow = await evaluate(`({
      width:innerWidth, bodyWidth:document.documentElement.scrollWidth,
      diffWidth:document.querySelector('#artifact-diff').getBoundingClientRect().width,
      text:document.querySelector('#artifact-diff').textContent,
    })`);
    assert.equal(narrow.width, 390);
    assert.ok(narrow.bodyWidth <= narrow.width, 'narrow page must not overflow horizontally');
    assert.match(narrow.text, /报名上限：20 人/);
    assert.match(narrow.text, /报名上限：18 人/);
    await evaluate("document.querySelector('#artifact-diff').scrollIntoView({block:'center'})");
    const narrowScreenshot = await capture('w06-narrow.png');

    await writeFile(snapshots[2], '# tampered snapshot');
    await click("document.querySelector('#artifacts .revision-compare')");
    await waitFor(() => evaluate("document.querySelector('#artifact-diff')?.textContent.includes('版本快照不可读取或校验未通过')"),
      'tampered snapshot rejection');
    assert.equal(await evaluate("document.querySelectorAll('#artifact-diff .diff-line').length"), 0);

    await evaluate("document.getElementById('logout-button').click()");
    await waitFor(() => evaluate("document.querySelectorAll('.project-card').length===0 && document.getElementById('artifacts').textContent===''"), 'logout clears project');
    await waitFor(() => evaluate("fetch('/api/snapshot').then(r => r.status===401)"), 'revocation');
    console.log(JSON.stringify({ status: 'passed', scope: 'synthetic-browser-fixture',
      browser: browserBin, projectId: comparison.id, packHash, wide, narrow: {
        width: narrow.width, bodyWidth: narrow.bodyWidth, diffWidth: narrow.diffWidth,
      }, sameVersion: true, projectSwitchClearsDiff: true, tamperedSnapshotRejected: true,
      screenshots: [wideScreenshot, narrowScreenshot] }));
  } finally {
    socket?.close();
    browser?.kill('SIGTERM');
    await delay(250);
    await consoleHandle?.close();
    db.close();
    await rm(temporary, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'WEB_DIFF_BROWSER_ACCEPTANCE_FAILED');
  process.exitCode = 1;
});
