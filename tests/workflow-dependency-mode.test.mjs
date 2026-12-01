import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createWorkflowFixture, configuration, users, videoTemplateConfiguration } from './helpers/project-workflow-fixture.mjs';

test('dependency workflow starts graphic and filming together; editor waits only for configured inputs',async()=>{
 const fx=await createWorkflowFixture();
 const command=(user,id,version,act,data)=>fx.as(user,async tx=>(await tx.query(
   'select public.uat_workflow_command($1,$2,$3,$4,$5) v',[id,version,act,data,randomUUID()])).rows[0].v);
 try {
  for(const needsGraphic of [false,true]){
   const id=randomUUID(),cfg=configuration();cfg.stage_flow='dependencies';
   const [plot,shoot,edit]=cfg.stages; const graphic={...shoot,reviewers:[{...shoot.reviewers[0],id:randomUUID()}],id:randomUUID(),assignee_id:users.backup,title:'Graphic'};
   plot.depends_on=[];shoot.depends_on=[plot.id];graphic.depends_on=[plot.id];edit.depends_on=[shoot.id,...(needsGraphic?[graphic.id]:[])];
   edit.assignee_id=users.author;cfg.stages=[plot,shoot,graphic,edit];cfg.delivery_on='2026-11-27';
   let p=await command(users.planner,id,0,'create',{config:cfg});
   const cmd=async(user,act,data)=>{p=await command(user,id,p.version,act,data);};
   const approve=async(stage,user=users.reviewA)=>{
    const s=p.runtime.stages.find(x=>x.id===stage.id), r=s.rounds.at(-1),slot=r.slots.find(x=>x.reviewer_id===user);
    await cmd(user,'decide',{stage_id:s.id,round_id:r.id,slot_id:slot.id,decision:'approve'});
   };
   const submit=(stage,user)=>cmd(user,'submit',{stage_id:stage.id,body:'result '+stage.title,artifact_ids:[]});
   const status=stage=>p.runtime.stages.find(x=>x.id===stage.id).status;
   const list=user=>fx.as(user,async tx=>(await tx.query('select public.uat_workflow_list() v')).rows[0].v.tasks.filter(x=>x.project_id===id));
   await cmd(users.planner,'start',{});assert.equal(status(graphic),'waiting');
   await submit(plot,users.author);await approve(plot);await approve(plot,users.reviewB);
   assert.equal(status(shoot),'assigned');assert.equal(status(graphic),'assigned');
   assert.deepEqual((await list(users.backup)).map(x=>x.stage_id),[graphic.id]);
   assert.deepEqual((await list(users.successor)).map(x=>x.stage_id),[shoot.id]);
   await assert.rejects(command(users.backup,id,p.version,'submit',{stage_id:shoot.id,body:'wrong actor',artifact_ids:[]}));
   const shot=randomUUID();
   await fx.db.query(`insert into uat_private.workflow_artifact
     (id,project_id,stage_id,owner_id,path,filename,mime_type,byte_size,sha256_hex,uploaded,submitted)
     values($1,$2,$3,$4,$2::uuid::text||'/'||$1::uuid::text,'shoot.mp4','video/mp4',10,$5,true,false)`,
     [shot,id,shoot.id,users.successor,'a'.repeat(64)]);
   const access=user=>fx.as(user,async tx=>(await tx.query('select public.uat_workflow_artifact_read($1) v',[shot])).rows[0].v);
   await cmd(users.successor,'submit',{stage_id:shoot.id,body:'shoot selected footage',artifact_ids:[shot]});
   await assert.rejects(access(users.author),e=>e.code==='42501');
   assert.equal((await access(users.reviewA)).id,shot);
   await approve(shoot);
   assert.equal(status(edit),needsGraphic?'waiting':'assigned');
   if(needsGraphic) await assert.rejects(access(users.author),e=>e.code==='42501');
   else assert.equal((await access(users.author)).id,shot);
   await assert.rejects(access(users.backup),e=>e.code==='42501');
   await submit(graphic,users.backup);await approve(graphic);
   assert.equal(status(edit),'assigned');assert.equal((await access(users.author)).id,shot);
   assert.deepEqual((await list(users.author)).map(x=>x.stage_id),[edit.id]);
   await submit(edit,users.author);await approve(edit);assert.equal(p.status,'closed');
  }
  const bad=configuration();bad.stage_flow='dependencies';bad.stages[0].depends_on=[bad.stages[1].id];
  await assert.rejects(command(users.planner,randomUUID(),0,'create',{config:bad}));
 } finally {await fx.db.close();}
});

test('video phase 1 pattern remains an ordered source flow rather than dependency fan-out',async()=>{
 const fx=await createWorkflowFixture();
 try {
  const rpc=(user,name,args)=>fx.as(user,async tx=>(await tx.query(
    `select public.uat_workflow_${name}(${args.map((_,i)=>'$'+(i+1)).join(',')}) v`,args)).rows[0].v);
  const templateId=randomUUID();
  await rpc(users.admin,'template_write',[templateId,0,'save',videoTemplateConfiguration(),randomUUID()]);
  await rpc(users.admin,'template_write',[templateId,1,'publish',{},randomUUID()]);
  const applied=await rpc(users.planner,'template_apply',[templateId,1,{Pod:users.author,Editor:users.successor,Lead:users.reviewA}]);
  const config={...configuration(),title:'No video fan-out',starts_on:'2026-12-10',delivery_on:'2026-12-17',
    stages:applied.stages,template_source:applied.template,workflow_kind:'video_phase1',required_window_days:7,stage_flow:'dependencies'};
  config.stages[0].depends_on=[];
  config.stages[1].depends_on=[config.stages[0].id];
  config.stages[2].depends_on=[config.stages[1].id];
  const id=randomUUID();
  const draft=await rpc(users.planner,'command',[id,0,'create',{config},randomUUID()]);
  await assert.rejects(rpc(users.planner,'command',[id,draft.version,'start',{},randomUUID()]),error=>
    error.code==='22023'&&JSON.parse(error.detail).some(item=>item.field==='stage_flow'));
 } finally {await fx.db.close();}
});
