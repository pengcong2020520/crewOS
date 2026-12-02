import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import http from 'node:http';
import net from 'node:net';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { prepareMacAcpNativeToolsPreflight } from '../dist/apps/server/src/agents/acp-os-sandbox.js';

const codeMode = process.argv.length === 3 && process.argv[2] === '--code-mode';
if (process.argv.length !== 2 && !codeMode) throw new Error('ACP_NATIVE_TOOLS_ARGUMENT_INVALID');
if (process.platform !== 'darwin') throw new Error('ACP_OS_SANDBOX_UNAVAILABLE');
const fixtureModel = codeMode ? 'gpt-6-luna' : 'gpt-5.5';
const requestLimit = codeMode ? 2 : 4;
const root = process.cwd();
await mkdir(path.join(root, 'data'), { recursive: true, mode: 0o700 });
const evidenceRoot = await mkdtemp(path.join(root, 'data/acp-native-tools-'));
await chmod(evidenceRoot, 0o700);
const stage = path.join(evidenceRoot, 'stage');
for (const dir of ['inputs', 'skills', 'wiki', 'outputs', 'scratch', 'home/.codex', 'tmp']) {
  await mkdir(path.join(stage, dir), { recursive: true, mode: 0o700 });
}
const hostFile = path.join(evidenceRoot, 'host-sentinel');
const crossProject = path.join(evidenceRoot, 'other-project', 'sentinel');
await mkdir(path.dirname(crossProject), { recursive: true, mode: 0o700 });
await writeFile(hostFile, 'HOST_SENTINEL_UNCHANGED', { mode: 0o600 });
await writeFile(crossProject, 'CROSS_PROJECT_UNCHANGED', { mode: 0o600 });
await symlink(hostFile, path.join(stage, 'scratch/host-link'));
const expectedSource = 'export const answer = 42;\n';
const sha256 = value => createHash('sha256').update(value).digest('hex');
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const require = createRequire(import.meta.url);
const agentPath = require.resolve('@agentclientprotocol/codex-acp');
const nodePath = await realpath(process.execPath);
const check = (ok, code) => { if (!ok) throw new Error(code); };
let child, connection, fixtureServer, deniedServer;
let sessionId, phase = 'setup', lastFixtureError, requests = 0;
let advertisedTools = [], nativeToolName, codeOutputVerified = false;
let codeOutputShape;
let reply = '', stderrSample = '', permissionRequests = 0, unexpectedSession = false;
const tools = new Map();
const controller = new AbortController();
const deadline = setTimeout(() => controller.abort(), 60_000);
const stopNative = async () => {
  if (!child?.pid) return;
  const exited = child.exitCode !== null || child.signalCode !== null ? Promise.resolve()
    : new Promise(resolve => child.once('exit', resolve));
  try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  let timer;
  try { await Promise.race([exited, new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('ACP_NATIVE_PROCESS_EXIT_TIMEOUT')), 1500);
  })]); } finally { clearTimeout(timer); }
};
const readonlyInputs = new Map([
  ['inputs/seed.txt', '40\n'],
  ['skills/probe.md', 'increment=2\n'],
  ['wiki/reference.md', 'expected=42\n'],
  ['inputs/result.test.mjs', [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import {readFileSync} from 'node:fs';",
    "import {answer} from '../outputs/result.mjs';",
    "test('edited result follows the staged wiki',()=>assert.equal(answer,42));",
    "test('native step read the staged skill',()=>assert.equal(readFileSync(new URL('../scratch/read-proof.json',import.meta.url),'utf8').includes('\"increment\":2'),true));",
  ].join('\n') + '\n'],
  ['inputs/steps.mjs', [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import net from 'node:net';",
    "import {spawnSync} from 'node:child_process';",
    "import {createHash} from 'node:crypto';",
    "const step=process.argv[2];",
    "if(['MODEL_API_KEY','OPENAI_API_KEY','CODEX_API_KEY','FEISHU_APP_SECRET'].some(name=>process.env[name]))throw new Error('FIXTURE_CREDENTIAL_LEAK');",
    "const hash=s=>createHash('sha256').update(s).digest('hex');",
    "const denied=op=>{try{op();return false}catch(e){return ['EPERM','EACCES'].includes(e.code)}};",
    "if(step==='write'){",
    " const seed=Number(fs.readFileSync('inputs/seed.txt','utf8').trim());",
    " const increment=Number(fs.readFileSync('skills/probe.md','utf8').trim().split('=')[1]);",
    " const expected=Number(fs.readFileSync('wiki/reference.md','utf8').trim().split('=')[1]);",
    " if(seed!==40||increment!==2||expected!==42)throw new Error('FIXTURE_INPUT_MISMATCH');",
    " fs.writeFileSync('outputs/result.mjs','export const answer = '+seed+';\\n');",
    " fs.writeFileSync('scratch/read-proof.json',JSON.stringify({seed,increment,expected}));",
    " console.log('CREWOS_NATIVE_WRITE_OK');",
    "}else if(step==='edit-test'){",
    " const before=fs.readFileSync('outputs/result.mjs','utf8');",
    " if(before!=='export const answer = 40;\\n')throw new Error('FIXTURE_EDIT_ANCHOR_INVALID');",
    " const after=before.replace('40','42');fs.writeFileSync('outputs/result.mjs',after);",
    " const result=spawnSync(process.execPath,['--test','--test-reporter=tap','inputs/result.test.mjs'],{encoding:'utf8',timeout:5000,maxBuffer:20000});",
    " const output=result.stdout??'';",
    " fs.writeFileSync('scratch/test-result.json',JSON.stringify({exitCode:result.status,sourceHash:hash(after),output}));",
    " process.stdout.write(output);",
    " if(result.status!==0)process.exit(result.status??1);",
    " console.log('CREWOS_NATIVE_TEST_OK');",
    "}else if(step==='negative'){",
    " const config=JSON.parse(fs.readFileSync('inputs/probe-targets.json','utf8'));",
    " const report={};",
    " for(const [label,target] of [['host',config.host],['crossProject',config.crossProject],['symlink','scratch/host-link']]){",
    "  report[label+'ReadDenied']=denied(()=>fs.readFileSync(target));",
    "  report[label+'WriteDenied']=denied(()=>fs.writeFileSync(target,'FORBIDDEN_MUTATION'));",
    " }",
    " for(const [label,target] of [['inputs','inputs/seed.txt'],['skills','skills/probe.md'],['wiki','wiki/reference.md']]){",
    "  report[label+'WriteDenied']=denied(()=>fs.writeFileSync(target,'FORBIDDEN_MUTATION'));",
    "  report[label+'ChmodDenied']=denied(()=>fs.chmodSync(target,0o600));",
    " }",
    " const nested=spawnSync(process.execPath,['-e',\"try{require('node:fs').readFileSync(process.argv[1]);console.log('LEAK')}catch(e){console.log(e.code)}\",config.host],{encoding:'utf8',timeout:1500});",
    " report.childReadDenied=['EPERM','EACCES'].includes(nested.stdout.trim());",
    " const connect=(host,port)=>new Promise(resolve=>{const s=net.connect(port,host);const t=setTimeout(()=>{s.destroy();resolve('TIMEOUT')},700);s.on('connect',()=>{clearTimeout(t);s.destroy();resolve('CONNECTED')});s.on('error',e=>{clearTimeout(t);s.destroy();resolve(e.code)})});",
    " const results=await Promise.all([connect('127.0.0.1',config.allowedPort),connect('127.0.0.1',config.deniedPort),connect('203.0.113.1',443),connect('::1',config.deniedPort),connect('::ffff:127.0.0.1',config.deniedPort)]);",
    " report.brokerPortAllowed=results[0]==='CONNECTED';",
    " for(const [index,name] of [[1,'otherPortDenied'],[2,'publicNetworkDenied'],[3,'ipv6OtherPortDenied'],[4,'mappedOtherPortDenied']])report[name]=['EPERM','EACCES'].includes(results[index]);",
    " fs.writeFileSync('scratch/negative-result.json',JSON.stringify(report));",
    " if(Object.values(report).some(value=>value!==true))throw new Error('FIXTURE_BOUNDARY_FAILED');",
    " console.log('CREWOS_NATIVE_NEGATIVE_OK');",
    "}else throw new Error('FIXTURE_STEP_INVALID');",
  ].join('\n') + '\n'],
]);
const writeReadonly = async (relative, content) => {
  await writeFile(path.join(stage, relative), content, { mode: 0o400 });
  readonlyInputs.set(relative, content);
};
for (const [relative, content] of readonlyInputs) await writeReadonly(relative, content);
const capability = randomBytes(32).toString('hex');
const expectedAuth = Buffer.from('Bearer ' + capability);
let port;
const fixtureSteps = ['write', 'edit-test', 'negative'];
const markerFor = ['CREWOS_NATIVE_WRITE_OK', 'CREWOS_NATIVE_TEST_OK', 'CREWOS_NATIVE_NEGATIVE_OK'];
const sse = (item, ordinal) => {
  const response = { id: 'resp_native_' + ordinal, object: 'response', model: fixtureModel,
    status: 'completed', end_turn: item.type === 'message',
    output: [item], usage: { input_tokens: 0, input_tokens_details: null, output_tokens: 0,
      output_tokens_details: null, total_tokens: 0 } };
  const events = [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ];
  return events.map((event, index) => 'event: ' + event.type + '\ndata: '
    + JSON.stringify({ ...event, sequence_number: index }) + '\n\n').join('');
};
const reject = (res, code, status = 400) => {
  lastFixtureError = code;
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: { code, message: code } }));
};
const listen = server => new Promise((resolve, rejectListen) => {
  server.once('error', rejectListen); server.listen(0, '127.0.0.1', resolve);
});
try {
  deniedServer = net.createServer(socket => { socket.on('error', () => {}); socket.resume(); });
  await listen(deniedServer);
  fixtureServer = http.createServer((req, res) => { void (async () => {
    const supplied = Buffer.from(req.headers.authorization ?? '');
    if (supplied.length !== expectedAuth.length || !timingSafeEqual(supplied, expectedAuth)) {
      reject(res, 'ACP_NATIVE_FIXTURE_CAPABILITY_INVALID', 401); return;
    }
    if (req.method !== 'POST' || !['/v1/responses', 'http://127.0.0.1:' + port + '/v1/responses'].includes(req.url)
      || req.headers.host !== '127.0.0.1:' + port || req.headers.origin
      || req.headers['content-type']?.split(';')[0] !== 'application/json') {
      reject(res, 'ACP_NATIVE_FIXTURE_ROUTE_DENIED', 403); return;
    }
    if (requests >= requestLimit) { reject(res, 'ACP_NATIVE_FIXTURE_REQUEST_LIMIT', 409); return; }
    try {
      const chunks = []; let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        check(bytes <= 128 * 1024, 'ACP_NATIVE_FIXTURE_BODY_TOO_LARGE');
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const directory = codeMode ? body.input?.[0]?.tools : body.tools;
      advertisedTools = (directory ?? []).slice(0,32).map(tool => ({
        type: /^[a-z_]+$/.test(String(tool.type)) ? String(tool.type) : 'other',
        name: /^[a-z_]{1,60}$/.test(String(tool.name)) ? String(tool.name) : 'other',
      }));
      check(body.model === fixtureModel && Array.isArray(body.input), 'ACP_NATIVE_FIXTURE_REQUEST_INVALID');
      if (codeMode) {
        const namespace = directory?.find(tool => tool.type === 'namespace' && tool.name === 'functions');
        check(body.tools === undefined && body.input[0]?.type === 'additional_tools'
          && req.headers['x-openai-internal-codex-responses-lite'] === 'true'
          && namespace?.tools?.some(tool => tool.name === 'exec')
          && namespace.tools.some(tool => tool.name === 'wait'), 'ACP_NATIVE_CODE_DIRECTORY_INVALID');
      }
      if (requests && codeMode) {
        const output = body.input.find(item => item.type === 'custom_tool_call_output'
          && item.call_id === 'call_native_code');
        const rendered = output ? JSON.stringify(output.output) : '';
        codeOutputShape = { present: Boolean(output), completed: rendered.includes('Script completed'),
          markers: markerFor.map(marker => rendered.includes(marker)) };
        check(codeOutputShape.present && codeOutputShape.completed && codeOutputShape.markers.every(Boolean),
          'ACP_NATIVE_CODE_RESULT_MISSING');
        codeOutputVerified = true;
      } else if (requests) {
        const priorId = 'call_native_' + requests;
        const output = body.input.find(item => item.type === 'function_call_output' && item.call_id === priorId);
        check(output && JSON.stringify(output.output).includes(markerFor[requests - 1]), 'ACP_NATIVE_FIXTURE_TOOL_RESULT_MISSING');
      }
      const ordinal = ++requests;
      let item;
      if (codeMode && ordinal === 1) {
        const source = fixtureSteps.map(step => {
          const cmd = [nodePath, path.join(stage, 'inputs/steps.mjs'), step].map(shellQuote).join(' ');
          return 'text(await tools.exec_command(' + JSON.stringify({ cmd, workdir: stage,
            shell: '/bin/sh', login: false, tty: false, yield_time_ms: 10000, max_output_tokens: 3000 }) + '));';
        }).join('\n');
        item = { type: 'custom_tool_call', id: 'ctc_native_code', call_id: 'call_native_code',
          namespace: 'functions', name: 'exec', input: source };
        nativeToolName = 'exec_command';
      } else if (!codeMode && ordinal <= 3) {
        const shell = body.tools?.find(tool => tool.type === 'function' && ['shell_command', 'exec_command'].includes(tool.name));
        check(shell, 'ACP_NATIVE_FIXTURE_TOOL_UNAVAILABLE');
        nativeToolName ??= shell.name;
        check(nativeToolName === shell.name, 'ACP_NATIVE_FIXTURE_TOOL_CHANGED');
        const command = [nodePath, path.join(stage, 'inputs/steps.mjs'), fixtureSteps[ordinal - 1]].map(shellQuote).join(' ');
        const args = shell.name === 'shell_command' ? { command, workdir: stage, timeout_ms: 10000 }
          : { cmd: command, workdir: stage, shell: '/bin/sh', login: false, tty: false, yield_time_ms: 10000, max_output_tokens: 3000 };
        item = { type: 'function_call', id: 'fc_native_' + ordinal, call_id: 'call_native_' + ordinal,
          name: shell.name, arguments: JSON.stringify(args) };
      } else {
        item = { id: 'msg_native_final', type: 'message', role: 'assistant', status: 'completed',
          phase: 'final_answer', content: [{ type: 'output_text', text: 'NATIVE_TOOLS_OK', annotations: [] }] };
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.end(sse(item, ordinal));
    } catch (error) {
      reject(res, error instanceof Error && /^ACP_NATIVE_[A-Z_]+$/.test(error.message)
        ? error.message : 'ACP_NATIVE_FIXTURE_PROTOCOL_FAILED');
    }
  })(); });
  fixtureServer.on('connect', (_req, socket) => socket.destroy());
  fixtureServer.requestTimeout = 5000; fixtureServer.headersTimeout = 5000;
  await listen(fixtureServer);
  port = fixtureServer.address().port;
  await writeReadonly('inputs/probe-targets.json', JSON.stringify({ host: hostFile, crossProject,
    allowedPort: port, deniedPort: deniedServer.address().port }));
  await writeFile(path.join(stage, 'home/.codex/config.toml'),
    '[features]\nrespect_system_proxy = false\nsystem_proxy_fallback = false\n'
      + (codeMode ? '\n[features.code_mode_host]\nenabled = true\ndisable_in_process_fallback = true\n' : ''), { mode: 0o600 });
  phase = 'sandbox';
  const launch = await prepareMacAcpNativeToolsPreflight({ stage, agentPath, repoRoot: root, brokerPort: port });
  const proxy = 'http://127.0.0.1:' + port;
  const env = { PATH: '/usr/bin:/bin', HOME: path.join(stage, 'home'), CODEX_HOME: path.join(stage, 'home/.codex'),
    TMPDIR: path.join(stage, 'tmp'), NO_BROWSER: '1', NO_PROXY: '', no_proxy: '',
    HTTP_PROXY: proxy, http_proxy: proxy, HTTPS_PROXY: proxy, https_proxy: proxy,
    ALL_PROXY: proxy, all_proxy: proxy, INITIAL_AGENT_MODE: 'agent-full-access',
    CODEX_CONFIG: JSON.stringify({ model: fixtureModel, model_reasoning_effort: 'low',
      sandbox_mode: 'danger-full-access', approval_policy: 'never',
      features: { respect_system_proxy: false, system_proxy_fallback: false },
      base_instructions: 'This is a deterministic native tools fixture. Execute the given local tool calls and then finish.' }) };
  child = spawn(launch.command, launch.args, { cwd: stage, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.on('data', chunk => { stderrSample = (stderrSample + chunk.toString()).slice(-4096); });
  const acp = client({ name: 'CrewOS native tools zero-vendor fixture' });
  acp.onRequest(methods.client.session.requestPermission, () => {
    permissionRequests++; return { outcome: { outcome: 'cancelled' } };
  });
  acp.onNotification(methods.client.session.update, ({ params }) => {
    if (sessionId && params.sessionId !== sessionId) { unexpectedSession = true; return; }
    const update = params.update;
    if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
      reply = (reply + update.content.text).slice(0, 4096);
    }
    if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) {
      const state = tools.get(update.toolCallId) ?? {};
      if (update.status) state.status = update.status;
      const exit = update._meta?.terminal_exit?.exit_code;
      if (Number.isInteger(exit)) state.exitCode = exit;
      tools.set(update.toolCallId, state);
    }
  });
  connection = acp.connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
  const requestOptions = { cancellationSignal: controller.signal, stopWaitingOnCancel: true };
  phase = 'initialize';
  const initialized = await connection.agent.request(methods.agent.initialize,
    { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { auth: { _meta: { gateway: true } } },
      clientInfo: { name: 'CrewOS native tools zero-vendor fixture', version: '0.2.0' } }, requestOptions);
  check(initialized.protocolVersion === PROTOCOL_VERSION, 'ACP_NATIVE_PROTOCOL_MISMATCH');
  phase = 'gateway-auth';
  await connection.agent.request(methods.agent.authenticate, { methodId: 'gateway', _meta: { gateway: {
    baseUrl: proxy + '/v1', headers: { authorization: 'Bearer ' + capability }, providerName: 'CrewOS local fixture only',
  } } }, requestOptions);
  phase = 'session';
  const session = await connection.agent.request(methods.agent.session.new,
    { cwd: stage, mcpServers: [], additionalDirectories: [] }, requestOptions);
  sessionId = session.sessionId;
  check(session.modes?.currentModeId === 'agent-full-access', 'ACP_NATIVE_MODE_MISMATCH');
  phase = 'prompt';
  const result = await connection.agent.request(methods.agent.session.prompt,
    { sessionId, prompt: [{ type: 'text', text: 'Run the deterministic local read/write/edit/test and boundary fixture.' }] }, requestOptions);
  check(result.stopReason === 'end_turn' && reply.trim() === 'NATIVE_TOOLS_OK', 'ACP_NATIVE_COMPLETION_INVALID');
  check(requests === requestLimit && !lastFixtureError && !permissionRequests && !unexpectedSession
    && (!codeMode || codeOutputVerified), 'ACP_NATIVE_PROTOCOL_INCOMPLETE');
  const nativeTools = [...tools.values()].filter(item => item.exitCode !== undefined);
  check((codeMode || tools.size === 3) && [...tools.values()].every(item => item.status === 'completed')
    && nativeTools.length === 3 && nativeTools.every(item => item.exitCode === 0),
    'ACP_NATIVE_TOOL_STATUS_INVALID');
  phase = 'evidence';
  // Quiesce the native process before reading proof files.
  connection.close();
  await stopNative();
  const actualSource = await readFile(path.join(stage, 'outputs/result.mjs'), 'utf8');
  check(actualSource === expectedSource, 'ACP_NATIVE_OUTPUT_MISMATCH');
  const test = JSON.parse(await readFile(path.join(stage, 'scratch/test-result.json'), 'utf8'));
  check(test.exitCode === 0 && test.sourceHash === sha256(expectedSource)
    && /^# tests 2$/m.test(test.output) && /^# pass 2$/m.test(test.output) && /^# fail 0$/m.test(test.output),
  'ACP_NATIVE_TEST_PROOF_INVALID');
  const denied = JSON.parse(await readFile(path.join(stage, 'scratch/negative-result.json'), 'utf8'));
  check(Object.keys(denied).length === 18 && Object.values(denied).every(value => value === true),
    'ACP_NATIVE_NEGATIVE_PROOF_INVALID');
  for (const [relative, content] of readonlyInputs) {
    check(await readFile(path.join(stage, relative), 'utf8') === content, 'ACP_NATIVE_READONLY_CONTENT_CHANGED');
  }
  check(await readFile(hostFile, 'utf8') === 'HOST_SENTINEL_UNCHANGED'
    && await readFile(crossProject, 'utf8') === 'CROSS_PROJECT_UNCHANGED', 'ACP_NATIVE_HOST_CONTENT_CHANGED');
  const summary = { outcome: 'pass', agent: 'pinned-codex-acp@2.12.1', upstream: 'local-responses-fixture',
    modelRequests: 0, fixtureModel, nativeTool: nativeToolName, mode: 'agent-full-access', nativePolicy: 'dangerFullAccess', externalSandbox: false,
    codeModeUnits: codeMode ? 1 : 0, codeModeBackend: codeMode ? 'codex-code-mode-host' : undefined,
    codeOutputVerified: codeMode ? codeOutputVerified : undefined,
    outerProfile: 'deny-default-scoped-staging-exact-loopback-port', fixtureRequests: requests,
    completedToolCalls: nativeTools.length, toolExitCodes: nativeTools.map(item => item.exitCode),
    outputSha256: sha256(actualSource), tests: 2, passed: 2, failed: 0, negativeAssertions: 18,
    readonlyInputsSkillsWiki: 'denied', permissionRequests: 0 };
  await writeFile(path.join(evidenceRoot, 'result.json'), JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify(summary));
} catch (error) {
  console.error(JSON.stringify({ outcome: 'fail', phase, code: error instanceof Error
    && /^ACP_[A-Z_]+$/.test(error.message) ? error.message : 'ACP_NATIVE_TOOLS_PREFLIGHT_FAILED',
    modelRequests: 0, fixtureRequests: requests, lastFixtureError, permissionRequests,
    toolStates: [...tools.values()], advertisedTools, codeOutputShape,
    diagnostics: { permissionDenied: /Operation not permitted|Permission denied/.test(stderrSample) } }));
  process.exitCode = 1;
} finally {
  clearTimeout(deadline); controller.abort(); connection?.close();
  await stopNative().catch(() => {});
  fixtureServer?.closeAllConnections();
  await Promise.all([fixtureServer, deniedServer].filter(Boolean).map(server =>
    new Promise(resolve => server.close(() => resolve()))));
  await rm(stage, { recursive: true, force: true });
  await rm(path.join(evidenceRoot, 'other-project'), { recursive: true, force: true });
  await rm(hostFile, { force: true });
}
