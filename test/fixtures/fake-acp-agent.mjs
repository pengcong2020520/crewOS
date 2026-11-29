import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { agent, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';

const scenario = process.argv[2] ?? 'success';
const sessionId = 'fake-acp-session';
let cancelled;
const cancelledPromise = new Promise((resolve) => { cancelled = resolve; });
const app = agent({ name: 'crewos-fake-acp' });

app.onRequest(methods.agent.initialize, () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} }));
app.onRequest(methods.agent.session.new, ({ params }) => {
  if (params.cwd !== process.cwd() || params.mcpServers.length || params.additionalDirectories?.length) throw new Error('SESSION_SCOPE_INVALID');
  return { sessionId, modes: { currentModeId: scenario === 'wrong_mode' ? 'agent-full-access' : 'workspace-write',
    availableModes: [{ id: 'workspace-write', name: 'Workspace Write' }] } };
});
app.onNotification(methods.agent.session.cancel, ({ params }) => {
  if (params.sessionId === sessionId) cancelled();
});
app.onRequest(methods.agent.session.prompt, async ({ params, client }) => {
  if (params.sessionId !== sessionId) throw new Error('SESSION_ID_INVALID');
  if (scenario === 'crash') process.exit(3);
  if (scenario === 'wait_cancel') {
    await cancelledPromise;
    return { stopReason: 'cancelled' };
  }
  if (scenario === 'permission') {
    await client.request(methods.client.session.requestPermission, { sessionId,
      toolCall: { toolCallId: 'permission-1', title: 'Read outside workspace' },
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }] });
  }
  if (scenario === 'fs_request') {
    try { await client.request(methods.client.fs.readTextFile, { sessionId, path: '/outside/secret' }); }
    catch { /* adapter must still refuse publication */ }
  }
  if (scenario === 'wrong_session') {
    await client.notify(methods.client.session.update, { sessionId: 'other-session',
      update: { sessionUpdate: 'usage_update', used: 1, size: 100, cost: { amount: .001, currency: 'USD' } } });
  }
  if (scenario !== 'missing_cost') {
    await client.notify(methods.client.session.update, { sessionId,
      update: { sessionUpdate: 'usage_update', used: 1, size: 100,
        cost: { amount: scenario === 'over_budget' ? 1 : .001, currency: 'USD' } } });
  }
  if (scenario === 'over_budget') {
    await cancelledPromise;
    return { stopReason: 'cancelled' };
  }
  const skill = await readFile('skills/scope-clarify-and-dispatch.md', 'utf8');
  if (!skill) throw new Error('SKILL_MISSING');
  await mkdir('outputs/brief', { recursive: true });
  if (scenario === 'symlink') {
    await symlink(path.join(process.cwd(), 'skills/scope-clarify-and-dispatch.md'), 'outputs/brief/scope-brief.md');
  } else {
    const leaked = ['FEISHU_APP_SECRET', 'MODEL_API_KEY', 'CREWOS_DB_PATH', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']
      .filter((name) => Object.hasOwn(process.env, name));
    await writeFile('outputs/brief/scope-brief.md', `范围说明。环境越权变量数量：${leaked.length}`);
  }
  await writeFile('outputs/brief/questions.json', '[]');
  return { stopReason: 'end_turn' };
});

const connection = app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
await connection.closed;
