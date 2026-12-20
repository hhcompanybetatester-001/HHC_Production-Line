import {createWorkflowFixture,users} from './helpers/project-workflow-fixture.mjs';
import {readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
const f=await createWorkflowFixture();
try{
 const sql=await readFile('tools/prepare-content-lead.sql','utf8');
 await f.db.exec("create schema hhc_admin;create table hhc_admin.jd_native_access(subject_id uuid,application_id text,employee_id text);");
 await f.db.query("insert into hhc_admin.jd_native_access values($1,'production','hhc999'),($2,'hr','hhc998')",[users.author,users.backup]);
 await f.db.query("update public.uat_members set system_role='user',planner_role='team',can_assign_tasks=false where user_id=$1",[users.author]);
 const grant=code=>f.db.transaction(async tx=>{
  if(code)await tx.query("select set_config('hhc.confirmed_content_lead',$1,true)",[code]);
  await tx.exec(sql);
 });
 await assert.rejects(grant(null),{code:'42501'});
 await assert.rejects(grant('hhc998'),{code:'P0002'});
 await grant('hhc999');await grant('hhc999');
 const r=await f.db.query("select user_id,system_role,can_assign_tasks from public.uat_members join uat_private.workflow_planner_entitlement using(user_id) where source='jd:content-lead'");
 assert.deepEqual(r.rows,[{user_id:users.author,system_role:'user',can_assign_tasks:false}]);
 console.log('PASS planner-only, missing/other app rejected, idempotent');
}finally{await f.db.close()}