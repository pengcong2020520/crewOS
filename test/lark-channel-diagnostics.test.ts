import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { LarkChannel, LarkChannelOptions } from '@larksuiteoapi/node-sdk';
import { connectBusinessChannel, type IngressTrace } from '../apps/server/src/gateway/lark-channel.js';
import { CrewDb } from '../apps/server/src/store/db.js';
import { Lanes } from '../apps/server/src/engine/lanes.js';
import type { WorkflowRunner } from '../apps/server/src/engine/workflow.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';
import { hashPack } from '../packages/protocol/src/hash.js';

test('business SDK and card diagnostics exclude payloads and cannot change routing when observers throw', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-channel-diagnostics-'));
  const db = new CrewDb(path.join(root, 'db.sqlite'));
  const pack = await loadCrewPack(path.resolve('crews/harness-crew'));
  const packHash = await hashPack(pack.dir);
  const traces: IngressTrace[] = [];
  const handlers = new Map<string, (event?: unknown) => unknown>();
  let transportOptions: LarkChannelOptions | undefined;
  let modelCalls = 0;
  let sends = 0;
  let failObserver = false;
  const channel = {
    on: (name: string, handler: (event?: unknown) => unknown) => { handlers.set(name, handler); return () => {}; },
    connect: async () => {}, disconnect: async () => {},
    send: async () => { sends++; return { messageId: 'sent' }; },
  } as unknown as LarkChannel;
  const connection = await connectBusinessChannel({ appId: 'fixture', appSecret: 'fixture-only', domain: 'feishu',
    db, lanes: new Lanes(), gateCardsEnabled: true,
    runner: { repoRoot: root, resume: async () => { modelCalls++; throw new Error('UNEXPECTED_EXECUTION'); } } as unknown as WorkflowRunner,
    ingress: { allowedGroupChats: new Set(['private-chat']), pack, packHash },
    onIngressTrace: (trace) => { traces.push(trace); if (failObserver) throw new Error('OBSERVER_FAILED'); },
    channelFactory: ((options: LarkChannelOptions) => { transportOptions = options; return channel; }) });
  try {
    assert.deepEqual(traces.slice(0, 2), [{ stage: 'transport', state: 'connecting' }, { stage: 'transport', state: 'connected' }]);
    assert.equal(transportOptions?.handshakeTimeoutMs, 10_000);
    assert.equal(transportOptions?.wsConfig?.pingTimeout, 20);
    handlers.get('reject')!({ reason: 'group_not_allowed', chatId: 'private-chat', messageId: 'private-message' });
    handlers.get('reject')!({ reason: 'SECRET_UNKNOWN_REASON' });
    handlers.get('error')!({ code: 'permission_denied', message: 'SECRET_PRIVATE_URL', cause: { token: 'SECRET_TOKEN' } });
    handlers.get('error')!({ code: 'SECRET_UNKNOWN_CODE' });
    handlers.get('reconnecting')!(); handlers.get('reconnected')!();
    assert.ok(traces.some(trace => trace.stage === 'sdk_error' && trace.reason === 'permission_denied'));
    assert.equal(traces.filter(trace => trace.reason === 'unknown').length, 2);
    const click = (chatId: string, projectId: string) => handlers.get('cardAction')!({
      chatId, messageId: 'private-message', operator: { openId: 'private-actor' },
      action: { tag: 'button', value: { projectId, token: 'SECRET_CARD_VALUE' } }, raw: { form_value: 'SECRET_FORM' },
    });
    click('other-chat', 'private-project');
    click('private-chat', 'missing-project');
    const project = db.createProject({ title: 'diagnostics fixture', demand: 'synthetic fixture',
      chatId: 'private-chat', rootId: 'private-root', ownerId: 'private-owner',
      packId: pack.manifest.id, packVersion: pack.manifest.version, packHash, entryNodeId: pack.workflow.entry,
      budgetLimitUsd: 1, stepLimitUsd: .1 });
    db.setProjectState(project.id, project.current_node_id, 'stopped');
    click('private-chat', project.id);
    // handle() runs synchronously before the task's first await in this fixture.
    await Promise.resolve();
    assert.ok(traces.some(trace => trace.stage === 'card_decision' && trace.kind === 'rejected'));
    failObserver = true;
    connection.stopAccepting();
    assert.doesNotThrow(() => { click('private-chat', project.id); handlers.get('reconnecting')!(); });
    assert.ok(traces.some(trace => trace.stage === 'card_filtered' && trace.reason === 'STOPPING'));
    assert.equal(modelCalls, 0); assert.equal(sends, 0);
    assert.equal(db.raw.prepare("SELECT count(*) AS n FROM project_events WHERE kind='gate_decision'").get()!.n, 0);
    const output = JSON.stringify(traces);
    for (const secret of ['SECRET', 'private-chat', 'private-message', 'private-actor', 'private-owner', project.id]) {
      assert.equal(output.includes(secret), false);
    }
  } finally { await connection.disconnect(); db.close(); await rm(root, { recursive: true, force: true }); }
  assert.equal(traces.at(-1)?.state, 'disconnected');
});
