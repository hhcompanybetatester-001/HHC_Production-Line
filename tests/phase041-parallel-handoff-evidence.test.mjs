import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createWorkflowFixture, configuration, users } from './helpers/project-workflow-fixture.mjs';

// This focused fixture inserts synthetic native events to exercise the trigger.
// The engine's real parallel submit and HR receiver require separate paired tests.
test('041 handoff correction preserves legacy and rejects inconsistent parallel evidence', async t => {
  const f = await createWorkflowFixture({ includeMigration: name => name < '20261202090000' });
  t.after(() => f.db.close());
  const project = randomUUID(), cfg = configuration();
  let p = await f.command(users.planner, project, 0, 'create', { config: cfg });
  p = await f.command(users.planner, project, p.version, 'start', {});
  const before = (await f.db.query(`select oid,proowner,proacl::text,prosrc from pg_proc
    where oid='uat_private.capture_workflow_evidence_events()'::regprocedure`)).rows[0];
  const snapshot = (await f.db.query('select * from uat_private.workflow_evidence_event where project_id=$1 order by source_event_seq,source_ordinal',[project])).rows;
  const candidate = await readFile(new URL('../release-candidates/phase041-parallel-handoff-evidence.sql', import.meta.url),'utf8');
  await f.db.exec('alter table uat_private.workflow_event disable trigger capture_workflow_evidence_events');
  await assert.rejects(f.db.exec(candidate), /phase041_capture_trigger_mismatch/);
  await f.db.exec('rollback');
  await f.db.exec('alter table uat_private.workflow_event enable trigger capture_workflow_evidence_events');
  await f.db.exec(candidate);
  const after = (await f.db.query(`select oid,proowner,proacl::text,prosrc from pg_proc
    where oid='uat_private.capture_workflow_evidence_events()'::regprocedure`)).rows[0];
  assert.equal(after.oid,before.oid);assert.equal(after.proowner,before.proowner);assert.equal(after.proacl,before.proacl);
  assert.notEqual(after.prosrc,before.prosrc);
  assert.deepEqual((await f.db.query('select * from uat_private.workflow_evidence_event where project_id=$1 order by source_event_seq,source_ordinal',[project])).rows,snapshot);
  await assert.rejects(f.db.exec(candidate), /phase041_capture_source_mismatch/);
  // The candidate starts a transaction; a preflight failure needs an explicit rollback.
  await f.db.exec('rollback');

  const plot=randomUUID(), film=randomUUID(), edit=randomUUID(), revision=randomUUID();
  const plan={workflow_kind:'planner_parallel_v1',stages:[
    {id:plot,stage_type:'plot',completion_mode:'review',assignee_id:users.author,reviewers:[]},
    {id:film,stage_type:'filming',completion_mode:'submit',assignee_id:users.successor,reviewers:[]},
    {id:edit,stage_type:'editing',completion_mode:'review',assignee_id:users.author,depends_on:[film],reviewers:[]},
  ]};
  await f.db.query("update uat_private.workflow_project set plan=$2::jsonb,config=config||jsonb_build_object('workflow_kind','planner_parallel_v1') where id=$1",[project,JSON.stringify(plan)]);
  // Match wf_submit: both inserts are sequential SPI statements inside one
  // top-level statement, rather than a data-modifying CTE snapshot.
  await f.db.exec(`create function pg_temp.emit_parallel_pair(project uuid,actor uuid,film uuid,edit uuid,rev uuid,recipient uuid)
    returns uuid language plpgsql as $$ declare result uuid; begin
      insert into uat_private.workflow_event(project_id,actor_id,actor_name,type,detail)
      values(project,actor,'Synthetic','submitted',jsonb_build_object('stage_id',film,'revision_id',rev,'revision',1,'completion_mode','submit'));
      insert into uat_private.workflow_event(project_id,actor_id,actor_name,type,detail)
      values(project,actor,'Synthetic','handoff',jsonb_build_object('stage_id',film,'stage_type','filming',
        'completion_mode','submit','revision_id',rev,'next_stage_id',edit,'assignee_id',recipient)) returning id into result;
      return result;
    end $$`);
  const insertPair=async (actor,recipient,rev=revision)=>f.db.query(
    'select pg_temp.emit_parallel_pair($1,$2,$3,$4,$5,$6) id',[project,actor,film,edit,rev,recipient]);
  const handoff=(await insertPair(users.successor,users.author)).rows[0].id;
  const evidence=(await f.db.query('select source_ordinal,event_type,actor_id,actor_workflow_role,recipient_id,stage_id from uat_private.workflow_evidence_event where source_event_id=$1',[handoff])).rows;
  assert.equal(evidence.length,1);
  assert.deepEqual(evidence[0],{source_ordinal:0,event_type:'work_assigned',actor_id:users.successor,
    actor_workflow_role:'contributor',recipient_id:users.author,stage_id:edit});
  assert.equal((await f.db.query(`select count(*)::int n from uat_private.workflow_evidence_event
    where project_id=$1 and submission_id=$2 and event_type='review_assigned'`,[project,revision])).rows[0].n,0);
  const plotHandoff=(await f.db.query(`insert into uat_private.workflow_event(project_id,actor_id,actor_name,type,detail)
    values($1,$2,'Synthetic','handoff',jsonb_build_object('stage_id',$3::text,'next_stage_id',$4::text,'assignee_id',$5::text)) returning id`,
    [project,users.reviewA,plot,film,users.successor])).rows[0].id;
  assert.equal((await f.db.query('select actor_workflow_role from uat_private.workflow_evidence_event where source_event_id=$1',[plotHandoff])).rows[0].actor_workflow_role,'reviewer');
  const counts=async ()=>(await f.db.query(`select (select count(*) from uat_private.workflow_event where project_id=$1)::int source,
    (select count(*) from uat_private.workflow_evidence_event where project_id=$1)::int evidence`,[project])).rows[0];
  const prior=await counts();
  await assert.rejects(insertPair(users.backup,users.author,randomUUID()),/parallel_handoff_evidence_mismatch/);
  await assert.rejects(insertPair(users.successor,users.backup,randomUUID()),/parallel_handoff_evidence_mismatch/);
  await assert.rejects(f.db.query(`insert into uat_private.workflow_event(project_id,actor_id,actor_name,type,detail)
    values($1,$2,'Synthetic','handoff',jsonb_build_object('stage_id',$3::text,'stage_type','filming',
      'completion_mode','submit','revision_id',$4::text,'next_stage_id',$5::text,'assignee_id',$6::text))`,
    [project,users.successor,film,randomUUID(),edit,users.author]),/parallel_handoff_evidence_mismatch/);
  const malformed=structuredClone(plan);delete malformed.stages[1].completion_mode;
  await f.db.query('update uat_private.workflow_project set plan=$2::jsonb where id=$1',[project,JSON.stringify(malformed)]);
  await assert.rejects(f.db.query(`insert into uat_private.workflow_event(project_id,actor_id,actor_name,type,detail)
    values($1,$2,'Synthetic','handoff',jsonb_build_object('stage_id',$3::text,'next_stage_id',$4::text,'assignee_id',$5::text))`,
    [project,users.successor,film,edit,users.author]),/parallel_handoff_evidence_mismatch/);
  await assert.rejects(insertPair(users.successor,users.author,randomUUID()),/parallel_handoff_evidence_mismatch/);
  malformed.stages[1].completion_mode='review';
  await f.db.query('update uat_private.workflow_project set plan=$2::jsonb where id=$1',[project,JSON.stringify(malformed)]);
  await assert.rejects(insertPair(users.successor,users.author,randomUUID()),/parallel_handoff_evidence_mismatch/);
  const noKind=structuredClone(plan);delete noKind.workflow_kind;
  await f.db.query('update uat_private.workflow_project set plan=$2::jsonb where id=$1',[project,JSON.stringify(noKind)]);
  await assert.rejects(insertPair(users.successor,users.author,randomUUID()),/parallel_handoff_evidence_mismatch/);
  await f.db.query('update uat_private.workflow_project set plan=$2::jsonb where id=$1',[project,JSON.stringify(plan)]);
  assert.deepEqual(await counts(),prior);

  // Existing non-parallel handoffs keep their original reviewer attribution.
  await f.db.query("update uat_private.workflow_project set plan=plan-'workflow_kind',config=config-'workflow_kind' where id=$1",[project]);
  const legacy=(await f.db.query(`insert into uat_private.workflow_event(project_id,actor_id,actor_name,type,detail)
    values($1,$2,'Synthetic','handoff',jsonb_build_object('next_stage_id',$3::text,'assignee_id',$4::text)) returning id`,
    [project,users.reviewA,edit,users.author])).rows[0].id;
  assert.equal((await f.db.query('select actor_workflow_role from uat_private.workflow_evidence_event where source_event_id=$1',[legacy])).rows[0].actor_workflow_role,'reviewer');
});
