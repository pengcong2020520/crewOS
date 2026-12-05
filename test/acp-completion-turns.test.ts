import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { AcpToolStatusAudit, assertAcpTurnAccounting, canContinueAcpTurn, completeAcpTurns, pinAcpSessionTitle } from '../apps/server/src/agents/acp-completion-turns.js';
import { modelToolDefinitionHash, startModelResponseBroker, type ModelBrokerReceipt } from '../apps/server/src/agents/model-response-broker.js';

const tool={type:'function',name:'write',parameters:{type:'object',properties:{}}};
const outputs=[{id:'app_server',path:'app/server.mjs'},{id:'app_html',path:'app/public/index.html'},{id:'app_tests',path:'tests/server.test.mjs'}];
async function fixture(t:TestContext,scenario='success',maxRequests=24){
 const root=await realpath(await mkdtemp(path.join(tmpdir(),'crewos-acp-turn-')));const receiptFile=path.join(root,'receipts.jsonl');
 const out=path.join(root,'outputs');await mkdir(out);const receipts:ModelBrokerReceipt[]=[];let claims=0,calls=0;
 const broker=await startModelResponseBroker({apiKey:'synthetic-parent-only',sessionId:'same-private-attempt',
  policy:{mode:'native-tools',toolDefinitionHashes:[modelToolDefinitionHash(tool)]},maxRequests,budgetUsd:scenario==='budget'?.04:.3,
  claimSession:async()=>{claims++;},readReceipts:async()=>receipts,
  recordReceipt:async r=>{receipts.push(r);await appendFile(receiptFile,JSON.stringify(r)+'\n',{mode:0o600});},
  fetchImpl:async()=>{calls++;return scenario==='unknown'?new Response('{}'):new Response(JSON.stringify({
    status:scenario==='terminal'?'incomplete':'completed',usage:{input_tokens:100,output_tokens:5,
      input_tokens_details:{cached_tokens:20},opencode:{list_cost:scenario==='budget'?.01:.0001}}}));}});
 t.after(async()=>{await broker.close();await rm(root,{recursive:true,force:true});});
 const controller=new AbortController();const prompts:Array<{text:string;ordinal:number}>=[];
 const options={root:out,outputs,initialPrompt:'original-authorized-task',signal:controller.signal,
  sendPrompt:async(text:string,ordinal:number)=>{prompts.push({text,ordinal});await fetch(broker.baseUrl+'/responses',{
    method:'POST',headers:{authorization:'Bearer '+broker.capability,'content-type':'application/json'},
    body:JSON.stringify({model:'gpt-6-luna',input:'synthetic',tools:[tool]})});return{stopReason:'end_turn'};},
  assertHealthy:()=>assertAcpTurnAccounting(broker,receipts,receiptFile),canContinue:()=>canContinueAcpTurn(broker)};
 const write=async(rel:string,text='valid output')=>{const p=path.join(out,rel);await mkdir(path.dirname(p),{recursive:true});await writeFile(p,text);};
 return{root,out,broker,receipts,receiptFile,controller,prompts,options,write,counts:()=>({claims,calls})};
}

test('an early end_turn with only tests continues the same broker claim, preserves the draft and collects all declared files',async t=>{
 const f=await fixture(t);const turns:Array<{ordinal:number;missingArtifactIds:string[]}>=[];
 await completeAcpTurns({...f.options,onTurn:v=>turns.push(v),sendPrompt:async(text,ordinal)=>{
  const result=await f.options.sendPrompt(text,ordinal);
  if(ordinal===1)await f.write(outputs[2]!.path,'tests must remain');
  else {await f.write(outputs[0]!.path);await f.write(outputs[1]!.path);}
  return result;
 }});
 assert.deepEqual(f.counts(),{claims:1,calls:2});assert.deepEqual(f.prompts.map(v=>v.ordinal),[1,2]);
 assert.match(f.prompts[1]!.text,/app_server: \/work\/outputs\/app\/server.mjs/);
 assert.match(f.prompts[1]!.text,/app_html: \/work\/outputs\/app\/public\/index.html/);
 assert(!f.prompts[1]!.text.includes('app_tests'));assert.equal(await readFile(path.join(f.out,outputs[2]!.path),'utf8'),'tests must remain');
 assert.deepEqual(turns.map(v=>v.missingArtifactIds),[['app_server','app_html'],[]]);
 assert.equal(f.broker.snapshot().costUsd,.0002);assert.equal(f.receipts.filter(r=>r.status==='completed').length,2);
 assert.equal(f.broker.snapshot().unknown,0);assert(f.broker.canDispatch());
});

test('three end_turns with missing files fail without a fourth prompt or a new attempt/broker claim',async t=>{
 const f=await fixture(t);await assert.rejects(completeAcpTurns(f.options),/ACP_OUTPUT_REQUIRED/);
 assert.deepEqual(f.counts(),{claims:1,calls:3});assert.equal(f.prompts.length,3);
 assert(Math.abs(f.broker.snapshot().costUsd-.0003)<1e-12);
});

test('unsafe output is fatal rather than a missing-file repair request',async t=>{
 for(const scenario of ['symlink','encoding','oversized']){
  const f=await fixture(t);await assert.rejects(completeAcpTurns({...f.options,sendPrompt:async(text,ordinal)=>{
   const result=await f.options.sendPrompt(text,ordinal);const target=path.join(f.out,outputs[0]!.path);await mkdir(path.dirname(target));
   if(scenario==='symlink'){const secret=path.join(f.root,'private');await writeFile(secret,'PRIVATE');await symlink(secret,target);}
   else await writeFile(target,scenario==='encoding'?Buffer.from([0xff]):'x'.repeat(60_001));return result;
  }}));assert.equal(f.prompts.length,1);assert.equal(f.counts().calls,1);
 }
});

test('request/fee caps, unknown bills and complete terminal bills prevent every extra prompt',async t=>{
 for(const scenario of ['requests','budget','unknown','terminal']){
  const f=await fixture(t,scenario,scenario==='requests'?1:24);
  await assert.rejects(completeAcpTurns(f.options),scenario==='unknown'?/ACP_TURN_ACCOUNTING_UNKNOWN/:
    scenario==='terminal'?/ACP_BROKER_TERMINAL_RESPONSE/:/ACP_CONTINUATION_BLOCKED/);
  assert.equal(f.prompts.length,1);assert.equal(f.counts().calls,1);
  assert.equal(f.broker.snapshot().unknown,scenario==='unknown'?1:0);
  assert.equal(f.broker.canDispatch(),false);
 }
});

test('a malformed or non-durable journal cannot authorize another paid prompt',async t=>{
 for(const corrupt of ['missing','illegal-status','wrong-cost','duplicate']){
  const f=await fixture(t);await assert.rejects(completeAcpTurns({...f.options,sendPrompt:async(text,ordinal)=>{
   const result=await f.options.sendPrompt(text,ordinal);
   if(corrupt==='missing')await writeFile(f.receiptFile,'');
   if(corrupt==='illegal-status')f.receipts.push({...f.receipts[1]!,status:'invalid' as 'completed'});
   if(corrupt==='wrong-cost')f.receipts[1]!.costUsd=1;
   if(corrupt==='duplicate')f.receipts.push(f.receipts[1]!);
   return result;
  }}),/ACP_TURN_ACCOUNTING_UNKNOWN/);assert.equal(f.prompts.length,1);
 }
});

test('owner stop, deadline and the final admission-to-prompt race never send another prompt',async t=>{
 for(const where of ['after-turn','during-journal','admission-race','deadline']){
  const f=await fixture(t);const signal=where==='deadline'?AbortSignal.timeout(20):f.controller.signal;
  await assert.rejects(completeAcpTurns({...f.options,signal,
   onTurn:()=>{if(where==='after-turn')f.controller.abort();},
   assertHealthy:async()=>{await f.options.assertHealthy();if(where==='during-journal')f.controller.abort();
    if(where==='deadline')await new Promise(resolve=>setTimeout(resolve,30));},
   canContinue:()=>{if(where==='admission-race')f.controller.abort();return true;}}));
  assert.equal(f.prompts.length,1);assert.equal(f.counts().calls,1);
  await f.broker.close();assert.equal(f.broker.canDispatch(),false);
 }
});

test('non-end_turn stop reasons do not become completion retries',async t=>{
 for(const reason of ['cancelled','max_tokens','max_turn_requests','refusal','unrecognized']){
  const f=await fixture(t);await assert.rejects(completeAcpTurns({...f.options,sendPrompt:async(text,ordinal)=>{
   await f.options.sendPrompt(text,ordinal);return{stopReason:reason};}}),/ACP_TURN_INCOMPLETE/);
  assert.equal(f.prompts.length,1);
 }
});

test('a denied unpaid request blocks completion, including rejection arriving after the healthy journal check',async t=>{
 const f=await fixture(t);await assert.rejects(completeAcpTurns({...f.options,sendPrompt:async(text,ordinal)=>{
  const result=await f.options.sendPrompt(text,ordinal);
  const denied=await fetch(f.broker.baseUrl+'/responses',{method:'POST',headers:{authorization:'Bearer '+f.broker.capability,
    'content-type':'application/json'},body:JSON.stringify({model:'unapproved-model',input:'synthetic',tools:[tool]})});
  assert.equal(denied.status,400);assert.equal(f.broker.canDispatch(),true,'existing dispatch admission is not broadened or rewritten');
  return result;
 }}),/ACP_BROKER_REJECTED/);assert.equal(f.prompts.length,1);assert.equal(f.counts().calls,1);
 const g=await fixture(t);let rejected=false;
 await assert.rejects(completeAcpTurns({...g.options,onTurn:()=>{rejected=true;},canContinue:()=>canContinueAcpTurn({
  ...g.broker,snapshot:()=>({...g.broker.snapshot(),...(rejected?{lastRejection:'ACP_BROKER_ROUTE_DENIED'}:{})})
 })}),/ACP_CONTINUATION_BLOCKED/);assert.equal(g.prompts.length,1);assert.equal(g.counts().calls,1);
});

test('tool status projection is paired, monotonic and contains no raw id, arguments, native text or nested-test claim',()=>{
 const audit=new AcpToolStatusAudit();const id='PRIVATE-NATIVE-ID';
 assert.equal(audit.observe({sessionUpdate:'tool_call_update',toolCallId:id,status:'completed'}),undefined);
 const start=audit.observe({sessionUpdate:'tool_call',toolCallId:id,status:'pending'});
 assert.deepEqual(start,{toolCallIdSha256:createHashForTest(id),nativeStatus:'pending'});
 assert.equal(audit.observe({sessionUpdate:'tool_call_update',toolCallId:id,status:'pending'}),undefined);
 assert(audit.observe({sessionUpdate:'tool_call_update',toolCallId:id,status:'in_progress'}));
 const payload={sessionUpdate:'tool_call_update',toolCallId:id,status:'completed',rawInput:'PRIVATE-ARGS',content:'PRIVATE-BODY',name:'PRIVATE-TITLE'};
 const end=audit.observe(payload);assert.deepEqual(Object.keys(end!).sort(),['nativeStatus','toolCallIdSha256']);
 assert(!JSON.stringify(end).includes('PRIVATE'));assert(!('testPassed' in end!));
 assert.equal(audit.observe({sessionUpdate:'tool_call_update',toolCallId:id,status:'failed'}),undefined);
 assert.deepEqual(audit.counts(),{pending:0,in_progress:0,completed:1,failed:0,unknown:0});
 assert.equal(audit.observe({sessionUpdate:'agent_message_chunk',toolCallId:'foreign',status:'completed'}),undefined);
 const bounded=new AcpToolStatusAudit();
 for(let i=0;i<100;i++)bounded.observe({sessionUpdate:'tool_call',toolCallId:'id-'+i});
 assert.equal(bounded.counts().unknown,32);
 assert.equal(bounded.observe({sessionUpdate:'tool_call_update',toolCallId:'id-99',status:'completed'}),undefined);
});
function createHashForTest(value:string){return createHash('sha256').update(value).digest('hex');}

test('only an exact confirmed standard title suppresses the auxiliary model before any prompt',async()=>{
 const calls:Array<{sessionId:string;title:string}>=[];
 await pinAcpSessionTitle('same-native-session','docs-growth-specialist',async params=>{calls.push(params);return{title:params.title};});
 assert.deepEqual(calls,[{sessionId:'same-native-session',title:'CrewOS docs-growth-specialist'}]);
 for(const reply of [undefined,{}, {title:'normalized-wrong-role'}, {title:'CrewOS fullstack-builder'}]){
  await assert.rejects(pinAcpSessionTitle('same-native-session','coordinator',async()=>reply),/ACP_TITLE_SUPPRESSION_UNVERIFIED/);
 }
 await assert.rejects(pinAcpSessionTitle('same-native-session','coordinator',async()=>{throw Error('private raw exception');}),/ACP_TITLE_SUPPRESSION_UNVERIFIED/);
 let sent=false;await assert.rejects(pinAcpSessionTitle('same-native-session','owner demand\nprivate',async()=>{sent=true;}),/ACP_TITLE_SUPPRESSION_UNVERIFIED/);
 assert.equal(sent,false);
});
