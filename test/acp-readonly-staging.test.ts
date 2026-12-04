import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { stageAcpReadonlyText } from '../apps/server/src/agents/acp-readonly-staging.js';
import { renderAcpRoleBootstrap, stageAcpRoleBootstrap } from '../apps/server/src/agents/acp-role-bootstrap.js';
import type { RoleProfile } from '../apps/server/src/agents/role-profile.js';

const profile: RoleProfile = {role:{id:'builder',runtime:'acp:codex',readDirs:['artifacts/brief'],writeDirs:['artifacts/app']},
 name:'合成权限探针',identity:'# Identity\nOnly builder.',soul:'# Soul\nKeep evidence.',instructions:'# Rules\nUse declared outputs.',skills:[],wiki:[]};
const pin={packId:'test-crew',packHash:'a'.repeat(64),outputs:[{id:'app',path:'app/server.mjs'}]};
const sha=(text:string)=>createHash('sha256').update(text).digest('hex');

test('AGENTS, input and skill producers have exact subordinate-readable modes under022/077 without touching host sources or siblings',async()=>{
 const root=await realpath(await mkdtemp(path.join(tmpdir(),'crewos-acp-readonly-')));const previous=process.umask();
 try{
  const source=path.join(root,'source.md');await writeFile(source,'# 合成输入 😀\n',{mode:0o600});await chmod(source,0o600);
  const before=await lstat(source);const content=await readFile(source,'utf8');const original=structuredClone(profile);
  for(const mask of [0o022,0o077]){
   process.umask(mask);const stage=path.join(root,mask.toString(8));await mkdir(stage,{mode:0o700});
   for(const k of ['inputs','skills'])await mkdir(path.join(stage,k),{mode:0o755});
   const output=path.join(stage,'existing-output');await writeFile(output,'unchanged output');await chmod(output,0o666);
   const bridge=path.join(stage,'existing-bridge');await writeFile(bridge,'unchanged bridge');await chmod(bridge,0o444);
   const role=await stageAcpRoleBootstrap(stage,profile,pin);
   const input=await stageAcpReadonlyText(stage,'inputs/spec.txt',content,0o644);
   const skill=await stageAcpReadonlyText(stage,'skills/coding.md','Skill 中文 😀',0o644);
   for(const [file,expected,mode]of [[role,renderAcpRoleBootstrap(profile,pin).content,0o444],[input,content,0o644],[skill,'Skill 中文 😀',0o644]] as const){
    const info=await lstat(file.file);assert.equal(info.mode&0o7777,mode);assert.equal(info.nlink,1);assert(info.isFile());
    assert.equal(await readFile(file.file,'utf8'),expected);assert.equal(file.sha256,sha(expected));
   }
   assert.equal((await lstat(stage)).mode&0o7777,0o700);assert.equal((await lstat(output)).mode&0o7777,0o666);
   assert.equal((await lstat(bridge)).mode&0o7777,0o444);assert.equal(process.umask(),mask);
  }
  const after=await lstat(source);assert.equal(after.ino,before.ino);assert.equal(after.mtimeMs,before.mtimeMs);
  assert.equal(after.mode&0o7777,0o600);assert.equal(await readFile(source,'utf8'),content);assert.deepEqual(profile,original);
 }finally{process.umask(previous);await rm(root,{recursive:true,force:true});}
});

test('readonly staging refuses foreign paths, unsafe parents, links, existing targets and invalid limits without chmodding the victim',async()=>{
 const root=await realpath(await mkdtemp(path.join(tmpdir(),'crewos-acp-readonly-fence-')));
 try{
  const stage=path.join(root,'attempt'),other=path.join(root,'other');await mkdir(stage,{mode:0o700});await mkdir(other,{mode:0o700});
  const source=path.join(other,'source');await writeFile(source,'private source',{mode:0o600});await chmod(source,0o600);
  await assert.rejects(stageAcpReadonlyText(stage,'../other/source','forbidden',0o644),/INVALID/);
  await assert.rejects(stageAcpReadonlyText(stage,source,'forbidden',0o644),/INVALID/);
  await symlink(other,path.join(stage,'linked-parent'));
  await assert.rejects(stageAcpReadonlyText(stage,'linked-parent/source','forbidden',0o644),/SYMLINK/);
  await symlink(source,path.join(stage,'linked-file'));
  await assert.rejects(stageAcpReadonlyText(stage,'linked-file','forbidden',0o644),/SYMLINK|EEXIST/);
  await link(source,path.join(stage,'hardlink'));
  await assert.rejects(stageAcpReadonlyText(stage,'hardlink','forbidden',0o444),{code:'EEXIST'});
  await stageAcpReadonlyText(stage,'existing','first',0o444);
  await assert.rejects(stageAcpReadonlyText(stage,'existing','replace',0o644),{code:'EEXIST'});
  assert.equal(await readFile(path.join(stage,'existing'),'utf8'),'first');assert.equal((await lstat(path.join(stage,'existing'))).mode&0o7777,0o444);
  await chmod(stage,0o755);await assert.rejects(stageAcpReadonlyText(stage,'new','x',0o644),/STAGE_UNSAFE/);await chmod(stage,0o700);
  const linkedStage=path.join(root,'linked-stage');await symlink(stage,linkedStage);
  await assert.rejects(stageAcpReadonlyText(linkedStage,'new','x',0o644),/STAGE_UNSAFE/);
  await assert.rejects(stageAcpReadonlyText(stage,'too-large','x'.repeat(60_001),0o644),/INVALID/);
  await assert.rejects(stageAcpReadonlyText(stage,'bad-mode','x',0o666 as 0o644),/INVALID/);
  assert.equal(await readFile(source,'utf8'),'private source');assert.equal((await lstat(source)).mode&0o7777,0o600);
 }finally{await rm(root,{recursive:true,force:true});}
});
