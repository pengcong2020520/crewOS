import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { modelBrokerUsageTotals, modelToolDefinitionHash, nativeRequestLimitReached, resolveNativeRequestLimit, startModelResponseBroker, type ModelBrokerReceipt, type ModelBrokerPolicy } from '../apps/server/src/agents/model-response-broker.js';
import { publicFailureSummary } from '../apps/server/src/gateway/public-error.js';
import { linuxAcpArguments, stopAcpResources } from '../apps/server/src/agents/acp-linux-launcher.js';

const tool = { type: 'function', name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } };
const body = (extra = {}) => ({ model: 'gpt-6-luna', input: 'synthetic', tools: [tool], ...extra });
const usage = () => new Response(JSON.stringify({ status: 'completed', usage: { input_tokens: 10, output_tokens: 2,
  input_tokens_details:{cached_tokens:0},cost: 0, opencode: { list_cost: .00001 } } }), { headers: { 'content-type': 'application/json' } });

async function setup(policy: ModelBrokerPolicy = { mode: 'echo' }, extra = {}) {
  const receipts: ModelBrokerReceipt[] = []; const forwarded: Record<string, unknown>[] = [];
  const broker = await startModelResponseBroker({ apiKey: 'supplier-key-parent-only', sessionId: 'synthetic-test', policy,
    claimSession: async () => {}, readReceipts: async () => receipts,
    recordReceipt: async r => { receipts.push(r); },
    fetchImpl: async (_url, init) => { forwarded.push(JSON.parse(String(init?.body))); return usage(); }, ...extra });
  const request = (payload: unknown) => fetch(broker.baseUrl + '/responses', { method: 'POST',
    headers: { authorization: `Bearer ${broker.capability}`, 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  return { broker, receipts, forwarded, request };
}

test('echo remains one request/tool_choice none; native reviewed schema enables bounded repeat without duplicate charge', async () => {
  const a = await setup();
  try { assert.equal((await a.request(body())).status, 200); assert.equal(a.forwarded[0]!.tool_choice, 'none');
    assert.equal((await a.request(body())).status, 409); assert.equal(a.broker.snapshot().costUsd, .00001); }
  finally { await a.broker.close(); }
  const b = await setup({ mode: 'native-tools', toolDefinitionHashes: [modelToolDefinitionHash(tool)] }, {maxRequests:3});
  try { for (let i = 0; i < 3; i++) assert.equal((await b.request(body())).status, 200);
    assert.equal((await b.request(body())).status, 409); assert.equal(b.forwarded[0]!.tool_choice, 'auto');
    assert.equal(b.receipts.filter(r => r.status === 'completed').length, 3); assert.equal(b.broker.snapshot().unknown, 0); }
  finally { await b.broker.close(); }

});

test('native default admits 24 accounted requests, blocks the 25th and rejects a host cap above the protocol ceiling', async () => {
  const policy = { mode:'native-tools' as const, toolDefinitionHashes:[modelToolDefinitionHash(tool)] };
  const a = await setup(policy);
  try {
    for(let i=0;i<24;i++) assert.equal((await a.request(body())).status,200);
    const rejected = await a.request(body()); assert.equal(rejected.status,409);
    assert.equal((await rejected.json()).error.code,'ACP_BROKER_REQUEST_LIMIT');
    assert.equal(a.forwarded.length,24); assert.equal(a.receipts.filter(r=>r.status==='completed').length,24);
    assert.equal(a.broker.snapshot().unknown,0); assert(Math.abs(a.broker.snapshot().costUsd-24*.00001)<1e-12);
    assert(nativeRequestLimitReached(a.broker.snapshot(),resolveNativeRequestLimit()));
  } finally { await a.broker.close(); }
  let claimed=false;
  await assert.rejects(setup(policy,{maxRequests:25,claimSession:async()=>{claimed=true;}}),/CONFIG_INVALID/);
  assert.equal(claimed,false,'Invalid host limits cannot claim an attempt or call the supplier');
  await assert.rejects(setup({mode:'echo'},{maxRequests:2}),/CONFIG_INVALID/);
});

test('node rounds only tighten the host and request-limit diagnostics require the exact broker reason and reached count', async () => {
  assert.equal(resolveNativeRequestLimit(),24);
  assert.equal(resolveNativeRequestLimit(24,5),5);
  assert.equal(resolveNativeRequestLimit(3,24),3);
  for(const n of [0,-1,25,1.5,NaN,Infinity]) {
    assert.throws(()=>resolveNativeRequestLimit(n,1),/CONFIG_INVALID/);
    assert.throws(()=>resolveNativeRequestLimit(24,n),/CONFIG_INVALID/);
  }
  const policy={mode:'native-tools' as const,toolDefinitionHashes:[modelToolDefinitionHash(tool)]};
  const a=await setup(policy,{maxRequests:resolveNativeRequestLimit(24,1)});
  try { assert.equal((await a.request(body())).status,200);assert.equal((await a.request(body())).status,409);
    assert(nativeRequestLimitReached(a.broker.snapshot(),1));assert.equal(a.forwarded.length,1); }
  finally {await a.broker.close();}
  for(const snapshot of [{attempted:24},{attempted:24,lastRejection:'ACP_BROKER_ATTEMPT_BLOCKED'},
    {attempted:23,lastRejection:'ACP_BROKER_REQUEST_LIMIT'}]) assert.equal(nativeRequestLimitReached(snapshot,24),false);
  for(const code of ['ACP_REQUEST_LIMIT','GATEWAY_REQUEST_LIMIT']) {
    assert.equal(publicFailureSummary(code),`${code}: 已达本次执行轮数上限，费用记录保留`);
  }
  assert.equal(publicFailureSummary('ACP_BROKER_ATTEMPT_BLOCKED'),'WORKFLOW_FAILED: 处理未完成');
});

test('a reached request count does not relabel a simultaneous budget or unknown-bill seal as a round limit',async()=>{
  const policy={mode:'native-tools' as const,toolDefinitionHashes:[modelToolDefinitionHash(tool)]};
  for(const unknown of [false,true]) {
    const a=await setup(policy,{maxRequests:1,budgetUsd:.04,fetchImpl:async()=>unknown?new Response('{}'):
      new Response(JSON.stringify({status:'completed',usage:{input_tokens:10,output_tokens:2,
        input_tokens_details:{cached_tokens:0},opencode:{list_cost:.01}}}))});
    try {assert.equal((await a.request(body())).status,unknown?502:200);
      assert.equal((await a.request(body())).status,409);assert.equal(a.broker.snapshot().attempted,1);
      assert.equal(a.broker.snapshot().lastRejection,'ACP_BROKER_ATTEMPT_BLOCKED');
      assert.equal(nativeRequestLimitReached(a.broker.snapshot(),1),false);
      assert.equal(a.broker.snapshot().unknown,unknown?1:0);
    } finally {await a.broker.close();}
  }
});

test('native policy rejects tool schema drift/provider tools/remote input/foreign fields before supplier', async () => {
  const a = await setup({ mode: 'native-tools', toolDefinitionHashes: [modelToolDefinitionHash(tool)] });
  try {
    for (const payload of [body({ tools: [{ ...tool, name: 'exec' }] }), body({ tools: [{ type: 'web_search' }] }),
      body({ input: [{ type: 'input_file', file_url: 'https://example.test/file' }] }),
      body({input:[{type:'tool_search_output',tools:[tool]}]}),body({input:[{type:'mcp_call',name:'remote'}]}),
      body({ previous_response_id: 'foreign' })]) {
      assert.equal((await a.request(payload)).status, 400);
    }
    assert.equal(a.forwarded.length, 0); assert.equal(a.broker.snapshot().attempted, 0);
  } finally { await a.broker.close(); }
});

test('missing vendor usage is unknown and seals campaign; zero balance does not erase list_cost', async () => {
  const a = await setup({ mode: 'echo' }, { fetchImpl: async () => new Response('{}') });
  try { assert.equal((await a.request(body())).status, 502); assert.equal(a.broker.snapshot().unknown, 1);
    assert.equal(a.receipts.at(-1)?.status, 'unknown'); assert.equal((await a.request(body())).status, 409); }
  finally { await a.broker.close(); }
  const b = await setup({ mode: 'echo' }, { fetchImpl: async () => new Response(JSON.stringify({
    usage: { input_tokens: 10, output_tokens: 1, cost: 0 } })) });
  try { assert.equal((await b.request(body())).status, 502); assert.equal(b.broker.snapshot().unknown, 1); }
  finally { await b.broker.close(); }
  const c = await setup({ mode:'echo' },{ fetchImpl:async()=>new Response(JSON.stringify({usage:{input_tokens:10,output_tokens:1,
    cost:0,opencode:{list_cost:.0002}}})) });
  try { assert.equal((await c.request(body())).status,502);assert.equal(c.broker.snapshot().unknown,1);
    assert.equal(c.broker.snapshot().costUsd,.0002);assert.equal(c.receipts.at(-1)?.costUsd,.0002); }
  finally { await c.broker.close(); }
});

test('real local broker persists complete rejected-response bills, withholds their bodies and seals further forwarding', async () => {
  for(const failure of ['incomplete','limit-breach']){
    let calls=0;
    const a=await setup({mode:'native-tools',toolDefinitionHashes:[modelToolDefinitionHash(tool)]},{maxRequests:3,maxOutputTokens:4096,
      fetchImpl:async()=>{calls++;return new Response(JSON.stringify({status:calls===1?'completed':failure==='incomplete'?'incomplete':'completed',
        output:calls===1?[]:[{type:'function_call',name:'write',arguments:'PARTIAL_BODY_MUST_NOT_FORWARD'}],
        usage:{input_tokens:calls===1?150:100,output_tokens:calls===1?30:failure==='incomplete'?2048:4097,
          input_tokens_details:{cached_tokens:calls===1?10:50},opencode:{list_cost:calls===1?.0002:.0003}}}),{headers:{'content-type':'application/json'}});}});
    try{
      assert.equal((await a.request(body())).status,200);
      const rejected=await a.request(body());assert.equal(rejected.status,502);assert(!(await rejected.text()).includes('PARTIAL_BODY_MUST_NOT_FORWARD'));
      const last=a.receipts.at(-1)!;assert.equal(last.status,'completed');assert.equal(last.usageComplete,true);assert.equal(last.costUsd,.0003);
      assert.equal(last.errorCode,failure==='incomplete'?'ACP_BROKER_VENDOR_INCOMPLETE':'ACP_BROKER_VENDOR_LIMIT_BREACH');
      assert.equal(a.broker.snapshot().attempted,2);assert.equal(a.broker.snapshot().completed,2);assert.equal(a.broker.snapshot().unknown,0);
      assert.equal(a.broker.snapshot().costUsd,.0005);assert.equal((await a.request(body())).status,409);assert.equal(calls,2);
    }finally{await a.broker.close();}
  }
});

test('F2 audit at the real 4096 output cap settles a non-complete vendor response without publishing it', async () => {
  // Set CREWOS_F2_AUDIT_PROMPT_FILE to the private P-0023 prompt for the local redline run.
  // CI uses a synthetic input and never commits the live project text.
  const prompt = process.env.CREWOS_F2_AUDIT_PROMPT_FILE
    ? await readFile(process.env.CREWOS_F2_AUDIT_PROMPT_FILE, 'utf8') : 'synthetic independent audit input';
  const forwarded: Record<string, unknown>[] = [];
  const a = await setup({ mode: 'native-tools', toolDefinitionHashes: [modelToolDefinitionHash(tool)] }, {
    maxRequests: 3, maxRequestBytes: 256 * 1024, maxOutputTokens: 4096, budgetUsd: .3,
    fetchImpl: async (_url: unknown, init?: RequestInit) => { forwarded.push(JSON.parse(String(init?.body))); return new Response(JSON.stringify({ status: 'incomplete',
      output: [{ type: 'function_call', name: 'write', arguments: 'VERDICT: PASS\nPARTIAL_AUDIT_NOT_FORWARDED' }],
      usage: { input_tokens: 20510, output_tokens: 4096, input_tokens_details: { cached_tokens: 19334 },
        opencode: { list_cost: .00238827 } } }), { headers: { 'content-type': 'application/json' } }); },
  });
  try {
    const rejected = await a.request(body({ input: prompt, max_output_tokens: 4096 }));
    assert.equal(rejected.status, 502, await rejected.clone().text());
    assert.equal(forwarded[0]!.input, prompt);
    assert.equal(forwarded[0]!.max_output_tokens, 4096);
    assert.doesNotMatch(await rejected.text(), /PARTIAL_AUDIT_NOT_FORWARDED/);
    assert.equal(a.receipts.at(-1)?.errorCode, 'ACP_BROKER_VENDOR_INCOMPLETE');
    assert.equal(a.receipts.at(-1)?.outputTokens, 4096);
    assert.equal(a.receipts.at(-1)?.costUsd, .00238827);
    assert.equal(a.broker.snapshot().unknown, 0);
    assert.equal((await a.request(body({ input: prompt }))).status, 409);
    assert.equal(forwarded.length, 1);
    assert.equal(a.broker.snapshot().costUsd, .00238827);
  } finally { await a.broker.close(); }
});

test('UDS broker accepts only capability and fixed local host; mount plan contains no host credentials/socket', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'crewos-acp-uds-test-'))); await mkdir(path.join(root, 'private'), { mode: 0o700 });
  const socketPath = path.join(root, 'private/broker.sock');
  const a = await setup({ mode: 'echo' }, { unixSocketPath: socketPath });
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ socketPath, path: '/v1/responses', method: 'POST', headers: { host: '127.0.0.1:4013',
        'content-type': 'application/json', authorization: 'Bearer bad' } }, res => { res.resume(); resolve(res.statusCode!); });
      req.on('error', reject); req.end('{}');
    }); assert.equal(status, 401); assert.equal(a.forwarded.length, 0);
    const mounts = Object.fromEntries(await Promise.all(['inputs','skills','wiki','outputs','scratch'].map(async key => {
      const dir = path.join(root, key); await mkdir(dir); return [key, dir]; }))) as Parameters<typeof linuxAcpArguments>[0]['mounts'];
    const modules = path.join(root, 'node_modules'); await mkdir(modules); const bridge = path.join(root, 'bridge.mjs'); await writeFile(bridge, '');
    const config = { mounts, nodeModulesPath: modules, bridgeScript: bridge, socketPath, capability: a.broker.capability };
    const args = await linuxAcpArguments(config, 'crewos-acp-00000000-0000-0000-0000-000000000000');
    assert(args.includes('--network=none')); assert(args.includes('--user=65534:65534'));
    assert(!args.join(' ').includes('supplier-key-parent-only')); assert(!args.join(' ').includes('/var/run/docker.sock'));
    assert(args.some(x => x.endsWith('target=/work/wiki,readonly')));
    const linked = path.join(root, 'linked'); await symlink(mounts.outputs, linked);
    await assert.rejects(linuxAcpArguments({ ...config, mounts: { ...mounts, outputs: linked } }, 'crewos-acp-00000000-0000-0000-0000-000000000000'), /PATH_UNSAFE/);
  } finally { await a.broker.close(); await rm(root, { recursive: true, force: true }); }
});

test('dispatch CAS precedes supplier and close waits for unknown receipt after in-flight cancellation', async () => {
  const order: string[] = []; let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const receipts: ModelBrokerReceipt[] = [];
  const broker = await startModelResponseBroker({ apiKey:'parent-only',sessionId:'cancel-fixture',
    claimSession:async()=>{},readReceipts:async()=>receipts,
    recordReceipt:async r=>{ await new Promise(resolve=>setTimeout(resolve,5));receipts.push(r);order.push(r.status); },
    markDispatched:()=>{ order.push('dispatch-cas'); },
    fetchImpl:async(_url,init)=>{ order.push('supplier');ready();return new Promise((_resolve,reject)=>{
      init!.signal!.addEventListener('abort',()=>reject(new Error('aborted')),{once:true}); }); } });
  const response=fetch(broker.baseUrl+'/responses',{method:'POST',headers:{authorization:`Bearer ${broker.capability}`,
    'content-type':'application/json'},body:JSON.stringify(body())}).catch(()=>undefined);
  await started;await broker.close();await response;
  assert.deepEqual(order.slice(0,3),['started','dispatch-cas','supplier']);
  assert.equal(receipts.at(-1)?.status,'unknown');assert.equal(broker.snapshot().unknown,1);
  await broker.close();
});

test('native trusted body/output limits grow within reserve while model and echo cannot lift caps',async()=>{
 const policy={mode:'native-tools' as const,toolDefinitionHashes:[modelToolDefinitionHash(tool)]};
 let dispatched=0;
 const a=await setup(policy,{maxRequestBytes:256*1024,maxOutputTokens:8192,
  markDispatched:()=>{dispatched++;}});
 try{
  const accepted=body({input:'x'.repeat(180*1024),max_output_tokens:4096});
  const acceptedBytes=Buffer.byteLength(JSON.stringify(accepted));
  assert(acceptedBytes>128*1024 && acceptedBytes<=256*1024);
  assert.equal((await a.request(accepted)).status,200);
  assert.equal(a.forwarded[0]!.max_output_tokens,4096);
  assert.equal((a.forwarded[0]!.input as string).length,180*1024);
  assert.deepEqual(a.receipts.map(r=>r.status),['started','completed']);
  assert.equal(a.receipts[1]!.usageComplete,true);
  assert.equal(a.broker.snapshot().costUsd,.00001);
  assert.equal(dispatched,1);

  const nonBody=await a.request(body({max_output_tokens:8193}));
  assert.equal(nonBody.status,400);
  assert.equal((await nonBody.json()).error.code,'ACP_BROKER_OUTPUT_LIMIT_DENIED');
  assert.equal(a.broker.snapshot().lastRejection,'ACP_BROKER_OUTPUT_LIMIT_DENIED');
  assert.equal(a.broker.snapshot().rejectedBodyBytes,undefined);

  const oversized=JSON.stringify(body({input:'x'.repeat(257*1024)}));
  const declaredBytes=Buffer.byteLength(oversized)+1_000_000;
  const rejected=await new Promise<{status:number;body:string}>((resolve,reject)=>{
   const req=http.request(a.broker.baseUrl+'/responses',{method:'POST',headers:{
    authorization:`Bearer ${a.broker.capability}`,'content-type':'application/json',
    'content-length':declaredBytes}},res=>{
    let response='';res.setEncoding('utf8');res.on('data',chunk=>{response+=chunk;});
    res.on('end',()=>resolve({status:res.statusCode!,body:response}));
   });
   req.on('error',reject);req.end(oversized);
  });
  assert.equal(rejected.status,400);
  assert.equal(JSON.parse(rejected.body).error.code,'ACP_BROKER_BODY_TOO_LARGE');
  const snapshot=a.broker.snapshot();
  assert.equal(snapshot.lastRejection,'ACP_BROKER_BODY_TOO_LARGE');
  assert.equal(snapshot.firstRejection,'ACP_BROKER_OUTPUT_LIMIT_DENIED');
  assert(snapshot.rejectedBodyBytes!==undefined && snapshot.rejectedBodyBytes>256*1024
   && snapshot.rejectedBodyBytes<=256*1024+1);
  assert.notEqual(snapshot.rejectedBodyBytes,declaredBytes);
  assert.equal(a.forwarded.length,1);
  assert.equal(a.receipts.length,2,'oversized and non-body requests cannot create supplier intent or usage receipts');
  assert.equal(dispatched,1,'oversized and non-body requests cannot mark the durable attempt dispatched');
  assert.equal(snapshot.attempted,1);
  assert.equal((await a.request(body({model:'unapproved-model'}))).status,400);
  assert.equal(a.broker.snapshot().firstRejection,'ACP_BROKER_OUTPUT_LIMIT_DENIED');
  assert.equal(a.broker.snapshot().lastRejection,'ACP_BROKER_MODEL_DENIED');
  assert.equal(a.broker.snapshot().rejectedBodyBytes,undefined);
 }finally{await a.broker.close();}
 const firstBody=await setup(policy,{maxRequestBytes:256*1024});
 try{
  assert.equal((await firstBody.request(body({input:'x'.repeat(257*1024)}))).status,400);
  assert.equal((await firstBody.request(body({model:'unapproved-model'}))).status,400);
  const snapshot=firstBody.broker.snapshot();
  assert.equal(snapshot.firstRejection,'ACP_BROKER_BODY_TOO_LARGE');
  assert.equal(snapshot.firstRejectedBodyBytes,256*1024+1);
  assert.equal(snapshot.lastRejection,'ACP_BROKER_MODEL_DENIED');
  assert.equal(snapshot.rejectedBodyBytes,undefined);
  assert.equal(firstBody.forwarded.length,0);
 }finally{await firstBody.broker.close();}
 await assert.rejects(setup({mode:'echo'},{maxOutputTokens:4096}),/CONFIG_INVALID/);
 await assert.rejects(setup(policy,{maxRequestBytes:256*1024,maxOutputTokens:4096,requestReserveUsd:.01}),/CONFIG_INVALID/);
});

test('native requests permit the existing Go coding deadline while echo keeps its tighter preflight bound',async()=>{
 const policy={mode:'native-tools' as const,toolDefinitionHashes:[modelToolDefinitionHash(tool)]};
 const a=await setup(policy,{timeoutMs:180_000});
 try{assert.equal((await a.request(body())).status,200);assert.equal(a.forwarded.length,1);}
 finally{await a.broker.close();}
 await assert.rejects(setup(policy,{timeoutMs:180_001}),/CONFIG_INVALID/);
 await assert.rejects(setup({mode:'echo'},{timeoutMs:30_001}),/CONFIG_INVALID/);
});

test('CodeMode catalog requires reviewed whole namespace and closes nested additional_tools bypass',async()=>{
 const ns={type:'namespace',name:'functions',tools:[{type:'custom',name:'exec',format:{type:'grammar',syntax:'lark',definition:'start: /.+/'}}]};
 const envelope={type:'additional_tools',id:'at_00000000-0000-0000-0000-000000000000',role:'developer',tools:[ns]};
 const request=body({tools:undefined,input:[envelope,{type:'message',role:'user',content:'synthetic'}]});
 const a=await setup({mode:'native-tools',toolDefinitionHashes:[modelToolDefinitionHash(ns)]});
 try{assert.equal((await a.request(request)).status,400);assert.equal(a.forwarded.length,0);}finally{await a.broker.close();}
 const b=await setup({mode:'native-tools',protocol:'codex-responses-lite',toolDefinitionHashes:[modelToolDefinitionHash(ns)]});
 try{
  assert.equal((await b.request(request)).status,200);
  assert.equal((await b.request({...request,input:[{...envelope,tools:[{...ns,name:'foreign'}]}]})).status,400);
  assert.equal((await b.request({...request,input:[{...envelope,foreign_tools:[tool]}]})).status,400);
  assert.equal((await b.request({...request,input:[{...envelope,role:'system'}]})).status,400);
  assert.equal((await b.request(body({input:[{type:'message',content:[{type:'additional_tools',tools:[ns]}]}]}))).status,400);
  assert.equal(b.forwarded.length,1);
 }finally{await b.broker.close();}
});

test('Workflow token normalization subtracts cached input while authoritative list cost is charged once',async()=>{
 const a=await setup({mode:'echo'},{fetchImpl:async()=>new Response(JSON.stringify({status:'completed',usage:{input_tokens:100,
  output_tokens:5,input_tokens_details:{cached_tokens:80},cost:0,opencode:{list_cost:.0005}}}))});
 try{assert.equal((await a.request(body())).status,200);assert.equal(a.receipts.at(-1)?.inputTokens,100);
  assert.deepEqual(modelBrokerUsageTotals(a.receipts),{costUsd:.0005,inputTokens:20,providerInputTokens:100,outputTokens:5,cacheReadTokens:80});
 }finally{await a.broker.close();}
});

test('stop aborts broker immediately and kills container despite stuck native cancel, settling only after both drains',async()=>{
 let closeStarted=false,killStarted=false,releaseBroker!:()=>void,releaseContainer!:()=>void,notifyKill!:()=>void;
 const broker=new Promise<void>(resolve=>{releaseBroker=resolve;});const container=new Promise<void>(resolve=>{releaseContainer=resolve;});
 const killed=new Promise<void>(resolve=>{notifyKill=resolve;});
 const stop=stopAcpResources({closeBroker:async()=>{closeStarted=true;await broker;},
  notifyCancel:()=>new Promise(()=>{}),stopContainer:async()=>{killStarted=true;notifyKill();await container;}});
 await Promise.resolve();assert(closeStarted);assert(!killStarted);
 let timer:ReturnType<typeof setTimeout>|undefined;
 try{await Promise.race([killed,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('OS kill delayed behind native cancel')),1500);})]);}
 finally{clearTimeout(timer);}
 assert(killStarted);releaseContainer();let settled=false;void stop.then(()=>{settled=true;});await Promise.resolve();assert(!settled);
 releaseBroker();assert.deepEqual(await stop,{brokerClosed:true,containerClean:true});
 const failed=await stopAcpResources({closeBroker:async()=>{},stopContainer:async()=>{throw new Error('daemon failed');}});
 assert.deepEqual(failed,{brokerClosed:true,containerClean:false});
});
