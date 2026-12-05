import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {acpRuntimeFailureCode,acpSettledUsageProof,recordAcpBrokerRejection} from '../apps/server/src/agents/acp-codex-executor.js';
import {modelToolDefinitionHash,type ModelBrokerReceipt} from '../apps/server/src/agents/model-response-broker.js';
import {CrewDb} from '../apps/server/src/store/db.js';

test('broker refusal records only bounded diagnostic metadata in a durable project event',async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'crewos-acp-rejection-'));const file=path.join(root,'state.sqlite');
 let db:CrewDb|undefined;
 try{
  db=new CrewDb(file);
  const project=db.createProject({title:'broker fixture',demand:'synthetic',chatId:'chat',rootId:'root',ownerId:'owner',
   packId:'fixture',packVersion:'0.1.0',packHash:'synthetic',entryNodeId:'implement_app',budgetLimitUsd:1,stepLimitUsd:.3});
  const location={projectId:project.id,attemptId:'attempt-1',nodeId:'implement_app',roleId:'fullstack-builder'};
  assert.equal(recordAcpBrokerRejection(db,location,{attempted:2,completed:2,unknown:0,costUsd:.01,
   lastRejection:'ACP_BROKER_BODY_TOO_LARGE',rejectedBodyBytes:256*1024+1}),'ACP_BROKER_BODY_TOO_LARGE');
  assert.equal(recordAcpBrokerRejection(db,location,{attempted:2,completed:2,unknown:0,costUsd:.01,
   firstRejection:'ACP_BROKER_BODY_TOO_LARGE',firstRejectedBodyBytes:256*1024+1,
   lastRejection:'ACP_BROKER_ATTEMPT_BLOCKED'}),'ACP_BROKER_BODY_TOO_LARGE');
  assert.equal(recordAcpBrokerRejection(db,location,{attempted:2,completed:2,unknown:0,costUsd:.01,
   lastRejection:'ACP_BROKER_ROUTE_DENIED',rejectedBodyBytes:999}),'ACP_BROKER_ROUTE_DENIED');
  assert.equal(recordAcpBrokerRejection(db,location,{attempted:2,completed:2,unknown:0,costUsd:.01,
   lastRejection:'ACP_BROKER_BAD\nprivate text',rejectedBodyBytes:999}),undefined);
  db.close();db=undefined;
  const reopened=new CrewDb(file);
  try{
   const rows=reopened.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='acp_broker_rejection' ORDER BY seq")
    .all(project.id) as Array<{payload_json:string}>;
   const {projectId:_projectId,...payloadLocation}=location;
   assert.deepEqual(rows.map(row=>JSON.parse(row.payload_json)),[
    {...payloadLocation,code:'ACP_BROKER_BODY_TOO_LARGE',observedBodyBytes:256*1024+1},
    {...payloadLocation,code:'ACP_BROKER_BODY_TOO_LARGE',observedBodyBytes:256*1024+1},
    {...payloadLocation,code:'ACP_BROKER_ROUTE_DENIED'},
   ]);
   assert(!JSON.stringify(rows).includes('private text'));
  }finally{reopened.close();}
 }finally{db?.close();await rm(root,{recursive:true,force:true});}
});

test('a secondary broker refusal cannot relabel an independent ACP failure',()=>{
 const refusal='ACP_BROKER_BODY_TOO_LARGE';
 assert.equal(acpRuntimeFailureCode(new Error('ACP_BROKER_REJECTED'),'prompt',refusal),refusal);
 for(const actual of ['ACP_TURN_ACCOUNTING_UNKNOWN','ACP_USAGE_PROOF_REQUIRED','ACP_OUTPUT_REQUIRED']){
  assert.equal(acpRuntimeFailureCode(new Error(actual),'prompt',refusal),actual);
 }
});

test('cancel/local native failure can settle complete durable bills without native end_turn',async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'crewos-acp-settlement-'));
 try{
  const receiptFile=path.join(root,'receipts.jsonl');
  const receipts:ModelBrokerReceipt[]=[{requestId:'one',ordinal:1,status:'started'},
   {requestId:'one',ordinal:1,status:'completed',usageComplete:true,usageSource:'vendor_list_cost',provider:'opencode-go',
    model:'gpt-6-luna',inputTokenSemantics:'provider-inclusive-input',costUsd:.005,inputTokens:100,cacheReadTokens:80,outputTokens:5}];
  await writeFile(receiptFile,receipts.map(r=>JSON.stringify(r)+'\n').join(''),{mode:0o600});
  // There is deliberately no native completion signal in a billing proof.
  const state={requestKey:'stable-attempt-key',brokerClosed:true,containerClean:true,receiptFile,receipts,
   snapshot:{attempted:1,completed:1,unknown:0,costUsd:.005}};
  assert.deepEqual(await acpSettledUsageProof(state),{source:'broker_receipts',requestKey:'stable-attempt-key',
   receiptSha256:modelToolDefinitionHash(receipts),settled:true,usageComplete:true});
  assert.equal(await acpSettledUsageProof({...state,brokerClosed:false}),undefined);
  assert.equal(await acpSettledUsageProof({...state,containerClean:false}),undefined);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('missing/unknown external receipt or durable mismatch cannot settle after cancellation',async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'crewos-acp-unsettled-'));
 try{
  const receiptFile=path.join(root,'receipts.jsonl');const started:ModelBrokerReceipt={requestId:'one',ordinal:1,status:'started'};
  await writeFile(receiptFile,JSON.stringify(started)+'\n');
  const state={requestKey:'stable-attempt-key',brokerClosed:true,containerClean:true,receiptFile,receipts:[started],
   snapshot:{attempted:1,completed:1,unknown:0,costUsd:0}};
  assert.equal(await acpSettledUsageProof(state),undefined,'stale completed counter is insufficient');
  assert.equal(await acpSettledUsageProof({...state,snapshot:{attempted:1,completed:0,unknown:1,costUsd:0}}),undefined);
  await writeFile(receiptFile,JSON.stringify({...started,status:'unknown',costUsd:.003})+'\n');
  assert.equal(await acpSettledUsageProof(state),undefined,'file and memory receipt ledger differ');
 }finally{await rm(root,{recursive:true,force:true});}
});
