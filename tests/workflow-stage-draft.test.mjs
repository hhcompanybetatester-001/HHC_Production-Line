import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkflowFixture, configuration, users } from './helpers/project-workflow-fixture.mjs';
import { randomUUID } from 'node:crypto';
test('assignee drafts persist privately, reject stale tabs and clear only after accepted submission', async () => {
 const fx=await createWorkflowFixture();
 try{
  const id=randomUUID(), cfg=configuration(), stage=cfg.stages[0].id;
  const q=(user,sql,args)=>fx.as(user,async tx=>(await tx.query(sql,args)).rows[0].v);
  const cmd=(u,v,a,p)=>q(u,'select public.uat_workflow_command($1,$2,$3,$4,$5) v',[id,v,a,p,randomUUID()]);
  const read=u=>q(u,'select public.uat_workflow_stage_draft_read($1,$2) v',[id,stage]);
  const save=(u,v,b)=>q(u,'select public.uat_workflow_stage_draft_save($1,$2,$3,$4) v',[id,stage,v,b]);
  const c=await cmd(users.planner,0,'create',{config:cfg});
  const active=await cmd(users.planner,c.version,'start',{});
  assert.deepEqual(await read(users.author),{version:0,body:''});
  await assert.rejects(read(users.reviewA),e=>e.code==='42501');
  await assert.rejects(save(users.reviewA,0,'other'),e=>e.code==='42501');
  assert.equal((await save(users.author,0,'my draft')).version,1);
  assert.equal((await save(users.author,0,'my draft')).version,1);
  await assert.rejects(save(users.author,0,'stale'),e=>e.code==='PT409');
  assert.equal((await read(users.author)).body,'my draft');
  await assert.rejects(cmd(users.author,active.version,'submit',{stage_id:stage,body:'',artifact_ids:[]}));
  assert.equal((await read(users.author)).body,'my draft');
  const submitted=await cmd(users.author,active.version,'submit',{stage_id:stage,body:'my final',artifact_ids:[]});
  assert.equal(submitted.runtime.stages[0].submissions[0].body,'my final');
  assert.equal(Number((await fx.db.query('select count(*) from uat_private.workflow_stage_draft')).rows[0].count),0);
 }finally{await fx.db.close();}
});
