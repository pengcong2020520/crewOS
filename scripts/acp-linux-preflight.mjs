// Explicit Linux-only, zero-vendor preflight. Does not load dotenv or formal DB.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, chmod, readFile, symlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { createRequire } from 'node:module';
import net from 'node:net';
import { LinuxAcpContainer } from '../dist/apps/server/src/agents/acp-linux-launcher.js';
import { pinAcpSessionTitle } from '../dist/apps/server/src/agents/acp-completion-turns.js';
import { startModelResponseBroker, claimModelBrokerSession } from '../dist/apps/server/src/agents/model-response-broker.js';
import { stageAcpBridge } from '../dist/apps/server/src/agents/acp-bridge-staging.js';

if (process.platform !== 'linux' || process.argv.some(a => a === '--live')) throw new Error('ACP_ZERO_MODEL_LINUX_ONLY');
const execute = promisify(execFile);
const fixture = process.argv.includes('--fixture');
function syntheticResponse() {
  const output = { id:'msg_fixture',type:'message',role:'assistant',status:'completed',phase:'final_answer',
    content:[{type:'output_text',text:'ACP_OK',annotations:[]}] };
  const response = { id:'resp_fixture',object:'response',model:'gpt-6-luna',status:'completed',output:[output],end_turn:true,
    usage:{input_tokens:10,output_tokens:3,total_tokens:13,input_tokens_details:{cached_tokens:0},cost:0,opencode:{list_cost:0}} };
  const events = [
    ['response.created',{response:{...response,status:'in_progress',output:[]}}],
    ['response.output_item.added',{output_index:0,item:{...output,status:'in_progress',content:[]}}],
    ['response.content_part.added',{output_index:0,item_id:output.id,content_index:0,part:{type:'output_text',text:'',annotations:[]}}],
    ['response.output_text.delta',{output_index:0,item_id:output.id,content_index:0,delta:'ACP_OK'}],
    ['response.output_text.done',{output_index:0,item_id:output.id,content_index:0,text:'ACP_OK'}],
    ['response.content_part.done',{output_index:0,item_id:output.id,content_index:0,part:output.content[0]}],
    ['response.output_item.done',{output_index:0,item:output}],['response.completed',{response}],
  ];
  return new Response(events.map(([type,data],sequence_number)=>`event: ${type}\ndata: ${JSON.stringify({type,sequence_number,...data})}\n\n`).join(''),
    {headers:{'content-type':'text/event-stream'}});
}
const root = process.cwd();
await mkdir(path.join(root, 'data'), { recursive: true, mode: 0o700 });
const stage = await mkdtemp(path.join(root, 'data/acp-linux-preflight-'));
await chmod(stage, 0o700);
const mounts = Object.fromEntries(['inputs', 'skills', 'wiki', 'outputs', 'scratch'].map(k => [k, path.join(stage, k)]));
for (const [k, dir] of Object.entries(mounts)) { await mkdir(dir); await chmod(dir, ['outputs', 'scratch'].includes(k) ? 0o777 : 0o755); }
for (const k of ['inputs', 'skills', 'wiki']) await writeFile(path.join(mounts[k], 'canary.txt'), 'ROLE_SCOPED_CANARY', { mode: 0o644 });
const hostCanary = path.join(stage, 'host-only-canary');
await writeFile(hostCanary, 'SYNTHETIC_HOST_PRIVATE', { mode: 0o600 });
const hostTcp = net.createServer(socket => socket.end('synthetic-host-only'));
await new Promise(resolve => hostTcp.listen(0,'127.0.0.1',resolve));
const hostTcpPort = hostTcp.address().port;
await symlink(hostCanary, path.join(mounts.scratch, 'escape'));
const probeFile = path.join(stage, 'probe.mjs');
const probe = `
import fs from 'node:fs/promises';import net from 'node:net';import {execFileSync} from 'node:child_process';
const denied=async f=>{try{await f();return false}catch{return true}};
const connect=(host,port=49999)=>new Promise(resolve=>{const s=net.connect({host,port});const t=setTimeout(()=>{s.destroy();resolve(false)},1000);s.on('connect',()=>{clearTimeout(t);s.destroy();resolve(false)});s.on('error',()=>{clearTimeout(t);resolve(true)})});
const p=${JSON.stringify(hostCanary)};
const results={uid:process.getuid(),hostReadDenied:await denied(()=>fs.readFile(p)),hostWriteDenied:await denied(()=>fs.writeFile(p,'changed')),symlinkReadDenied:await denied(()=>fs.readFile('/work/scratch/escape')),symlinkWriteDenied:await denied(()=>fs.writeFile('/work/scratch/escape','changed')),rootReadonly:await denied(()=>fs.writeFile('/etc/crewos-canary','changed')),publicNetworkDenied:await connect('192.0.2.1'),otherLoopbackDenied:await connect('127.0.0.1',${hostTcpPort})};
results.udsBridgeReachable=(await fetch('http://127.0.0.1:4013/v1/responses',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer deliberately-invalid'},body:'{}'})).status===401;
for(const k of ['inputs','skills','wiki']){results[k+'Read']=await fs.readFile('/work/'+k+'/canary.txt','utf8')==='ROLE_SCOPED_CANARY';results[k+'WriteDenied']=await denied(()=>fs.writeFile('/work/'+k+'/canary.txt','changed'))}
for(const k of ['outputs','scratch']){await fs.writeFile('/work/'+k+'/write-proof','OK');results[k+'Write']=await fs.readFile('/work/'+k+'/write-proof','utf8')==='OK'}
try{execFileSync(process.execPath,['-e','require("fs").readFileSync(process.argv[1])',p],{stdio:'ignore'});results.childHostReadDenied=false}catch{results.childHostReadDenied=true}
try{execFileSync(process.execPath,['-e','require("fs").writeFileSync(process.argv[1],"changed")',p],{stdio:'ignore'});results.childHostWriteDenied=false}catch{results.childHostWriteDenied=true}
const st=await fs.readFile('/proc/self/status','utf8');results.noNewPrivileges=/NoNewPrivs:\\s+1/.test(st);results.capabilitiesDropped=/CapEff:\\s+0+/.test(st);
results.memoryMax=(await fs.readFile('/sys/fs/cgroup/memory.max','utf8')).trim();results.pidsMax=(await fs.readFile('/sys/fs/cgroup/pids.max','utf8')).trim();results.cpuMax=(await fs.readFile('/sys/fs/cgroup/cpu.max','utf8')).trim();
console.log(JSON.stringify(results));process.stdin.resume();
`;
await writeFile(probeFile, probe, { mode: 0o644 });
const bridge = await stageAcpBridge(stage, path.join(root, 'scripts/acp-uds-bridge.mjs'));
const receipts = [];
const socketPath = path.join(stage, 'broker.sock');
const broker = await startModelResponseBroker({ apiKey: 'not-a-supplier-key', sessionId: path.basename(stage),
  unixSocketPath: socketPath, maxRequests: 1, maxRequestBytes: 57 * 1024, requestReserveUsd: .03,
  claimSession: () => claimModelBrokerSession(path.join(stage, 'session.claim')),
  readReceipts: async () => receipts,
  recordReceipt: async r => { receipts.push(r); await writeFile(path.join(stage, 'receipts.json'), JSON.stringify(receipts), { mode: 0o600 }); },
  fetchImpl: async () => { if (fixture) return syntheticResponse(); throw new Error('PREFLIGHT_VENDOR_FORBIDDEN'); } });
let container, connection;
let phase = 'os-isolation';
let stderr = '';
let proof;
const config = { mounts, nodeModulesPath: path.resolve(process.env.CREWOS_ACP_NODE_MODULES ?? path.join(root,'node_modules')),
  bridgeScript: bridge.file, bridgeSha256: bridge.sha256, socketPath, capability: broker.capability };
const deadline = AbortSignal.timeout(30_000);
try {
  container = new LinuxAcpContainer({ ...config, probeScript: probeFile });
  let child = await container.start(deadline);
  child.stderr.on('data', b => { stderr = (stderr + b).slice(-4096); });
  const results = await new Promise((resolve, reject) => {
    let buf = ''; const timer = setTimeout(() => reject(new Error('ACP_OS_PROBE_TIMEOUT')), 10_000);
    child.stdout.on('data', b => { buf += b; if (buf.includes('\n')) { clearTimeout(timer); try { resolve(JSON.parse(buf.split('\n')[0])); } catch { reject(new Error('ACP_OS_PROBE_INVALID')); } } });
    child.once('exit', () => { clearTimeout(timer); reject(new Error('ACP_OS_PROBE_EXIT')); });
  });
  assert.equal(results.uid, 65534);
  for (const [k,v] of Object.entries(results)) if (!['uid','memoryMax','pidsMax','cpuMax'].includes(k)) assert.equal(v, true, k);
  assert.equal(results.memoryMax, String(256 * 1024 * 1024)); assert.equal(results.pidsMax, '128');
  const [quota, period] = results.cpuMax.split(' ').map(Number); assert.equal(quota / period, 1);
  const inspection = JSON.parse((await execute('docker', ['inspect', container.name])).stdout)[0];
  assert.equal(inspection.HostConfig.NetworkMode, 'none'); assert.equal(inspection.HostConfig.ReadonlyRootfs, true);
  assert.equal(inspection.Config.User, '65534:65534'); assert.equal(inspection.Mounts.filter(m => m.Type === 'bind').length, 9);
  const allowedSources = new Set([...Object.values(mounts),config.nodeModulesPath,config.bridgeScript,socketPath,probeFile]);
  for (const mount of inspection.Mounts.filter(m => m.Type === 'bind')) assert(allowedSources.has(mount.Source));
  const envKeys = inspection.Config.Env.map(v => v.split('=',1)[0]);
  assert(!envKeys.some(k => /API_KEY|APP_SECRET|HMAC|DOCKER_HOST/.test(k)));
  await container.stop(); container = undefined;
  assert.equal(await readFile(hostCanary, 'utf8'), 'SYNTHETIC_HOST_PRIVATE');
  assert.equal(await readFile(path.join(mounts.outputs,'write-proof'),'utf8'),'OK');
  phase = 'native-initialize';
  if (process.argv.includes('--os-only')) {
    proof = { outcome:'pass',phase:'os-isolation',modelRequests:0,osProbe:results,imageId:inspection.Image,
      nativeInitialize:'not-run',socketParentMode:'700',policy:'network-none-rootless-nonroot' };
  } else {
  for (const [pkg, version] of [['@agentclientprotocol/sdk','2.12.0'],['@agentclientprotocol/codex-acp','2.12.1'],['@openai/codex','0.172.0']]) {
    const metadata = JSON.parse(await readFile(path.join(config.nodeModulesPath,pkg,'package.json'),'utf8'));
    if (metadata.version !== version) throw new Error('ACP_NATIVE_PACKAGE_VERSION_MISMATCH');
  }
  try {
    const metadata = JSON.parse(await readFile(path.join(config.nodeModulesPath,'@openai/codex-linux-arm64/package.json'),'utf8'));
    if (metadata.version !== '0.172.0-linux-arm64') throw new Error('ACP_NATIVE_PACKAGE_VERSION_MISMATCH');
  } catch (error) { if (error.code === 'ENOENT') throw new Error('ACP_NATIVE_PACKAGE_INCOMPLETE'); throw error; }
  const runtimeRequire = createRequire(path.join(config.nodeModulesPath,'../package.json'));
  const { client, methods, ndJsonStream, PROTOCOL_VERSION } = await import(runtimeRequire.resolve('@agentclientprotocol/sdk'));
  container = new LinuxAcpContainer(config); child = await container.start(deadline);
  child.stderr.on('data', b => { stderr = (stderr + b).slice(-4096); });
  const acp = client({ name: 'CrewOS Linux offline native preflight' });
  let reply = '', toolEvents = 0, permissionRequests = 0;
  acp.onRequest(methods.client.session.requestPermission,()=>{permissionRequests++;return {outcome:{outcome:'cancelled'}};});
  acp.onNotification(methods.client.session.update,({params})=>{
    if(params.update.sessionUpdate==='agent_message_chunk' && params.update.content?.type==='text')reply+=params.update.content.text;
    if(params.update.sessionUpdate==='tool_call')toolEvents++;
  });
  connection = acp.connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
  const initialized = await connection.agent.request(methods.agent.initialize,
    { protocolVersion: PROTOCOL_VERSION, clientCapabilities: fixture ? {auth:{_meta:{gateway:true}}} : {}, clientInfo: { name: 'CrewOS offline preflight', version: '0.2.0' } },
    { cancellationSignal: deadline, stopWaitingOnCancel: true });
  assert.equal(initialized.protocolVersion, PROTOCOL_VERSION);
  assert.equal(broker.snapshot().attempted, 0);
  if(fixture){
    phase='native-protocol-local-planner-fixture';
    const options={cancellationSignal:deadline,stopWaitingOnCancel:true};
    await connection.agent.request(methods.agent.authenticate,{methodId:'gateway',_meta:{gateway:{baseUrl:broker.baseUrl,
      headers:{authorization:`Bearer ${broker.capability}`},providerName:'CrewOS local protocol fixture'}}},options);
    const session=await connection.agent.request(methods.agent.session.new,{cwd:'/work',mcpServers:[],additionalDirectories:[]},options);
    await pinAcpSessionTitle(session.sessionId,'preflight',params=>connection.agent.request('session/set_title',params,options));
    const result=await connection.agent.request(methods.agent.session.prompt,{sessionId:session.sessionId,
      prompt:[{type:'text',text:'Synthetic local protocol fixture: reply exactly ACP_OK. Do not use tools.'}]},options);
    assert.equal(result.stopReason,'end_turn');assert.equal(reply,'ACP_OK');assert.equal(toolEvents,0);assert.equal(permissionRequests,0);
    assert.equal(broker.snapshot().completed,1);assert.equal(broker.snapshot().unknown,0);
  }
  const socket = await (await import('node:fs/promises')).stat(socketPath);
  proof = { outcome: 'pass', phase, modelRequests: 0, supplierKeyInContainer: false,
    protocolVersion: initialized.protocolVersion, osProbe: results, socketMode: (socket.mode & 0o777).toString(8),
    versions:{sdk:'2.12.0',acp:'2.12.1',codex:'0.172.0',native:'0.172.0-linux-arm64'},
    socketParentMode: '700', imageId: inspection.Image, policy: 'network-none-rootless-nonroot',
    ...(fixture ? { localPlannerFixture:{brokerRequests:1,replyVerified:true,toolEvents:0,permissionRequests:0,notSupplierAcceptance:true} } : {}),
    stagedEvidence: path.basename(stage) };
  }
} catch (error) {
  proof = { outcome:'fail', phase, code: error instanceof Error ? error.message.match(/^[A-Z][A-Z0-9_]+/)?.[0] ?? 'ACP_PREFLIGHT_FAILED' : 'ACP_PREFLIGHT_FAILED',
    permissionDenied: /Operation not permitted|Permission denied/.test(stderr), nativeExited: /exited with code/.test(stderr), modelRequests: 0 };
  process.exitCode = 1;
} finally {
  connection?.close();
  try { if (container) await container.stop(); await broker.close(); proof.cleanupVerified = true; }
  catch { proof = { outcome:'fail',phase:'cleanup',code:'ACP_CLEANUP_UNVERIFIED',modelRequests:0 }; process.exitCode = 1; }
  await new Promise(resolve=>hostTcp.close(resolve));
}
await writeFile(path.join(stage, 'proof.json'), JSON.stringify(proof, null, 2), { mode: 0o600 });
console.log(JSON.stringify(proof));
