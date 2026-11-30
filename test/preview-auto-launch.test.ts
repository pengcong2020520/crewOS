import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CrewPack } from '../packages/protocol/src/crew.js';
import { CrewDb, type ProjectRow } from '../apps/server/src/store/db.js';
import { PreviewAutoLauncher } from '../apps/server/src/preview/auto-launch.js';
import type { DockerPreviewManager } from '../apps/server/src/preview/docker-manager.js';
import { PreviewLeaseStore } from '../apps/server/src/preview/lease-store.js';
import { PreviewNoticeRelay } from '../apps/server/src/gateway/preview-notices.js';

const releaseGate = 'gate_release_accept';
const pack = { workflow: { nodes: [
  { id: 'gate_kickoff', type: 'human_gate' },
  { id: releaseGate, type: 'human_gate', releaseEvidence: { sourceNodeId: 'implement_app', sourceArtifacts: ['app_server', 'app_html'],
    auditNodeId: 'independent_audit', auditArtifactId: 'audit_report', documentArtifactId: 'delivery_handbook' } },
] } } as unknown as CrewPack;

async function fixture(chatId = 'chat') {
  const dir = await mkdtemp(path.join(tmpdir(), 'crewos-preview-auto-'));
  const db = new CrewDb(path.join(dir, 'crewos.sqlite'));
  const project = db.createProject({ title: '读书会报名', demand: 'synthetic', chatId, rootId: 'root-message',
    ownerId: 'owner', packId: 'mvp-fullstack-crew', packVersion: '0.2.1', packHash: 'a'.repeat(64),
    entryNodeId: 'clarify_scope', budgetLimitUsd: 2, stepLimitUsd: 0.4 });
  return { dir, db, project };
}

function fakeManager(dir: string, fail?: string) {
  const launches: string[] = [];
  const manager = { repoRoot: dir, async launch(projectId: string) {
    launches.push(projectId);
    if (fail) throw new Error(`${fail}: detail`);
    return {};
  } } as unknown as DockerPreviewManager;
  return { manager, launches };
}

const approve = (db: CrewDb, projectId: string, nodeId = releaseGate, decision = 'approve') =>
  db.emitEvent(projectId, 'gate_decision', { nodeId, decision, actorId: 'owner', answers: {} });
const events = (db: CrewDb, kind: string) => db.raw.prepare('SELECT payload_json FROM project_events WHERE kind=? ORDER BY seq')
  .all(kind).map((row) => JSON.parse((row as { payload_json: string }).payload_json) as Record<string, unknown>);

test('release approval launches one preview after the project is done, also across a restart', async () => {
  const { dir, db, project } = await fixture();
  const { manager, launches } = fakeManager(dir);
  const options = { loadPack: async () => pack };
  try {
    const launcher = new PreviewAutoLauncher(db, manager, options);
    approve(db, project.id);
    assert.deepEqual(await launcher.tick(), []);
    db.setProjectState(project.id, 'done', 'done');
    const [attempt] = await launcher.tick();
    assert.equal(attempt?.ok, true);
    assert.deepEqual(launches, [project.id]);
    assert.deepEqual(await launcher.tick(), []);
    assert.deepEqual(await new PreviewAutoLauncher(db, manager, options).tick(), []);
    assert.deepEqual(launches, [project.id]);
    assert.equal(events(db, 'preview_auto_launch_started').length, 1);
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
});

test('superseded, non-release and stale approvals never launch a preview', async () => {
  const { dir, db, project } = await fixture();
  const { manager, launches } = fakeManager(dir);
  try {
    const launcher = new PreviewAutoLauncher(db, manager, { loadPack: async () => pack });
    approve(db, project.id, 'gate_kickoff');
    approve(db, project.id);
    approve(db, project.id, releaseGate, 'reject');
    db.setProjectState(project.id, 'done', 'done');
    assert.deepEqual(await launcher.tick(), []);
    const later = Date.now() + 31 * 60_000;
    const stale = new PreviewAutoLauncher(db, manager, { loadPack: async () => pack, windowMs: 30 * 60_000, now: () => later });
    approve(db, project.id);
    assert.deepEqual(await stale.tick(), []);
    assert.deepEqual(launches, []);
    assert.equal(events(db, 'preview_auto_launch_started').length, 0);
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a failed automatic launch records its code once and is not retried', async () => {
  const { dir, db, project } = await fixture();
  const { manager, launches } = fakeManager(dir, 'PREVIEW_APPROVED_SOURCE_CHANGED');
  try {
    const launcher = new PreviewAutoLauncher(db, manager, { loadPack: async () => pack });
    approve(db, project.id);
    db.setProjectState(project.id, 'done', 'done');
    const [attempt] = await launcher.tick();
    assert.deepEqual(attempt, { projectId: project.id, approvalSeq: attempt!.approvalSeq, ok: false, code: 'PREVIEW_APPROVED_SOURCE_CHANGED' });
    assert.deepEqual(await launcher.tick(), []);
    assert.deepEqual(launches, [project.id]);
    assert.deepEqual(events(db, 'preview_auto_launch_failed').map((item) => item.code), ['PREVIEW_APPROVED_SOURCE_CHANGED']);
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
});

test('healthy lease is announced once in the project thread and survives a relay restart', async () => {
  const { dir, db, project } = await fixture();
  const sent: Array<{ project: ProjectRow; text: string; key: string }> = [];
  const send = async (target: ProjectRow, text: string, key: string) => { sent.push({ project: target, text, key }); };
  try {
    const relay = new PreviewNoticeRelay(db, new Set(['chat']), send);
    db.setProjectState(project.id, 'done', 'done');
    const store = new PreviewLeaseStore(db);
    const lease = store.healthy(store.begin(project.id, 'b'.repeat(64)).lease_id);
    assert.equal(await relay.tick(), 1);
    assert.equal(sent[0]!.project.id, project.id);
    assert.match(sent[0]!.text, new RegExp(`http://${lease.lease_id}\\.localhost:4871/`));
    assert.match(sent[0]!.text, /仅部署预览服务的主机本机可访问/);
    assert.match(sent[0]!.key, /^preview-notice:\d+$/);
    assert.equal(await relay.tick(), 0);
    assert.equal(await new PreviewNoticeRelay(db, new Set(['chat']), send).tick(), 0);
    assert.equal(sent.length, 1);
    assert.equal(events(db, 'preview_notice_sent').length, 1);
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
});

test('released leases and other chats are not announced; failures are announced and sends retried', async () => {
  const { dir, db, project } = await fixture();
  const sent: string[] = [];
  let failNext = true;
  const send = async (_project: ProjectRow, text: string) => {
    if (failNext) { failNext = false; throw new Error('network'); }
    sent.push(text);
  };
  try {
    db.setProjectState(project.id, 'done', 'done');
    const store = new PreviewLeaseStore(db);
    const released = store.healthy(store.begin(project.id, 'b'.repeat(64)).lease_id);
    store.release(released.lease_id, 'requested');
    assert.equal(await new PreviewNoticeRelay(db, new Set(['other-chat']), async () => { throw new Error('unexpected'); }).tick(), 0);
    const relay = new PreviewNoticeRelay(db, new Set(['chat']), send);
    db.emitEvent(project.id, 'preview_auto_launch_failed', { approvalSeq: 1, code: 'PREVIEW_HEALTH_TIMEOUT' });
    assert.equal(await relay.tick(), 0);
    assert.equal(await relay.tick(), 1);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /终审已通过，但隔离预览未能自动启动（PREVIEW_HEALTH_TIMEOUT）/);
    assert.equal(events(db, 'preview_notice_sent').length, 1);
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
});
