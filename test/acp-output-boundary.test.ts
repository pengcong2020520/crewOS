import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, realpath, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { readAcpOutput } from '../apps/server/src/agents/acp-output-reader.js';

test('ACP collection reads complete Unicode bytes and rejects symlinks, invalid UTF8, oversized/nonfiles', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'crewos-acp-output-')));
  try {
    const outputs = path.join(root,'outputs'); await mkdir(outputs);
    await writeFile(path.join(outputs,'valid.md'),'# 你好\n😀\n');
    assert.equal(await readAcpOutput(outputs,'valid.md'),'# 你好\n😀\n');
    await writeFile(path.join(root,'private'),'synthetic-private');
    await symlink(path.join(root,'private'),path.join(outputs,'link.md'));
    await assert.rejects(readAcpOutput(outputs,'link.md'));
    await assert.rejects(readAcpOutput(outputs,'../private'));
    await writeFile(path.join(outputs,'bad.md'),Buffer.from([0xff]));
    await assert.rejects(readAcpOutput(outputs,'bad.md'));
    await writeFile(path.join(outputs,'large.md'),'x'.repeat(60_001));
    await assert.rejects(readAcpOutput(outputs,'large.md'),/ACP_OUTPUT_INVALID/);
    await mkdir(path.join(outputs,'directory'));
    await assert.rejects(readAcpOutput(outputs,'directory'));
  } finally { await rm(root,{recursive:true,force:true}); }
});

test('ACP bounded reader joins multibyte chunks and rejects path replacement or in-place truncate during read',async()=>{
 const root=await realpath(await mkdtemp(path.join(tmpdir(),'crewos-acp-race-')));
 try{
  const text='# 你好😀\n'.repeat(2000);await writeFile(path.join(root,'chunked.md'),text);
  let chunks=0;assert.equal(await readAcpOutput(root,'chunked.md',{afterReadChunk:async()=>{chunks++;}}),text);assert(chunks>1);
  await writeFile(path.join(root,'replacement.md'),'replacement');
  let swapped=false;await assert.rejects(readAcpOutput(root,'chunked.md',{afterReadChunk:async()=>{
   if(!swapped){swapped=true;await rename(path.join(root,'replacement.md'),path.join(root,'chunked.md'));}
  }}),/ACP_OUTPUT_CHANGED_DURING_READ/);
  await writeFile(path.join(root,'chunked.md'),text);let cut=false;
  await assert.rejects(readAcpOutput(root,'chunked.md',{afterReadChunk:async()=>{
   if(!cut){cut=true;await truncate(path.join(root,'chunked.md'),1);}
  }}),/ACP_OUTPUT_INVALID|ACP_OUTPUT_CHANGED_DURING_READ/);
 }finally{await rm(root,{recursive:true,force:true});}
});
