#!/usr/bin/env node
// Creates only synthetic, approved projects for an isolated preview VM.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CrewDb } from '../dist/apps/server/src/store/db.js';
import { loadCrewPack } from '../dist/packages/protocol/src/crew.js';
import { hashPack } from '../dist/packages/protocol/src/hash.js';
import { hashSourceArtifacts } from '../dist/packages/protocol/src/source-hash.js';

const root = process.cwd();
const runtime = path.resolve(process.argv[2] ?? '');
if (path.dirname(runtime) !== '/tmp' || !path.basename(runtime).startsWith('crewos-preview-live-') ||
  runtime === root || (existsSync(runtime) &&
    (!lstatSync(runtime).isDirectory() || lstatSync(runtime).isSymbolicLink() ||
      realpathSync(runtime) !== runtime || readdirSync(runtime).length !== 0))) {
  throw new Error('PREVIEW_FIXTURE_ISOLATION_REQUIRED');
}
const pack = await loadCrewPack(path.join(root, 'crews', 'mvp-fullstack-crew'));
const packHash = await hashPack(pack.dir);
const db = new CrewDb(path.join(runtime, 'data', 'crewos.sqlite'));
try {
  const chatId = 'synthetic-preview-vm';
  db.raw.prepare(`INSERT INTO channels(chat_id,name,default_pack_id,created_at)
    VALUES (?,?,?,?)`).run(chatId, '隔离预览虚构群', pack.manifest.id, new Date().toISOString());
  const projects = [];
  for (const label of ['alpha', 'beta']) {
    const project = db.createProject({ title: `预览 ${label}`, demand: `Synthetic ${label} only`,
      chatId, rootId: `root-${label}`, ownerId: 'synthetic-owner', packId: pack.manifest.id,
      packVersion: pack.manifest.version, packHash, entryNodeId: 'done',
      budgetLimitUsd: 2, stepLimitUsd: 0.4 });
    const artifacts = new Map();
    const html = `<!doctype html><meta charset="utf-8"><title>CrewOS ${label}</title>
      <h1 id="preview-identity">CrewOS preview ${label}</h1>
      <script>fetch('/probe').then(r=>r.json()).then(v=>{
        document.body.dataset.probe=v.project;
        localStorage.setItem('crewos-preview-${label}',v.project);
      });</script>`;
    const server = `import http from 'node:http';
import {readFileSync} from 'node:fs';
const html=readFileSync('/work/app/public/index.html');
http.createServer((req,res)=>{
  if(req.url==='/probe'){
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({project:${JSON.stringify(label)}}));return;
  }
  if(req.url==='/cookie'){
    res.writeHead(200,{'Content-Type':'text/plain','Set-Cookie':'synthetic=1'});
    res.end('cookie');return;
  }
  if(req.url==='/redirect'){
    res.writeHead(302,{'Location':'https://example.com/'});res.end();return;
  }
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
  res.end(html);
}).listen(8080,'0.0.0.0');\n`;
    const test = `import {test} from 'node:test';test('synthetic ${label}',()=>{});\n`;
    for (const [id, body] of [['app_server', server], ['app_html', html], ['app_tests', test]]) {
      const relative = pack.manifest.artifacts.find((item) => item.id === id)?.path;
      if (!relative) throw new Error(`PREVIEW_FIXTURE_ARTIFACT_MISSING: ${id}`);
      const file = path.join(runtime, 'workspace', project.id, 'artifacts', relative);
      await mkdir(path.dirname(file), { recursive: true });
      const bytes = Buffer.from(body, 'utf8');
      await writeFile(file, bytes);
      artifacts.set(id, bytes);
    }
    const sourceHash = hashSourceArtifacts(['app_server', 'app_html', 'app_tests']
      .map((id) => ({ id, bytes: artifacts.get(id) })));
    db.emitEvent(project.id, 'audit_sandbox_test', {
      nodeId: 'independent_audit', sourceHash, exitCode: 0,
      synthetic: true, evidenceSha256: createHash('sha256').update(sourceHash).digest('hex'),
    });
    db.emitEvent(project.id, 'gate_decision', {
      nodeId: 'gate_release_accept', decision: 'approve', actorId: 'synthetic-owner', answers: {}, synthetic: true,
    });
    db.setProjectState(project.id, 'done', 'done');
    projects.push({ label, projectId: project.id, sourceHash });
  }
  console.log(JSON.stringify({ runtime, packHash, projects }));
} finally { db.close(); }
