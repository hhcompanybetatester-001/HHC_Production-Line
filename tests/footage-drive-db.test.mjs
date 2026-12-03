import assert from 'node:assert/strict';
import {before,after,test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {createWorkflowFixture,configuration,users,setupKey} from './helpers/project-workflow-fixture.mjs';
let db,rpc,command;
before(async()=>({db,rpc,command}=await createWorkflowFixture()));
after(()=>db?.close());
const headers={'x-workflow-storage-key':setupKey};
const denied={code:'42501'},conflict={code:'PT409'};
const digest='a'.repeat(64),size=112*1024*1024;
async function project(){let p=await command(users.planner,randomUUID(),0,'create',{config:configuration()});return command(users.planner,p.id,p.version,'start',{});}
const reserve=(p,id=randomUUID(),actor=users.author,bytes=size)=>rpc(actor,'footage_reserve',[p.id,p.plan.stages[0].id,id,'synthetic.mp4','video/mp4',bytes,digest]);
const control=(actor,id,op,args={},auth=headers)=>rpc(actor,'footage_control',[id,op,args],auth);

test('large video reservation is scoped, immutable and separate from old Supabase evidence',async()=>{
 const p=await project(),id=randomUUID();
 await assert.rejects(reserve(p,id,users.outsider),denied);
 await assert.rejects(reserve(p,id,users.successor),denied);
 const a=await reserve(p,id);assert.equal(a.backend,'drive');assert.equal(a.uploaded,false);assert.equal(a.byte_size,size);
 assert.deepEqual(await reserve(p,id),a);
 await assert.rejects(reserve(p,id,users.author,size-1),conflict);
 await assert.rejects(reserve(p,randomUUID(),users.author,128*1024*1024+1),{code:'22023'});
 await assert.rejects(rpc(users.author,'artifact_reserve',[p.id,p.plan.stages[0].id,randomUUID(),'legacy.mp4','video/mp4',size,digest]),{code:'22023'});
 assert.equal(await rpc(users.author,'storage_allowed',['uat-workflow-artifacts',a.path,'insert']),false);
});

test('provider sessions require worker authentication and an exclusive expiring lease',async()=>{
 const a=await reserve(await project());
 await assert.rejects(control(users.author,a.id,'read',{},{}),denied);
 await assert.rejects(control(users.outsider,a.id,'read'),denied);
 const first=await control(users.author,a.id,'read');assert.equal(first.offset,0);assert.equal(first.session_ciphertext,null);
 const lease_id=randomUUID();const claimed=await control(users.author,a.id,'claim',{lease_id,expected_version:first.state_version});
 await assert.rejects(control(users.author,a.id,'claim',{lease_id:randomUUID(),expected_version:claimed.state_version}),conflict);
 const saved=await control(users.author,a.id,'record',{lease_id,file_id:'provider-one',session_ciphertext:'ciphertext',offset:4*1024*1024});
 assert.equal(saved.offset,4*1024*1024);assert.equal(saved.file_id,'provider-one');assert.equal(saved.lease_id,null);
 const lease2=randomUUID();await control(users.author,a.id,'claim',{lease_id:lease2,expected_version:saved.state_version});
 await assert.rejects(control(users.author,a.id,'record',{lease_id:lease2,file_id:'provider-two',session_ciphertext:'ciphertext',offset:8*1024*1024}),conflict);
 await control(users.author,a.id,'release',{lease_id:lease2});
 const restored=await control(users.author,a.id,'read');assert.equal(restored.file_id,'provider-one');assert.equal(restored.offset,4*1024*1024);
});

test('completion requires exact attestation; only owner, planner and current reviewers see pending footage',async()=>{
 let p=await project();const a=await reserve(p);let s=await control(users.author,a.id,'read');const lease_id=randomUUID();
 await control(users.author,a.id,'claim',{lease_id,expected_version:s.state_version});
 await assert.rejects(control(users.author,a.id,'record',{lease_id,file_id:'exact-file',offset:size,verified_sha256_hex:'b'.repeat(64),verified_byte_size:size}),{code:'22023'});
 await assert.rejects(control(users.author,a.id,'record',{lease_id,file_id:'exact-file',offset:size,verified_sha256_hex:digest,verified_byte_size:size}),{code:'22023'});
 s=await control(users.author,a.id,'record',{lease_id,file_id:'exact-file',offset:size,verified_sha256_hex:digest,verified_byte_size:size,revision_id:'revision-one',md5_hex:'c'.repeat(32)});
 assert.equal(s.metadata.uploaded,true);assert.equal(s.offset,size);
 assert.equal(s.revision_id,'revision-one');
 p=await command(users.author,p.id,p.version,'submit',{stage_id:p.plan.stages[0].id,body:'Synthetic footage',artifact_ids:[a.id]});
 assert.equal((await control(users.reviewA,a.id,'read')).metadata.uploaded,true);
 await assert.rejects(control(users.successor,a.id,'read'),denied);
 for(const actor of [users.reviewA,users.reviewB]){
  const r=p.runtime.stages[0].rounds.at(-1),slot=r.slots.find(x=>x.reviewer_id===actor);
  p=await command(actor,p.id,p.version,'decide',{stage_id:p.plan.stages[0].id,round_id:r.id,slot_id:slot.id,decision:'approve',reason:''});
 }
 assert.equal((await control(users.successor,a.id,'read')).file_id,'exact-file');
 const legacy=await db.query('select version,state from public.uat_planner');assert.equal(legacy.rows[0].version,0);
});
