import assert from 'node:assert/strict';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { CrewDb } from '../apps/server/src/store/db.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';
import { PackRuntimeRegistry } from '../apps/server/src/engine/pack-runtime-registry.js';
import { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { ChannelConfiguration } from '../apps/server/src/gateway/channel-configuration.js';
import { BusinessActions } from '../apps/server/src/gateway/business-actions.js';
import { BusinessExperience } from '../apps/server/src/gateway/business-experience.js';
import { PreviewNoticeRelay } from '../apps/server/src/gateway/preview-notices.js';
import { PreviewLeaseStore, type PreviewLease } from '../apps/server/src/preview/lease-store.js';
import { DockerPreviewManager, type PreviewDockerCommand } from '../apps/server/src/preview/docker-manager.js';
import { PreviewStopWorker } from '../apps/server/src/preview/stop-requests.js';

/** Exercise the real release manager's label checks and commands without a Docker daemon. */
class ReleaseDocker implements PreviewDockerCommand {
  container = true; loader = true; volume = true; network = true; attached = true;
  failNetworkOnce = false;
  readonly removed: string[] = [];
  constructor(private readonly lease: PreviewLease) {}
  async run(args: string[]): Promise<string> {
    const target = args.at(-1)!;
    const labels = (kind: string) => ({ 'crewos.managed': 'true', 'crewos.kind': kind,
      'crewos.project_id': this.lease.project_id, 'crewos.lease_id': this.lease.lease_id });
    if (args[0] === 'info') return JSON.stringify(args.includes('{{json .SecurityOptions}}') ? ['name=rootless'] : ['crewos.preview.dedicated=true']);
    if (args[0] === 'container' && args[1] === 'inspect') {
      if (target === 'crewos-preview-gateway') return JSON.stringify({ 'crewos.kind': 'preview_gateway' });
      if (target === this.lease.container_name) {
        if (!this.container) throw new Error('No such container');
        return JSON.stringify(labels('preview'));
      }
      assert.equal(target, `crewos-preview-loader-${this.lease.lease_id}`);
      if (!this.loader) throw new Error('No such container');
      return JSON.stringify(labels('preview_loader'));
    }
    if (args[0] === 'rm') {
      if (target === this.lease.container_name) this.container = false;
      else { assert.equal(target, `crewos-preview-loader-${this.lease.lease_id}`); this.loader = false; }
      this.removed.push(target); return '';
    }
    if (args[0] === 'volume') {
      assert.equal(target, `crewos-preview-data-${this.lease.lease_id}`);
      if (args[1] === 'inspect') { if (!this.volume) throw new Error('No such volume'); return JSON.stringify(labels('preview_source')); }
      assert.equal(args[1], 'rm'); this.volume = false; this.removed.push(target); return '';
    }
    if (args[0] === 'network') {
      const name = `crewos-preview-net-${this.lease.lease_id}`;
      if (args[1] === 'disconnect') { assert.ok(args.includes(name)); this.attached = false; return ''; }
      assert.equal(target, name);
      if (args[1] === 'inspect') {
        if (!this.network) throw new Error('No such network');
        return JSON.stringify({ Internal: true, Labels: labels('preview_network'),
          Containers: this.attached ? { gateway: { Name: 'crewos-preview-gateway' } } : {} });
      }
      assert.equal(args[1], 'rm');
      if (this.failNetworkOnce) { this.failNetworkOnce = false; throw new Error('NETWORK_RELEASE_BUSY'); }
      this.network = false; this.removed.push(target); return '';
    }
    throw new Error('UNEXPECTED_RELEASE_COMMAND');
  }
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-preview-stop-'));
  await cp(path.resolve('crews/mvp-brief-spec-crew'), path.join(root, 'crews/mvp-brief-spec-crew'), { recursive: true });
  const db = new CrewDb(path.join(root, 'data/state.sqlite'));
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const runtimes = new PackRuntimeRegistry(db, root, pack => new WorkflowRunner(db, root, pack, { execute: async () => { throw new Error('MODEL_FORBIDDEN'); } }), undefined, new Set(['pi']));
  runtimes.seedChannel('chat-a', 'feishu', '合成群', 'mvp-brief-spec-crew', 2, .4);
  runtimes.seedChannel('chat-b', 'feishu', '另一合成群', 'mvp-brief-spec-crew', 2, .4);
  const runtime = await runtimes.forChat('chat-a');
  const makeProject = (chatId = 'chat-a', ownerId = 'owner', rootId = 'root') => {
    const project = db.createProject({ title: '合成预览', demand: '只测停止预览，不执行模型。', chatId, rootId, ownerId,
      packId: runtime.pack.manifest.id, packVersion: runtime.pack.manifest.version, packHash: runtime.packHash,
      entryNodeId: runtime.pack.workflow.entry, budgetLimitUsd: 2, stepLimitUsd: .4 });
    db.addCost(project.id, .12345); db.setProjectState(project.id, 'done', 'done'); return db.getProject(project.id)!;
  };
  const project = makeProject();
  const leases = new PreviewLeaseStore(db), lease = leases.healthy(leases.begin(project.id, 'a'.repeat(64)).lease_id);
  const actions = new BusinessActions(db, new ChannelConfiguration(db, runtimes,
    { allowedChatIds: new Set(['chat-a', 'chat-b']), adminUnionIds: new Set(['admin']) }), runtimes, new Lanes());
  const docker = new ReleaseDocker(lease), manager = new DockerPreviewManager(db, root, docker);
  let now = Date.now();
  const worker = () => new PreviewStopWorker(db, manager, { now: () => Math.max(now, Date.now()), claimMs: 1000 });
  const actor = { actorUnionId: 'owner', chatId: 'chat-a' };
  const command = { action: 'preview_stop' as const, projectId: project.id, leaseId: lease.lease_id, requestId: 'stop-request-0001' };
  const events = (kind: string) => db.raw.prepare('SELECT * FROM project_events WHERE project_id=? AND kind=?').all(project.id, kind);
  return { root, db, project, lease, leases, actions, runtimes, actor, command, makeProject, docker, worker, events,
    advance: (ms: number) => { now += ms; } };
}

test('preview stop rejects foreign groups, nonowners and a lease belonging to another project', async t => {
  const f = await fixture(t);
  for (const actor of [{ actorUnionId: 'member', chatId: 'chat-a' }, { actorUnionId: 'owner', chatId: 'chat-b' }]) {
    assert.equal((await f.actions.execute(actor, f.command)).ok, false);
  }
  const other = f.makeProject('chat-a', 'other', 'other-root');
  const foreign = f.leases.healthy(f.leases.begin(other.id, 'b'.repeat(64)).lease_id);
  assert.equal((await f.actions.execute(f.actor, { ...f.command, leaseId: foreign.lease_id })).ok, false);
  assert.equal(f.events('preview_stop_requested').length, 0);
  assert.ok(f.leases.resolve(f.project.id, f.lease.lease_id));
});

test('owner intent and control receipt commit once, immediately close access and retain done status and costs', async t => {
  const f = await fixture(t), before = f.db.getProject(f.project.id)!;
  assert.equal((await f.actions.execute(f.actor, f.command)).ok, true);
  assert.equal((await f.actions.execute(f.actor, f.command)).ok, true);
  assert.equal((await f.actions.execute(f.actor, { ...f.command, requestId: 'stop-request-0002' })).ok, true);
  assert.equal((await f.actions.execute(f.actor, { ...f.command, leaseId: f.project.id })).ok, false);
  assert.equal((await f.actions.execute(f.actor, { action: 'stop', projectId: f.project.id, requestId: f.command.requestId })).ok, false);
  assert.equal(f.events('preview_stop_requested').length, 1);
  assert.equal(f.db.raw.prepare('SELECT count(*) n FROM preview_stop_requests').get()!.n, 1);
  assert.deepEqual(f.db.getProject(f.project.id), before);
  assert.equal(f.leases.resolve(f.project.id, f.lease.lease_id), undefined);
  assert.equal(await f.worker().tick(), 1);
  assert.equal(await f.worker().tick(), 0);
  assert.equal(f.docker.removed.length, 4);
  assert.equal(f.leases.get(f.lease.lease_id)!.state, 'released');
  assert.deepEqual(f.db.getProject(f.project.id), before);
  assert.equal(f.events('preview_stop_completed').length, 1);
});

test('receipt write failure rolls back the release intent and access rejection atomically', async t => {
  const f = await fixture(t);
  f.db.raw.exec(`CREATE TRIGGER fail_stop_receipt BEFORE INSERT ON business_action_receipts
    BEGIN SELECT RAISE(ABORT,'FAKE_CONTROL_RECEIPT_FAILURE'); END;`);
  await assert.rejects(f.actions.execute(f.actor, f.command), /FAKE_CONTROL_RECEIPT_FAILURE/);
  assert.equal(f.db.raw.prepare('SELECT count(*) n FROM preview_stop_requests').get()!.n, 0);
  assert.equal(f.events('preview_stop_requested').length, 0);
  assert.ok(f.leases.resolve(f.project.id, f.lease.lease_id));
});

test('partial resource release failure keeps the intent retryable and retries only remaining verified resources', async t => {
  const f = await fixture(t);
  await f.actions.execute(f.actor, f.command);
  f.docker.failNetworkOnce = true;
  assert.equal(await f.worker().tick(), 0);
  assert.equal(f.actions.previewStops.get(f.command.requestId)!.state, 'pending');
  assert.equal(f.leases.get(f.lease.lease_id)!.state, 'healthy');
  assert.equal(f.leases.resolve(f.project.id, f.lease.lease_id), undefined);
  assert.equal(f.docker.removed.length, 3);
  assert.equal(await f.worker().tick(), 0);
  f.advance(3000);
  assert.equal(await f.worker().tick(), 1);
  assert.equal(f.docker.removed.length, 4);
  assert.equal(f.events('preview_stop_failed').length, 1);
  assert.equal(f.events('preview_stop_completed').length, 1);
});

test('a restarted worker waits for an expired claim and never executes a request whose owner changed', async t => {
  const f = await fixture(t);
  await f.actions.execute(f.actor, f.command);
  f.db.raw.prepare("UPDATE preview_stop_requests SET state='releasing',claim_token='interrupted',claim_until=? WHERE request_id=?")
    .run(new Date(Date.now() + 1000).toISOString(), f.command.requestId);
  assert.equal(await f.worker().tick(), 0);
  f.advance(2000);
  f.db.raw.prepare('UPDATE projects SET owner_union_id=? WHERE id=?').run('new-owner', f.project.id);
  assert.equal(await f.worker().tick(), 0);
  assert.equal(f.actions.previewStops.get(f.command.requestId)!.state, 'rejected');
  assert.deepEqual(f.docker.removed, []);
});

test('an interrupted valid claim is reclaimed after its deadline and releases the original lease once', async t => {
  const f = await fixture(t);
  await f.actions.execute(f.actor, f.command);
  f.db.raw.prepare("UPDATE preview_stop_requests SET state='releasing',claim_token='interrupted',claim_until=? WHERE request_id=?")
    .run(new Date(Date.now() + 1000).toISOString(), f.command.requestId);
  assert.equal(await f.worker().tick(), 0);
  f.advance(2000);
  assert.equal(await f.worker().tick(), 1);
  assert.equal(f.docker.removed.length, 4);
  assert.equal(f.actions.previewStops.get(f.command.requestId)!.state, 'released');
});

test('a mismatched durable control receipt cannot authorize resource release', async t => {
  const f = await fixture(t);
  await f.actions.execute(f.actor, f.command);
  f.db.raw.prepare('UPDATE business_action_receipts SET command_json=? WHERE request_id=?')
    .run(JSON.stringify({ ...f.command, leaseId: f.project.id }), f.command.requestId);
  assert.equal(await f.worker().tick(), 0);
  assert.equal(f.actions.previewStops.get(f.command.requestId)!.state, 'rejected');
  assert.deepEqual(f.docker.removed, []);
});

test('recovery after resource success but local settlement failure does not remove resources a second time', async t => {
  const f = await fixture(t);
  await f.actions.execute(f.actor, f.command);
  f.db.raw.exec(`CREATE TRIGGER fail_stop_settle BEFORE UPDATE OF state ON preview_stop_requests WHEN NEW.state='released'
    BEGIN SELECT RAISE(ABORT,'FAKE_STOP_SETTLE_FAILURE'); END;`);
  assert.equal(await f.worker().tick(), 0);
  assert.equal(f.leases.get(f.lease.lease_id)!.state, 'released');
  assert.equal(f.docker.removed.length, 4);
  f.db.raw.exec('DROP TRIGGER fail_stop_settle');
  f.advance(3000);
  assert.equal(await f.worker().tick(), 1);
  assert.equal(f.docker.removed.length, 4);
  assert.equal(f.events('preview_stop_completed').length, 1);
});

test('the original-thread stop notice follows verified completion, retries sends and is not repeated after restart', async t => {
  const f = await fixture(t), notices: string[] = [];
  await f.actions.execute(f.actor, f.command);
  let fail = true;
  const send = async (project: { id: string; feishu_root_id: string }, text: string) => {
    assert.equal(project.id, f.project.id); assert.equal(project.feishu_root_id, 'root');
    if (fail) { fail = false; throw new Error('FAKE_NOTICE_SEND_FAILURE'); }
    notices.push(text);
  };
  const relay = new PreviewNoticeRelay(f.db, new Set(['chat-a']), send);
  assert.equal(await relay.tick(), 0, 'Do not advertise a healthy URL once its stop intent exists');
  await f.worker().tick();
  assert.equal(await relay.tick(), 0);
  assert.equal(await relay.tick(), 1);
  assert.match(notices[0]!, /已停止.*已回收/);
  assert.equal(await new PreviewNoticeRelay(f.db, new Set(['chat-a']), send).tick(), 0);
  assert.equal(f.db.getProject(f.project.id)!.status, 'done');
});

test('Feishu preview stop accepts an explicit project or its own topic and persists the same request on redelivery', async t => {
  const f = await fixture(t), experience = new BusinessExperience(f.db, f.actions, f.runtimes), replies: string[] = [];
  const channel = { send: async (_chat: string, body: { text?: string }) => { replies.push(body.text!); return { messageId: 'reply' }; },
    updateCard: async () => {} } as Parameters<BusinessExperience['command']>[1];
  const message = { domain: 'feishu' as const, chatId: 'chat-a', chatType: 'group' as const, messageId: 'stop-message',
    senderUnionId: 'owner', mentionedBusinessBot: false, rootId: f.project.feishu_root_id, text: '/preview stop' };
  assert.equal(await experience.command(message, channel), true);
  assert.equal(await experience.command(message, channel), true);
  assert.equal(f.events('preview_stop_requested').length, 1);
  assert.match(replies[0]!, /请求已记录/);
  assert.equal(f.db.getProject(f.project.id)!.status, 'done');
});
