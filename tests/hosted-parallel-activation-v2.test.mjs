import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createWorkflowFixture,configuration,users } from './helpers/project-workflow-fixture.mjs';

test('serial activation exposes capability to existing creators without changing ACL',async t=>{
  const f=await createWorkflowFixture();t.after(()=>f.db.close());
  for(const file of ['phase041-parallel-handoff-evidence.sql','hosted-parallel-engine-atomic-v2.sql'])
    await f.db.exec(await readFile(new URL('../release-candidates/'+file,import.meta.url),'utf8'));
  const before=(await f.db.query(`select oid,proowner,proacl::text from pg_proc
    where oid in ('public.uat_workflow_command(uuid,bigint,text,jsonb,uuid)'::regprocedure,
                  'public.uat_workflow_context()'::regprocedure) order by oid`)).rows;
  assert.equal((await f.rpc(users.planner,'context')).final_parallel_launch,undefined);
  const config=configuration(),graphic={...structuredClone(config.stages[0]),id:randomUUID(),stage_type:'graphic',
    completion_mode:'review',depends_on:[],reviewers:[{id:randomUUID(),reviewer_id:users.reviewA,backup_id:null}]};
  config.delivery_on='2026-11-25';config.workflow_kind='planner_parallel_v1';config.stage_flow='dependencies';config.stages=[graphic];
  const id=randomUUID(),key=randomUUID(),payload={config,expected_actor_id:users.planner};
  await assert.rejects(f.command(users.planner,id,0,'launch_parallel',payload,key));
  const activation=await readFile(new URL('../release-candidates/hosted-parallel-activation-v2.sql',import.meta.url),'utf8');
  // This component fixture has no HR receiver. The exact candidate must fail
  // closed before mutation; the remaining test adapts this one preflight only
  // and is not HR-pair or hosted-installation evidence.
  await assert.rejects(f.db.exec(activation),/parallel_hr_receiver_mismatch/);await f.db.exec('rollback');
  assert.equal((await f.rpc(users.planner,'context')).final_parallel_launch,undefined);
  const hrCheck=/  -- BEGIN HR RECEIVER TARGET CHECK\n[\s\S]*?  -- END HR RECEIVER TARGET CHECK\n/;
  assert.equal((activation.match(hrCheck)??[]).length,1);
  await f.db.exec(activation.replace(hrCheck,''));
  assert.deepEqual((await f.db.query(`select oid,proowner,proacl::text from pg_proc
    where oid in ('public.uat_workflow_command(uuid,bigint,text,jsonb,uuid)'::regprocedure,
                  'public.uat_workflow_context()'::regprocedure) order by oid`)).rows,before);
  assert.equal((await f.rpc(users.planner,'context')).final_parallel_launch,true);
  assert.equal((await f.rpc(users.author,'context')).final_parallel_launch,false);
  const directId=randomUUID();await assert.rejects(f.command(users.planner,directId,0,'create',{config}));
  assert.equal((await f.db.query('select count(*)::int n from uat_private.workflow_project where id=$1',[directId])).rows[0].n,0);
  const hashes=(await f.db.query(`select proname,md5(prosrc) hash from pg_proc where oid in
    ('public.uat_workflow_command(uuid,bigint,text,jsonb,uuid)'::regprocedure,
     'public.uat_workflow_context()'::regprocedure) order by proname`)).rows;
  console.log('ACTIVATED_FUNCTION_HASHES',JSON.stringify(hashes));
  const launched=await f.command(users.planner,id,0,'launch_parallel',payload,key);
  assert.equal(launched.status,'active');assert.equal(launched.version,2);
  assert.equal((await f.command(users.planner,id,0,'launch_parallel',payload,key)).version,2);
  const history=(await f.db.query('select count(*)::int n from uat_private.workflow_event where project_id=$1',[id])).rows[0].n;
  await f.db.exec(await readFile(new URL('../release-candidates/hosted-parallel-deactivation-v2.sql',import.meta.url),'utf8'));
  assert.equal((await f.rpc(users.planner,'context')).final_parallel_launch,undefined);
  await assert.rejects(f.command(users.planner,id,0,'launch_parallel',payload,key));
  assert.equal((await f.db.query('select status from uat_private.workflow_project where id=$1',[id])).rows[0].status,'active');
  assert.equal((await f.db.query('select count(*)::int n from uat_private.workflow_event where project_id=$1',[id])).rows[0].n,history);
});
