import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {acpSettledUsageProof} from '../apps/server/src/agents/acp-codex-executor.js';
import {acpToolDefinitionHash,type AcpBrokerReceipt} from '../apps/server/src/agents/acp-response-broker.js';

test('cancel/local native failure can settle complete durable bills without native end_turn',async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'crewos-acp-settlement-'));
 try{
  const receiptFile=path.join(root,'receipts.jsonl');
  const receipts:AcpBrokerReceipt[]=[{requestId:'one',ordinal:1,status:'started'},
   {requestId:'one',ordinal:1,status:'completed',usageComplete:true,usageSource:'vendor_list_cost',provider:'opencode-go',
    model:'gpt-6-luna',inputTokenSemantics:'provider-inclusive-input',costUsd:.005,inputTokens:100,cacheReadTokens:80,outputTokens:5}];
  await writeFile(receiptFile,receipts.map(r=>JSON.stringify(r)+'\n').join(''),{mode:0o600});
  // There is deliberately no native completion signal in a billing proof.
  const state={requestKey:'stable-attempt-key',brokerClosed:true,containerClean:true,receiptFile,receipts,
   snapshot:{attempted:1,completed:1,unknown:0,costUsd:.005}};
  assert.deepEqual(await acpSettledUsageProof(state),{source:'broker_receipts',requestKey:'stable-attempt-key',
   receiptSha256:acpToolDefinitionHash(receipts),settled:true,usageComplete:true});
  assert.equal(await acpSettledUsageProof({...state,brokerClosed:false}),undefined);
  assert.equal(await acpSettledUsageProof({...state,containerClean:false}),undefined);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('missing/unknown external receipt or durable mismatch cannot settle after cancellation',async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'crewos-acp-unsettled-'));
 try{
  const receiptFile=path.join(root,'receipts.jsonl');const started:AcpBrokerReceipt={requestId:'one',ordinal:1,status:'started'};
  await writeFile(receiptFile,JSON.stringify(started)+'\n');
  const state={requestKey:'stable-attempt-key',brokerClosed:true,containerClean:true,receiptFile,receipts:[started],
   snapshot:{attempted:1,completed:1,unknown:0,costUsd:0}};
  assert.equal(await acpSettledUsageProof(state),undefined,'stale completed counter is insufficient');
  assert.equal(await acpSettledUsageProof({...state,snapshot:{attempted:1,completed:0,unknown:1,costUsd:0}}),undefined);
  await writeFile(receiptFile,JSON.stringify({...started,status:'unknown',costUsd:.003})+'\n');
  assert.equal(await acpSettledUsageProof(state),undefined,'file and memory receipt ledger differ');
 }finally{await rm(root,{recursive:true,force:true});}
});
