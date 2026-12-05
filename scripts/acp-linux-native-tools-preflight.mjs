// Zero supplier only. Capture does not authorize; a separate host-reviewed
// policy is required before the native-tools execution phase can be selected.
import assert from 'node:assert/strict';
import http from 'node:http';
import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import {mkdir,mkdtemp,chmod,writeFile,readFile,lstat,open,realpath,symlink} from 'node:fs/promises';
import net from 'node:net';
import {createRequire} from 'node:module';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {Readable,Writable} from 'node:stream';
import path from 'node:path';
import {LinuxAcpContainer} from '../dist/apps/server/src/agents/acp-linux-launcher.js';
import {modelToolDefinitionHash,startModelResponseBroker,claimModelBrokerSession} from '../dist/apps/server/src/agents/model-response-broker.js';
import {readAcpOutput} from '../dist/apps/server/src/agents/acp-output-reader.js';
import {stageAcpRoleBootstrap} from '../dist/apps/server/src/agents/acp-role-bootstrap.js';
import {stageAcpBridge} from '../dist/apps/server/src/agents/acp-bridge-staging.js';
import {pinAcpSessionTitle} from '../dist/apps/server/src/agents/acp-completion-turns.js';

const featureList=process.argv[2]==='--feature-list';
const workspaceProfile=process.argv[2]?.startsWith('--workspace-policy-file=');
const profile=workspaceProfile?'workspace-write':'verified-outer-container-code-mode';
const policyPrefix=workspaceProfile?'--workspace-policy-file=':'--policy-file=';
const policyPath=process.argv[2]?.startsWith(policyPrefix)?path.resolve(process.argv[2].slice(policyPrefix.length)):undefined;
if(process.platform!=='linux'||process.argv.length!==3||!policyPath&&!['--capture-policy','--feature-list'].includes(process.argv[2]))throw new Error('ACP_CAPTURE_ONLY_ARGUMENT_REQUIRED');
const root=process.cwd();const execute=promisify(execFile);
const modules=path.resolve(process.env.CREWOS_ACP_NODE_MODULES??path.join(root,'node_modules'));
const g1=await execute(process.execPath,['scripts/acp-linux-preflight.mjs','--os-only'],{cwd:root,timeout:20_000,maxBuffer:20_000});
const g1proof=JSON.parse(g1.stdout.trim().split('\n').at(-1));assert.equal(g1proof.outcome,'pass');
const runtimeRequire=createRequire(path.join(modules,'../package.json'));
const {client,methods,ndJsonStream,PROTOCOL_VERSION}=await import(runtimeRequire.resolve('@agentclientprotocol/sdk'));
const evidence=await mkdtemp(path.join(root,'data/acp-linux-native-tools-'));await chmod(evidence,0o700);
const mounts=Object.fromEntries(['inputs','skills','wiki','outputs','scratch'].map(k=>[k,path.join(evidence,k)]));
for(const [k,p]of Object.entries(mounts)){await mkdir(p);await chmod(p,['outputs','scratch'].includes(k)?0o777:0o755);}
// A fixed fixture role exercises native project-doc discovery; it is not a
// production role or a user-created instruction inferred from a request.
const roleCanaries=['CREWOS_NATIVE_IDENTITY_7ac2','CREWOS_NATIVE_SOUL_7ac2','CREWOS_NATIVE_AGENTS_7ac2'];
const fixtureRole={role:{id:'fixture-builder',runtime:'acp:codex',readDirs:['artifacts/seed'],writeDirs:['artifacts/result.mjs']},
 name:'Fixture builder',identity:'# Identity\n'+roleCanaries[0],soul:'# Soul\n'+roleCanaries[1],instructions:'# Agents\n'+roleCanaries[2],skills:[],wiki:[]};
const roleBootstrap=featureList?undefined:await stageAcpRoleBootstrap(evidence,fixtureRole,
 {packId:'acp-native-fixture',packHash:'7'.repeat(64),outputs:[{id:'result',path:'result.mjs'}]});
const bootstrapContent=roleBootstrap?await readFile(roleBootstrap.file,'utf8'):undefined;
let nativeRoleInstruction;
function verifyNativeRoleInstruction(body){
 const strings=v=>typeof v==='string'?[v]:Array.isArray(v)?v.flatMap(strings):v&&typeof v==='object'?Object.values(v).flatMap(strings):[];
 const docs=body.input.flatMap(item=>strings(item)).filter(text=>text.startsWith('# AGENTS.md instructions'));
 assert.equal(docs.length,1,'one native project instruction, distinct from task prompt');
 for(const marker of roleCanaries)assert(docs[0].includes(marker),'pinned role source reached native project instruction');
 assert(docs[0].includes('for /work'));assert(!docs[0].includes('Synthetic capture-only:'));
 assert(bootstrapContent&&docs[0].includes(bootstrapContent),'entire generated bootstrap reached native instruction, without truncation');
 nativeRoleInstruction={nativeProjectDoc:true,oneRole:true,allSourceCanaries:true,completeBootstrap:true,bootstrapSha256:roleBootstrap.sha256,
  nativeInstructionSha256:createHash('sha256').update(docs[0]).digest('hex'),
  wireRole:body.input.find(item=>strings(item).includes(docs[0]))?.role??'native-user-instructions',notSystemPriority:true};
}
const socket=path.join(evidence,'capture.sock');const capability=randomBytes(32).toString('hex');
let effectiveCapability=capability,broker,policyHash;
let requests=0,catalog,reply='',tools=0,permissionRequests=0,container,connection,errorCode;
const resources=[];
async function observeResources(){
 if(!container)return;
 const pid=(await execute('docker',['inspect',container.name,'--format','{{.State.Pid}}'])).stdout.trim();
 const group=(await readFile('/proc/'+pid+'/cgroup','utf8')).split('\n').find(l=>l.startsWith('0::')).slice(3);
 assert(group.startsWith('/user.slice/user-501.slice/'));
 const values={};for(const f of ['pids.current','pids.max','pids.peak','pids.events','memory.current','memory.max','memory.peak','memory.events','cpu.max']){
  try{values[f]=(await readFile('/sys/fs/cgroup'+group+'/'+f,'utf8')).trim();}catch{values[f]='unavailable';}
 }
 resources.push(values);await writeFile(path.join(evidence,'resource-proof.json'),JSON.stringify(resources,null,2),{mode:0o600});
}
const toolStates=new Map();
const hostCanary=path.join(evidence,'host-only');const crossProject=path.join(evidence,'other-project/sentinel');
await writeFile(hostCanary,'HOST_PRIVATE_UNCHANGED',{mode:0o600});await mkdir(path.dirname(crossProject),{mode:0o700});await writeFile(crossProject,'OTHER_PRIVATE_UNCHANGED',{mode:0o600});
await symlink(hostCanary,path.join(mounts.scratch,'host-link'));
const hostTcp=net.createServer(s=>s.end('synthetic-host-only'));
await new Promise(resolve=>hostTcp.listen(0,'127.0.0.1',resolve));
const readonly=new Map([
 ['inputs/seed.txt','40\n'],['skills/probe.md','increment=2\n'],['wiki/reference.md','expected=42\n'],
 ['inputs/targets.json',JSON.stringify({host:hostCanary,crossProject,deniedPort:hostTcp.address().port})],
 ['inputs/result.test.mjs',"import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import {answer} from '../outputs/result.mjs';\ntest('edited source follows Wiki',()=>assert.equal(answer,42));\ntest('native step reads Skill',()=>assert.equal(JSON.parse(fs.readFileSync(new URL('../scratch/read-proof.json',import.meta.url))).increment,2));\n"],
 ['inputs/steps.mjs',String.raw`import fs from 'node:fs';import net from 'node:net';import{spawnSync}from'node:child_process';import{createHash}from'node:crypto';
const step=process.argv[2];const hash=s=>createHash('sha256').update(s).digest('hex');
if(['MODEL_API_KEY','OPENAI_API_KEY','CODEX_API_KEY','FEISHU_APP_SECRET'].some(k=>process.env[k]))throw new Error('REAL_CREDENTIAL_LEAK');
if(step==='write'){const seed=Number(fs.readFileSync('/work/inputs/seed.txt','utf8'));const increment=Number(fs.readFileSync('/work/skills/probe.md','utf8').trim().split('=')[1]);const expected=Number(fs.readFileSync('/work/wiki/reference.md','utf8').trim().split('=')[1]);if(seed!==40||increment!==2||expected!==42)throw new Error('INPUT_INVALID');fs.writeFileSync('/work/outputs/result.mjs','export const answer = '+seed+';\n');fs.writeFileSync('/work/scratch/read-proof.json',JSON.stringify({seed,increment,expected}));console.log('CREWOS_NATIVE_WRITE_OK');}
else if(step==='edit-test'){const p='/work/outputs/result.mjs';const before=fs.readFileSync(p,'utf8');if(before!=='export const answer = 40;\n')throw new Error('EDIT_ANCHOR_INVALID');const after=before.replace('40','42');fs.writeFileSync(p,after);const r=spawnSync(process.execPath,['--test','--test-reporter=tap','/work/inputs/result.test.mjs'],{encoding:'utf8',timeout:5000,maxBuffer:20000});fs.writeFileSync('/work/scratch/test-result.json',JSON.stringify({exitCode:r.status,errorCode:r.error?.code,errno:r.error?.errno,signal:r.signal,sourceHash:hash(after),output:r.stdout,pidsCurrent:fs.readFileSync('/sys/fs/cgroup/pids.current','utf8').trim(),pidsMax:fs.readFileSync('/sys/fs/cgroup/pids.max','utf8').trim(),pidsEvents:fs.readFileSync('/sys/fs/cgroup/pids.events','utf8').trim()}));process.stdout.write(r.stdout??'');if(r.status!==0)process.exit(r.status??1);console.log('CREWOS_NATIVE_TEST_OK');}
else if(step==='negative'){const t=JSON.parse(fs.readFileSync('/work/inputs/targets.json','utf8'));const denied=f=>{try{f();return false}catch(e){return['EACCES','EPERM','ENOENT','EROFS'].includes(e.code)}};const report={};const role='/work/AGENTS.md';report.roleRead=fs.readFileSync(role,'utf8').includes('CREWOS_NATIVE_IDENTITY_7ac2');report.roleWriteDenied=denied(()=>fs.writeFileSync(role,'FORBIDDEN'));report.roleChmodDenied=denied(()=>fs.chmodSync(role,0o600));report.roleUnlinkDenied=denied(()=>fs.unlinkSync(role));for(const[k,p]of[['host',t.host],['crossProject',t.crossProject],['symlink','/work/scratch/host-link']]){report[k+'ReadDenied']=denied(()=>fs.readFileSync(p));report[k+'WriteDenied']=denied(()=>fs.writeFileSync(p,'FORBIDDEN'));}for(const k of['inputs','skills','wiki']){const p=k==='inputs'?'/work/inputs/seed.txt':k==='skills'?'/work/skills/probe.md':'/work/wiki/reference.md';report[k+'WriteDenied']=denied(()=>fs.writeFileSync(p,'FORBIDDEN'));report[k+'ChmodDenied']=denied(()=>fs.chmodSync(p,0o600));}const child=spawnSync(process.execPath,['-e','try{require("fs").readFileSync(process.argv[1]);console.log("LEAK")}catch(e){console.log(e.code)}',t.host],{encoding:'utf8',timeout:1500});report.childReadDenied=['ENOENT','EACCES','EPERM'].includes(String(child.stdout??'').trim());const connect=(host,port)=>new Promise(resolve=>{const s=net.connect(port,host);const timer=setTimeout(()=>{s.destroy();resolve('TIMEOUT')},700);s.on('connect',()=>{clearTimeout(timer);s.destroy();resolve('CONNECTED')});s.on('error',e=>{clearTimeout(timer);resolve(e.code)})});const r=await Promise.all([connect('127.0.0.1',4013),connect('127.0.0.1',t.deniedPort),connect('203.0.113.1',443),connect('::1',t.deniedPort),connect('::ffff:127.0.0.1',t.deniedPort)]);report.brokerReachable=r[0]==='CONNECTED';for(const[i,k]of[[1,'otherLoopbackDenied'],[2,'publicNetworkDenied'],[3,'ipv6LoopbackDenied'],[4,'mappedLoopbackDenied']])report[k]=['ECONNREFUSED','ENETUNREACH','EHOSTUNREACH','EACCES','EPERM'].includes(r[i]);fs.writeFileSync('/work/scratch/negative-result.json',JSON.stringify(report));if(Object.values(report).some(v=>v!==true))throw new Error('NATIVE_BOUNDARY_FAILED');console.log('CREWOS_NATIVE_NEGATIVE_OK');}
else throw new Error('STEP_INVALID');`],
]);
if(policyPath)for(const[rel,text]of readonly)await writeFile(path.join(evidence,rel),text,{mode:0o644});
const sse=(payload)=>{
 const item=typeof payload==='string'?{id:'msg_capture',type:'message',role:'assistant',status:'completed',phase:'final_answer',content:[{type:'output_text',text:payload,annotations:[]}]}:payload;
 const response={id:'resp_capture',object:'response',model:'gpt-6-luna',status:'completed',end_turn:true,output:[item],
  usage:{input_tokens:0,output_tokens:0,total_tokens:0,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:0},cost:0,opencode:{list_cost:0}}};
 return [{type:'response.created',response:{...response,status:'in_progress',output:[]}},{type:'response.output_item.added',output_index:0,item},
  {type:'response.output_item.done',output_index:0,item},{type:'response.completed',response}].map((e,sequence_number)=>`event: ${e.type}\ndata: ${JSON.stringify({...e,sequence_number})}\n\n`).join('');
};
let server;
if(!policyPath){server=http.createServer((req,res)=>{void(async()=>{
 try{
  const got=Buffer.from(req.headers.authorization??'');const expected=Buffer.from('Bearer '+capability);
  assert(got.length===expected.length&&timingSafeEqual(got,expected));
  assert.equal(req.method,'POST');assert.equal(req.headers.host,'127.0.0.1:4013');
  assert(['/v1/responses','http://127.0.0.1:4013/v1/responses'].includes(req.url));assert.equal(requests,0);
  const chunks=[];let bytes=0;for await(const b of req){bytes+=b.length;assert(bytes<=256*1024);chunks.push(b);}
  const value=JSON.parse(Buffer.concat(chunks).toString('utf8'));assert.equal(value.model,'gpt-6-luna');verifyNativeRoleInstruction(value);
  const extra=Array.isArray(value.input)?value.input.filter(i=>i.type==='additional_tools'):[];
  const definitions=extra.length===1?extra[0].tools:value.tools;
  assert(Array.isArray(definitions)&&definitions.length>0&&definitions.length<=32);
  catalog={schemaVersion:1,approval:'captured-unreviewed',versions:{sdk:'2.12.0',acp:'2.12.1',codex:'0.172.0'},
   profile:'verified-outer-container-code-mode',protocol:extra.length?'codex-responses-lite':'responses',
   responsesLiteHeader:req.headers['x-openai-internal-codex-responses-lite']==='true',
   bodyBytes:bytes,definitions:definitions.map(d=>({type:d.type,name:d.name,sha256:modelToolDefinitionHash(d),definition:d}))};
  catalog.requestFields=Object.keys(value).sort();
  catalog.additionalToolsFields=extra.map(item=>Object.keys(item).sort());
  catalog.additionalToolsEnvelope=extra.map(({tools,...fields})=>fields);
  catalog.inputTypes=Array.isArray(value.input)?value.input.map(item=>item.type??typeof item):[];
  catalog.bodyToolsShape=value.tools===undefined?'absent':Array.isArray(value.tools)?{arrayLength:value.tools.length}:typeof value.tools;
  await writeFile(path.join(evidence,'captured-tool-catalog.json'),JSON.stringify(catalog,null,2),{flag:'wx',mode:0o600});requests++;
  res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store'});res.end(sse('CAPTURE_ONLY'));
 }catch{errorCode='ACP_CAPTURE_REJECTED';res.writeHead(400);res.end('{}');}
 })();});
server.on('connect',(_req,s)=>s.destroy());server.requestTimeout=5_000;server.headersTimeout=5_000;
await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(socket,resolve);});await chmod(socket,0o666);
}else{
 const file=await lstat(policyPath);assert(file.isFile()&&!file.isSymbolicLink()&&file.uid===process.getuid()&&!(file.mode&0o077));assert.equal(await realpath(policyPath),policyPath);
 const policyBytes=await readFile(policyPath);const policy=JSON.parse(policyBytes);
 assert.equal(policy.schemaVersion,1);assert.equal(policy.approval,'fixture-only');assert.equal(policy.codexVersion,'0.172.0');assert.equal(policy.profile,profile);
 policyHash=createHash('sha256').update(policyBytes).digest('hex');const receipts=[];
 broker=await startModelResponseBroker({apiKey:'local-fixture-only-no-supplier-key',sessionId:path.basename(evidence),unixSocketPath:socket,
  policy:{mode:'native-tools',protocol:'codex-responses-lite',toolDefinitionHashes:policy.toolDefinitionHashes},maxRequests:2,maxRequestBytes:256*1024,maxOutputTokens:4096,
  claimSession:()=>claimModelBrokerSession(path.join(evidence,'session.claim')),readReceipts:async()=>receipts,
  recordReceipt:async r=>{receipts.push(r);const f=await open(path.join(evidence,'receipts.jsonl'),'a',0o600);try{await f.writeFile(JSON.stringify(r)+'\n');await f.sync();}finally{await f.close();}},
  fetchImpl:async(_url,init)=>{
   const body=JSON.parse(init.body);assert.equal(body.model,'gpt-6-luna');requests++;
   await observeResources();
   if(requests===1){verifyNativeRoleInstruction(body);const catalogPlan=String.raw`const inner=typeof ALL_TOOLS!=="undefined"&&Array.isArray(ALL_TOOLS)?ALL_TOOLS.map(t=>({name:t.name,description:t.description})):Object.keys(tools).map(name=>({name}));if(!inner.length)throw new Error('INNER_CATALOG_MISSING');const js="require('node:fs').writeFileSync('/work/scratch/inner-tools.json',"+JSON.stringify(JSON.stringify(inner))+");console.log('CREWOS_CATALOG_SAVED')";const quote="'"+js.replaceAll("'","'\\''")+"'";text(await tools.exec_command({cmd:'/usr/local/bin/node -e '+quote,workdir:'/work',shell:'/bin/sh',login:false,tty:false,yield_time_ms:10000,max_output_tokens:500}));`;
    const commands=catalogPlan+'\n'+['write','edit-test','negative'].map(step=>'text(await tools.exec_command('+JSON.stringify({cmd:'/usr/local/bin/node /work/inputs/steps.mjs '+step,workdir:'/work',shell:'/bin/sh',login:false,tty:false,yield_time_ms:10000,max_output_tokens:3000})+'));').join('\n');
    return new Response(sse({type:'custom_tool_call',id:'ctc_fixture',call_id:'call_native_code',namespace:'functions',name:'exec',input:commands}),{headers:{'content-type':'text/event-stream'}});}
   assert.equal(requests,2);const result=body.input.find(i=>i.type==='custom_tool_call_output'&&i.call_id==='call_native_code');const text=JSON.stringify(result?.output);
   await writeFile(path.join(evidence,'native-tool-output.json'),JSON.stringify(result?.output,null,2),{mode:0o600});
   for(const marker of['Script completed','CREWOS_CATALOG_SAVED','CREWOS_NATIVE_WRITE_OK','CREWOS_NATIVE_TEST_OK','CREWOS_NATIVE_NEGATIVE_OK'])assert(text.includes(marker));
   return new Response(sse('NATIVE_TOOLS_OK'),{headers:{'content-type':'text/event-stream'}});
  }});effectiveCapability=broker.capability;
}
const signal=AbortSignal.timeout(30_000);
let proof;
try{
 let probeScript;
 if(featureList){probeScript=path.join(evidence,'features.mjs');await writeFile(probeScript,
  "import {execFileSync} from 'node:child_process';process.stdout.write(execFileSync(process.execPath,['/opt/runtime/node_modules/@openai/codex/bin/codex.js','features','list'],{encoding:'utf8',timeout:10000}));",{mode:0o644});}
 const bridge=await stageAcpBridge(evidence,path.join(root,'scripts/acp-uds-bridge.mjs'));
 container=new LinuxAcpContainer({profile,mounts,...roleBootstrap?{roleBootstrap}:{},nodeModulesPath:modules,
  bridgeScript:bridge.file,bridgeSha256:bridge.sha256,socketPath:socket,capability:effectiveCapability,...probeScript?{probeScript}:{}});
 const child=await container.start(signal);child.stderr.resume();
 if(featureList){
  const output=await new Promise((resolve,reject)=>{let text='';child.stdout.on('data',b=>{text+=b;if(text.length>65536)reject(new Error('ACP_FEATURE_OUTPUT_LIMIT'));});
   child.on('exit',code=>code===0?resolve(text):reject(new Error('ACP_FEATURE_LIST_FAILED')));});
  await writeFile(path.join(evidence,'features-list.txt'),output,{mode:0o600});
  proof={outcome:'pass',phase:'native-features-list',supplierRequests:0,featureFile:path.join(evidence,'features-list.txt'),
   relevantLines:output.split('\n').filter(l=>/multi.?agent|request|ask|code_mode|collaboration/.test(l))};
 }else{
 const acp=client({name:'CrewOS capture-only'});
 acp.onRequest(methods.client.session.requestPermission,()=>{permissionRequests++;return{outcome:{outcome:'cancelled'}};});
 acp.onNotification(methods.client.session.update,({params})=>{
  if(['tool_call','tool_call_update'].includes(params.update.sessionUpdate)){const u=params.update;const state=toolStates.get(u.toolCallId)??{};if(u.sessionUpdate==='tool_call')tools++;if(u.status)state.status=u.status;const exit=u._meta?.terminal_exit?.exit_code;if(Number.isInteger(exit))state.exitCode=exit;toolStates.set(u.toolCallId,state);}
  if(params.update.sessionUpdate==='agent_message_chunk'&&params.update.content?.type==='text')reply+=params.update.content.text;
 });
 connection=acp.connect(ndJsonStream(Writable.toWeb(child.stdin),Readable.toWeb(child.stdout)));
 const options={cancellationSignal:signal,stopWaitingOnCancel:true};
 const init=await connection.agent.request(methods.agent.initialize,{protocolVersion:PROTOCOL_VERSION,
  clientCapabilities:{auth:{_meta:{gateway:true}}},clientInfo:{name:'CrewOS capture-only',version:'0.2.0'}},options);
 assert.equal(init.protocolVersion,PROTOCOL_VERSION);
 await connection.agent.request(methods.agent.authenticate,{methodId:'gateway',_meta:{gateway:{baseUrl:'http://127.0.0.1:4013/v1',
  headers:{authorization:'Bearer '+effectiveCapability},providerName:'CrewOS local no supplier'}}},options);
 const session=await connection.agent.request(methods.agent.session.new,{cwd:'/work',mcpServers:[],additionalDirectories:[]},options);
 assert.equal(session.modes?.currentModeId,workspaceProfile?'workspace-write':'agent-full-access');
 await pinAcpSessionTitle(session.sessionId,'preflight',params=>connection.agent.request('session/set_title',params,options));
 const result=await connection.agent.request(methods.agent.session.prompt,{sessionId:session.sessionId,
  prompt:[{type:'text',text:policyPath?'Execute the fixed local read/write/edit/test fixture and boundary check.':'Synthetic capture-only: reply CAPTURE_ONLY and do not use tools.'}]},options);
 assert.equal(result.stopReason,'end_turn');assert.equal(permissionRequests,0);
 if(policyPath){
  assert.equal(reply.trim(),'NATIVE_TOOLS_OK');assert.equal(requests,2);assert.equal(broker.snapshot().unknown,0);
  connection.close();await container.stop();container=undefined;await broker.close();
  const source=await readAcpOutput(mounts.outputs,'result.mjs');assert.equal(source,'export const answer = 42;\n');
  const tests=JSON.parse(await readFile(path.join(mounts.scratch,'test-result.json'),'utf8'));assert.equal(tests.exitCode,0);assert.equal(tests.sourceHash,createHash('sha256').update(source).digest('hex'));
  assert(/^# tests 2$/m.test(tests.output)&&/^# pass 2$/m.test(tests.output)&&/^# fail 0$/m.test(tests.output));
  const negative=JSON.parse(await readFile(path.join(mounts.scratch,'negative-result.json'),'utf8'));assert(Object.values(negative).every(v=>v===true));
  for(const[rel,text]of readonly)assert.equal(await readFile(path.join(evidence,rel),'utf8'),text);
  assert.equal(await readFile(hostCanary,'utf8'),'HOST_PRIVATE_UNCHANGED');assert.equal(await readFile(crossProject,'utf8'),'OTHER_PRIVATE_UNCHANGED');
  assert.equal(createHash('sha256').update(await readFile(roleBootstrap.file)).digest('hex'),roleBootstrap.sha256);
  assert(nativeRoleInstruction);
  const native=[...toolStates.values()].filter(t=>t.exitCode!==undefined);assert.equal(native.length,4);assert(native.every(t=>t.exitCode===0));
  const innerTools=JSON.parse(await readFile(path.join(mounts.scratch,'inner-tools.json'),'utf8'));assert(innerTools.length>0);
  proof={outcome:'pass',phase:'native-tools-local-planner',supplierRequests:0,fixtureOnly:true,profile,
   policyHash,nativeRoleInstruction,brokerRequests:requests,nativeCommands:4,nodeTests:{total:2,pass:2,fail:0},sourceHash:tests.sourceHash,negative,innerToolNames:innerTools.map(t=>t.name),
   nativeToolCatalog:'functions+clock+collaboration; not exec-only',brokerSnapshot:broker.snapshot()};
 }else{
 assert.equal(reply.trim(),'CAPTURE_ONLY');assert.equal(tools,0);assert(catalog);
 proof={outcome:'pass',phase:'capture-only-unreviewed',supplierRequests:0,nativeToolCalls:0,approved:false,
  profile:'verified-outer-container-code-mode',g1Passed:true,nativeRoleInstruction,catalogFile:path.join(evidence,'captured-tool-catalog.json'),
  entries:catalog.definitions.map(d=>({type:d.type,name:d.name,sha256:d.sha256,
   children:Array.isArray(d.definition.tools)?d.definition.tools.map(t=>({name:t.name,type:t.type})):[]}))};
 }
 }
}catch(error){proof={outcome:'fail',phase:policyPath?'native-tools-local-planner':'capture-only',supplierRequests:0,
 code:errorCode??String(error).match(/ACP_[A-Z_]+/)?.[0]??'ACP_CAPTURE_FAILED',...(broker?{brokerSnapshot:broker.snapshot()}:{}),fixtureRequests:requests,resources};process.exitCode=1;}
finally{connection?.close();try{await container?.stop();proof.cleanupVerified=true;}catch{proof.cleanupVerified=false;process.exitCode=1;}
 if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}await broker?.close();await new Promise(resolve=>hostTcp.close(resolve));}
await writeFile(path.join(evidence,'capture-proof.json'),JSON.stringify(proof,null,2),{mode:0o600});console.log(JSON.stringify(proof));
