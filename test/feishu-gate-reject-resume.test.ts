import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cp, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CardActionEvent, LarkChannel, NormalizedMessage, SendOptions } from '@larksuiteoapi/node-sdk';
import { CrewDb } from '../apps/server/src/store/db.js';
import { WorkflowRunner, type RoleExecutor } from '../apps/server/src/engine/workflow.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';
import { LocalHarnessExecutor } from '../apps/server/src/harness-executor.js';
import { connectBusinessChannel } from '../apps/server/src/gateway/lark-channel.js';
import { GracefulLifecycle } from '../apps/server/src/ops/graceful-lifecycle.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';

function message(messageId: string, content: string, rootId?: string): NormalizedMessage {
  return { messageId, chatId: 'oc_group', chatType: 'group', senderId: 'ou_owner', content,
    rawContentType: 'text', resources: [], mentions: [], mentionAll: false, mentionedBot: !rootId,
    ...(rootId ? { rootId } : {}), createTime: Date.now(),
    raw: { sender: { sender_id: { open_id: 'ou_owner', union_id: 'on_owner' } } } };
}

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-gate-reject-'));
  await cp(path.resolve('crews/harness-crew'), path.join(root, 'crews/harness-crew'), { recursive: true });
  const pack = await loadCrewPack(path.join(root, 'crews/harness-crew'));
  const db = new CrewDb(path.join(root, 'crewos.sqlite'));
  const sent: Array<{ messageId: string; input: { text?: string; card?: object }; options?: SendOptions }> = [];
  const handlers = new Map<string, (event: never) => unknown>();
  let failRejectAck = false;
  let holdRejectAck: (() => Promise<void>) | undefined;
  const channel = {
    on: (name: string, handler: (event: never) => unknown) => { handlers.set(name, handler); return () => {}; },
    connect: async () => {}, disconnect: async () => {}, updateCard: async () => {},
    send: async (_chatId: string, input: { text?: string; card?: object }, options?: SendOptions) => {
      if (input.text?.includes('已打回')) {
        if (holdRejectAck) await holdRejectAck();
        if (failRejectAck) { failRejectAck = false; throw new Error('ACK_TIMEOUT'); }
      }
      const messageId = `om_bot_${sent.length + 1}`;
      sent.push({ messageId, input, options });
      return { messageId };
    },
  } as unknown as LarkChannel;
  let executions = 0;
  const executor: RoleExecutor = { execute: async (input) => {
    executions++;
    const local = await new LocalHarnessExecutor().execute(input);
    const notes = db.raw.prepare("SELECT json_extract(payload_json,'$.text') AS text FROM project_events WHERE project_id=? AND kind='thread_message' ORDER BY seq")
      .all(input.project.id) as Array<{ text: string }>;
    db.emitEvent(input.project.id, 'agent_tool_call', { nodeId: input.node.id, artifactId: 'scope_brief' });
    return { ...local, artifacts: { scope_brief: `${local.artifacts.scope_brief}\n## 修订意见\n${notes.map((row) => row.text).join('\n')}` } };
  } };
  const runner = new WorkflowRunner(db, root, pack, executor);
  const lifecycle = new GracefulLifecycle({ stopAccepting: () => {}, releaseLeases: () => {}, flushStorage: () => {} });
  const connection = await connectBusinessChannel({ appId: 'app', appSecret: 'test-only', domain: 'feishu', db, lanes: new Lanes(), runner,
    lifecycle, gateCardsEnabled: true, ingress: { allowedGroupChats: new Set(['oc_group']), pack, packHash: await hashPack(pack.dir) },
    channelFactory: (() => channel) as typeof import('@larksuiteoapi/node-sdk').createLarkChannel });
  const onMessage = handlers.get('message')! as (event: NormalizedMessage) => Promise<void>;
  const onCard = handlers.get('cardAction')! as (event: CardActionEvent) => void;
  const start = async () => {
    await onMessage(message('om_root', '做一个测试范围说明'));
    await lifecycle.whenIdle();
    const project = db.getProjectByThread('oc_group', 'om_root')!;
    assert.equal(project.status, 'waiting_gate');
    assert.equal(executions, 1);
    assert.equal(sent.filter((row) => row.input.card).length, 1);
    return project;
  };
  const clickReject = (projectId: string) => {
    const card = sent.filter((row) => row.input.card).at(-1)!;
    const row = db.raw.prepare("SELECT card_token FROM feishu_gate_cards WHERE project_id=? AND state='open' ORDER BY issued_at DESC LIMIT 1")
      .get(projectId) as { card_token: string };
    const event = { messageId: card.messageId, chatId: 'oc_group', operator: { openId: 'ou_owner' },
      action: { tag: 'button', value: { action: 'crewos_gate', decision: 'reject', projectId, nodeId: 'gate_kickoff', token: row.card_token } },
      raw: { operator: { union_id: 'on_owner' } } } as CardActionEvent;
    onCard(event);
    return event;
  };
  const close = async () => { await connection.disconnect(); db.close(); };
  return { root, db, sent, lifecycle, onMessage, onCard, start, clickReject, close,
    executions: () => executions, failNextRejectAck: () => { failRejectAck = true; },
    holdNextRejectAck: (hold: () => Promise<void>) => { holdRejectAck = hold; } };
}

test('card rejection revises the same thread once using previously recorded feedback', async () => {
  const rig = await setup();
  try {
    const project = await rig.start();
    await rig.onMessage(message('om_note', '修改意见：只做测试', 'om_root'));
    await rig.lifecycle.whenIdle();
    const click = rig.clickReject(project.id);
    await rig.lifecycle.whenIdle();
    assert.equal(rig.executions(), 2);
    assert.equal(rig.db.getProject(project.id)?.status, 'waiting_gate');
    assert.match(await readFile(path.join(rig.root, 'workspace', project.id, 'artifacts/brief/scope-brief.md'), 'utf8'), /修改意见：只做测试/);
    assert.equal(rig.sent.filter((row) => row.input.card).length, 2);
    assert.ok(rig.sent.filter((row) => row.input.card).every((row) => row.options?.replyTo === 'om_root' && row.options.replyInThread));
    assert.ok(rig.sent.some((row) => row.input.text?.includes('已打回，开始按话题意见修订')
      && row.options?.replyTo === 'om_root' && row.options.replyInThread));
    assert.equal(rig.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='gate_decision'").get(project.id)!.n, 1);
    rig.onCard(click);
    await rig.lifecycle.whenIdle();
    assert.equal(rig.executions(), 2);
    assert.equal(rig.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='gate_decision'").get(project.id)!.n, 1);
  } finally { await rig.close(); }
});

test('slash rejection resumes once; a repeated command cannot schedule another revision', async () => {
  const rig = await setup();
  try {
    const project = await rig.start();
    await rig.onMessage(message('om_note', '修改意见：只做测试', 'om_root'));
    await rig.onMessage(message('om_reject', '/reject', 'om_root'));
    await rig.lifecycle.whenIdle();
    assert.equal(rig.executions(), 2);
    assert.equal(rig.db.getProject(project.id)?.status, 'waiting_gate');
    assert.match(await readFile(path.join(rig.root, 'workspace', project.id, 'artifacts/brief/scope-brief.md'), 'utf8'), /修改意见：只做测试/);
    assert.equal(rig.sent.filter((row) => row.input.card).length, 2);
    await rig.onMessage(message('om_reject', '/reject', 'om_root')); // SDK redelivery of the same command.
    await rig.lifecycle.whenIdle();
    assert.equal(rig.executions(), 2);
    assert.equal(rig.db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND kind='gate_decision'").get(project.id)!.n, 1);
  } finally { await rig.close(); }
});

test('a saved rejection still resumes when the Feishu acknowledgement fails', async () => {
  for (const via of ['card', 'slash'] as const) {
    const rig = await setup();
    try {
      const project = await rig.start();
      rig.failNextRejectAck();
      if (via === 'card') rig.clickReject(project.id);
      else await rig.onMessage(message('om_reject', '/reject', 'om_root'));
      await rig.lifecycle.whenIdle();
      assert.equal(rig.executions(), 2, via);
      assert.equal(rig.db.getProject(project.id)?.status, 'waiting_gate');
      assert.equal(rig.sent.filter((row) => row.input.card).length, 2);
    } finally { await rig.close(); }
  }
});

test('a stopped project does not start a rejection queued behind the acknowledgement', async () => {
  const rig = await setup();
  try {
    const project = await rig.start();
    let ackEntered!: () => void;
    let releaseAck!: () => void;
    const entered = new Promise<void>((resolve) => { ackEntered = resolve; });
    const held = new Promise<void>((resolve) => { releaseAck = resolve; });
    rig.holdNextRejectAck(async () => { ackEntered(); await held; });
    const rejecting = rig.onMessage(message('om_reject', '/reject', 'om_root'));
    await entered;
    assert.equal(rig.db.getProject(project.id)?.status, 'queued');
    await rig.onMessage(message('om_stop', '/stop', 'om_root'));
    assert.equal(rig.db.getProject(project.id)?.status, 'stopped');
    releaseAck();
    await rejecting;
    await rig.lifecycle.whenIdle();
    assert.equal(rig.executions(), 1);
    assert.equal(rig.sent.filter((row) => row.input.card).length, 1);
  } finally { await rig.close(); }
});
