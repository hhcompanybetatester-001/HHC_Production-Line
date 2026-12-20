// Run from the PL repository with node tests/pl-flow.mjs. Synthetic text only.
import {createWorkflowFixture, configuration, users as u, videoTemplateConfiguration} from './helpers/project-workflow-fixture.mjs';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
let db, phase='setup';
try {
 const f=await createWorkflowFixture(); db=f.db; const {rpc,command}=f;
 const mark=x=>{phase=x;console.log(x)};
 mark('publish template');
 const tid=randomUUID();
 await rpc(u.admin,'template_write',[tid,0,'save',videoTemplateConfiguration(),randomUUID()]);
 await rpc(u.admin,'template_write',[tid,1,'publish',{},randomUUID()]);
 const applied=await rpc(u.planner,'template_apply',[tid,1,{Pod:u.author,Editor:u.successor,Lead:u.reviewA}]);
 const dates=(await db.query("select d::text as starts_on,(d+7)::text as delivery_on from (select (now() at time zone 'Asia/Bangkok')::date d) x")).rows[0];
 const cfg={...configuration(),...dates,stages:applied.stages,template_source:applied.template,workflow_kind:'video_phase1',required_window_days:7};
 mark('plan');
 let p=await command(u.planner,randomUUID(),0,'create',{config:cfg});
 const stage=()=>p.runtime.stages[p.runtime.current_index];
 const act=async (who,verb,args={})=>{p=await command(who,p.id,p.version,verb,args)};
 const submit=(who,body)=>act(who,'submit',{stage_id:stage().id,body,artifact_ids:[]});
 const vote=(decision,reason='')=>{const r=stage().rounds.at(-1);return act(u.reviewA,'decide',{stage_id:stage().id,round_id:r.id,slot_id:r.slots[0].id,decision,reason})};
 const queue=async (who,key='active')=>{
   const page=await rpc(who,'list');
   const owned=t=>t.project_id===p.id;
   const result=page.production_tasks_v2[key].filter(owned);
   // The current workflow inbox consumes tasks. Verify this same handoff in both feeds.
   if(key==='active') {
     const keys=list=>list.map(t=>[t.kind,t.stage_id]).sort();
     assert.deepEqual(keys(page.tasks.filter(owned)),keys(result),'inbox / tasks_v2 divergence');
   }
   return result;
 };
 await act(u.planner,'start');
 mark('My Task');
 assert.deepEqual((await queue(u.author)).map(t=>t.stage_type),['video_pod']);
 assert.equal((await queue(u.successor)).length,0);
 mark('lead review');
 await submit(u.author,'Synthetic Pod');
 assert.deepEqual((await queue(u.reviewA)).map(t=>t.kind),['review']);
 await vote('approve');
 mark('footage');
 assert.equal(stage().id,p.runtime.stages[1].id);
 await submit(u.author,'Synthetic footage ready');
 assert.deepEqual((await queue(u.successor)).map(t=>t.stage_type),['editor']);
 mark('edit');
 await submit(u.successor,'Synthetic cut 1');
 await vote('return','Please shorten');
 assert.equal(stage().rounds[0].status,'returned');
 assert.equal((await queue(u.successor))[0].previous_submission_id,stage().submissions[0].id);
 mark('revision');
 await submit(u.successor,'Synthetic cut 2');
 assert.equal(stage().submissions.at(-1).revision,2);
 await vote('approve');
 assert.equal(p.status,'closed');
 assert.equal((await queue(u.successor)).length,0);
 assert.equal((await queue(u.reviewA)).length,0);
 assert.equal(p.runtime.stages[2].approved_revision_id,p.runtime.stages[2].submissions[1].id);
 assert.deepEqual((await queue(u.successor,'completed')).map(t=>t.revision).sort(),[1,2]);
 assert.equal((await queue(u.reviewA,'completed')).filter(t=>t.kind==='review').length,3);
 mark('PASS video task flow with 2 revisions, 3 decisions');
} catch(e){console.error(phase, e.code || e.name);process.exitCode=1;}
finally{if(db){await db.close();console.log('closed in-memory db')}}
