import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { stageAcpBridge } from '../apps/server/src/agents/acp-bridge-staging.js';
import { acpRuntimeFailureCode } from '../apps/server/src/agents/acp-codex-executor.js';

test('a private trusted bridge becomes exactly readonly for the container without widening its 0600 source or parent',async()=>{
  const root=await realpath(await mkdtemp(path.join(tmpdir(),'crewos-acp-bridge-')));const mask=process.umask();
  try{
    const source=path.join(root,'installed.mjs');const bytes=Buffer.from('export const role = "可信桥接";\n');
    await writeFile(source,bytes,{mode:0o600});await chmod(source,0o600);
    const before=await lstat(source);
    for(const value of [0o022,0o077]){
      process.umask(value);const stage=path.join(root,value.toString(8));await mkdir(stage,{mode:0o700});
      const copy=await stageAcpBridge(stage,source);const info=await lstat(copy.file);
      assert.equal(info.mode&0o7777,0o444);assert.equal(info.nlink,1);assert.notEqual(info.ino,before.ino);
      assert.deepEqual(await readFile(copy.file),bytes);assert.equal(copy.sha256,createHash('sha256').update(bytes).digest('hex'));
      assert.equal((await lstat(stage)).mode&0o7777,0o700);assert.equal(process.umask(),value);
      await assert.rejects(stageAcpBridge(stage,source),{code:'EEXIST'});
    }
    const after=await lstat(source);assert.equal(after.mode&0o7777,0o600);assert.equal(after.ino,before.ino);
    assert.equal(after.mtimeMs,before.mtimeMs);assert.deepEqual(await readFile(source),bytes);
  }finally{process.umask(mask);await rm(root,{recursive:true,force:true});}
});

test('staging rejects writable or linked sources, unsafe private parents, oversized bytes and preexisting targets',async()=>{
  const root=await realpath(await mkdtemp(path.join(tmpdir(),'crewos-acp-bridge-fence-')));
  try{
    const stage=path.join(root,'attempt');await mkdir(stage,{mode:0o700});
    const source=path.join(root,'installed.mjs');await writeFile(source,'export {};\n',{mode:0o600});
    const linked=path.join(root,'source-link');await symlink(source,linked);
    await assert.rejects(stageAcpBridge(stage,linked),/SOURCE_INVALID/);
    const hard=path.join(root,'source-hardlink');await link(source,hard);
    await assert.rejects(stageAcpBridge(stage,source),/SOURCE_INVALID/);await rm(hard);
    await chmod(source,0o620);await assert.rejects(stageAcpBridge(stage,source),/SOURCE_INVALID/);await chmod(source,0o600);
    await chmod(stage,0o755);await assert.rejects(stageAcpBridge(stage,source),/STAGE_UNSAFE/);await chmod(stage,0o700);
    const linkedStage=path.join(root,'stage-link');await symlink(stage,linkedStage);
    await assert.rejects(stageAcpBridge(linkedStage,source),/STAGE_UNSAFE/);
    await writeFile(source,'x'.repeat(64*1024+1));await assert.rejects(stageAcpBridge(stage,source),/SOURCE_INVALID/);
    await writeFile(source,'');await assert.rejects(stageAcpBridge(stage,source),/SOURCE_INVALID/);
    await writeFile(source,'export {};\n');await symlink(source,path.join(stage,'acp-bridge.mjs'));
    await assert.rejects(stageAcpBridge(stage,source),/SYMLINK|EEXIST/);
    assert.equal((await lstat(source)).mode&0o7777,0o600);assert.equal(await readFile(source,'utf8'),'export {};\n');
  }finally{await rm(root,{recursive:true,force:true});}
});

test('unexpected startup errors expose only a trusted phase enum, retaining stable diagnostics and no raw native message',()=>{
  for(const [phase,code] of [['container_start','ACP_CONTAINER_START_FAILED'],['initialize','ACP_INITIALIZE_FAILED'],
    ['authenticate','ACP_AUTHENTICATE_FAILED'],['session_new','ACP_SESSION_NEW_FAILED'],['prompt','ACP_RUNTIME_FAILED']]){
    assert.equal(acpRuntimeFailureCode(new Error('stream closed: secret raw native stderr/token must stay private'),phase!),code);
    assert.equal(acpRuntimeFailureCode({stderr:'PRIVATE'},phase!),code);
  }
  assert.equal(acpRuntimeFailureCode(new Error('ACP_BRIDGE_COPY_UNVERIFIED'),'initialize'),'ACP_BRIDGE_COPY_UNVERIFIED');
});
