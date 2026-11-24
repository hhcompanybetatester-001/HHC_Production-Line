import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createWorkflowFixture, configuration, users } from './helpers/project-workflow-fixture.mjs';

test('KPI projection follows committed activity, scopes people and omits sensitive content', async () => {
  const {db,rpc,command} = await createWorkflowFixture();
  try {
    const start=async (user)=> {
      let p=await command(user,randomUUID(),0,'create',{config:configuration()});
      p=await command(user,p.id,p.version,'start',{});
      return command(users.author,p.id,p.version,'submit',{stage_id:p.runtime.stages[0].id,body:'PRIVATE_MEDICAL_TEXT',artifact_ids:[]});
    };
    let p=await start(users.planner);
    const other=await start(users.outsider);
    const s=p.runtime.stages[0], round=s.rounds[0], slot=round.slots[0];
    p=await command(users.reviewA,p.id,p.version,'decide',{stage_id:s.id,round_id:round.id,slot_id:slot.id,decision:'return',reason:'PRIVATE_RETURN_REASON'});
    const day=(await db.query("select (now() at time zone 'Asia/Bangkok')::date::text as day")).rows[0].day;
    const get=(actor, project=null, person=null, role=null)=>rpc(actor,'kpi',[day,day,project,person,role]);
    const x=await get(users.planner);
    assert.equal(x.rows.length,2);
    assert.ok(x.rows.every(y=>y.project_id===p.id));
    const submit=x.rows.find(y=>y.activity==='submitted');
    const review=x.rows.find(y=>y.activity==='returned');
    assert.equal(submit.actor_id,users.author);
    assert.equal(submit.baseline_due_on,s.submissions[0].baseline_due_on);
    assert.equal(submit.effective_due_on,s.submissions[0].due_on);
    assert.equal(submit.reviewer_wait_seconds,null);
    assert.ok(submit.work_elapsed_seconds>=0);
    assert.equal(review.actor_id,users.reviewA);
    assert.ok(review.reviewer_wait_seconds>=0);
    assert.equal(review.work_elapsed_seconds,null);
    assert.equal((await get(users.planner,null,users.reviewA,'reviewer')).rows.length,1);
    assert.deepEqual((await get(users.planner,null,users.author,'reviewer')).rows,[]);
    assert.equal((await get(users.admin)).rows.length,3);
    await assert.rejects(get(users.planner,other.id),{code:'42501'});
    await assert.rejects(get(users.author),{code:'42501'});
    await assert.rejects(get(users.noWork),{code:'42501'});
    assert.doesNotMatch(JSON.stringify(x),/PRIVATE|artifact_ids|feedback|decision_reason|brief/);
  } finally { await db.close(); }
});

test('KPI preserves baseline vs changed deadline and Bangkok day including legacy missing timing', async()=>{
  const {db,rpc,command}=await createWorkflowFixture();
  try {
    const p0=await command(users.planner,randomUUID(),0,'create',{config:configuration()});
    let p=await command(users.planner,p0.id,p0.version,'start',{});
    const stage=p.runtime.stages[0].id, initial=p.baseline.stages[0].work_due;
    p=await command(users.author,p.id,p.version,'request_extension',{stage_id:stage,proposed_due_on:'2026-11-04',reason:'PRIVATE_MEDICAL_REASON'});
    const extension=p.runtime.extensions[0];
    p=await command(users.planner,p.id,p.version,'decide_extension',{extension_id:extension.id,decision:'approve',reason:'PRIVATE_APPROVAL_REASON',expected_schedule_version:p.schedule_version,changes:[{stage_id:stage,work_due:'2026-11-04',review_due:'2026-11-05'}]});
    p=await command(users.author,p.id,p.version,'submit',{stage_id:stage,body:'PRIVATE_BODY',artifact_ids:[]});
    const day=(await db.query("select (now() at time zone 'Asia/Bangkok')::date::text as day")).rows[0].day;
    const exportFor=d=>rpc(users.planner,'kpi',[d,d,p.id,null,null]);
    const batch=await exportFor(day); assert.equal(batch.rows.length,3);
    const submitted=batch.rows.find(r=>r.activity==='submitted');
    assert.equal(submitted.baseline_due_on,initial);
    assert.equal(submitted.effective_due_on,'2026-11-04');
    assert.equal(submitted.dependency_delay_seconds,0);
    assert.equal(batch.rows.find(r=>r.activity==='extension_approved').approved_extension_due_on,'2026-11-04');
    assert.doesNotMatch(JSON.stringify(batch),/PRIVATE/);
    await db.query("update uat_private.workflow_event set created_at='2026-11-24 17:00:00+00' where id=$1",[submitted.activity_id]);
    assert.equal((await exportFor('2026-11-24')).rows.some(r=>r.activity_id===submitted.activity_id),false);
    assert.equal((await exportFor('2026-11-25')).rows.some(r=>r.activity_id===submitted.activity_id),true);
    await db.query("update uat_private.workflow_project set runtime=runtime #- '{stages,0,submissions,0,submitted_at}' where id=$1",[p.id]);
    const legacy=(await exportFor('2026-11-25')).rows.find(r=>r.activity_id===submitted.activity_id);
    assert.equal(legacy.timing_quality,'unknown_or_legacy');
    assert.equal(legacy.work_elapsed_seconds,null);
    await assert.rejects(rpc(users.planner,'kpi',['2026-01-01','2027-01-02',null,null,null]),{code:'22023'});
  } finally {await db.close();}
});
