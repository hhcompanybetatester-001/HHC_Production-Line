import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

// Synthetic component only. The real central target verifier is not supplied by
// this test; its test double is explicitly confined to the in-memory database.
const migration=new URL('../release/production/sql/20261204130000_initial_member_candidate.sql',import.meta.url);
// An explicit alternate fixture is useful for an isolated checkout without a
// duplicate node_modules installation; it must be independently byte-verified.
const fixtureModule=process.env.PL_FIXTURE_MODULE?pathToFileURL(process.env.PL_FIXTURE_MODULE):new URL('./helpers/project-workflow-fixture.mjs',import.meta.url);
const {createWorkflowFixture,users}=await import(fixtureModule.href);

test('initial PL membership requires verified approval, is dormant, and replay preserves identity',async t=>{
  const f=await createWorkflowFixture();t.after(()=>f.db.close());
  await f.db.exec(await readFile(migration,'utf8'));
  const request=randomUUID(),subject=randomUUID(),receipt=randomUUID();
  const actor=users.admin,employee='EMP-SYNTHETIC-1';
  await f.db.query('insert into auth.users(id) values($1)',[subject]);
  await f.db.exec('update uat_private.access_provisioning_config set managed=true');
  const invoke=()=>f.db.transaction(async tx=>{
    await tx.query("select set_config('request.jwt.claim.sub',$1,true)",[actor]);
    return (await tx.query('select uat_private.pl_initial_member($1) as value',[request])).rows[0].value;
  });
  await assert.rejects(invoke,/authority_unavailable/);
  assert.equal((await f.db.query('select count(*)::int n from public.uat_members where user_id=$1',[subject])).rows[0].n,0);

  // TEST ONLY: model the agreed target-verifier seam; not a central authority
  // implementation and not evidence of signed sessions or lock ordering.
  await f.db.exec(`create schema if not exists hhc_admin;
    create table uat_private.test_onboarding_authority(request_id uuid primary key, actor_id uuid not null, facts jsonb not null, approved boolean not null);
    create function hhc_admin.pl_initial_member_context(p_request uuid) returns jsonb language sql volatile set search_path='' as $$
      select facts from uat_private.test_onboarding_authority where request_id=p_request and actor_id=auth.uid() and approved $$;`);
  const facts={requestId:request,state:'approved',bindingStatus:'bound',employmentState:'active',
    subjectId:subject,employeeId:employee,receiptId:receipt,proposalVersion:1,sourceVersion:2,
    tenantId:randomUUID(),hrEmployeeId:randomUUID(),directoryVersion:'synthetic:1',
    displayName:'Synthetic person',department:'Synthetic team'};
  await f.db.query('insert into uat_private.test_onboarding_authority values ($1,$2,$3::jsonb,true)',[request,actor,JSON.stringify(facts)]);
  await f.db.query("update uat_private.test_onboarding_authority set facts=facts||'{\"unexpected\":true}'::jsonb where request_id=$1",[request]);
  await assert.rejects(invoke,/onboarding_forbidden/);
  await f.db.query("update uat_private.test_onboarding_authority set facts=facts-'unexpected' where request_id=$1",[request]);
  const first=await invoke(),replay=await invoke();
  assert.deepEqual(replay,first);
  const member=(await f.db.query('select active,deleted_at,system_role,planner_role,planner_tabs,planner_person_id,can_assign_tasks from public.uat_members where user_id=$1',[subject])).rows[0];
  // The existing uat_member_planner_identity trigger generates this separate
  // native person identifier; it is not the opaque connector ID.
  assert.deepEqual(member,{active:false,deleted_at:null,system_role:'user',planner_role:'none',planner_tabs:[],planner_person_id:'acct-'+subject,can_assign_tasks:false});
  const effective=(await f.db.query('select uat_private.access_entitlements(m) as roles from public.uat_members m where user_id=$1',[subject])).rows[0].roles;
  assert.deepEqual(effective,[]);
  const identity=await f.db.query('select external_subject,user_id,source_version::int from uat_private.access_provisioning_identity where user_id=$1',[subject]);
  assert.equal(identity.rows.length,1);
  assert.equal(identity.rows[0].user_id,subject);
  assert.equal(identity.rows[0].source_version,1);
  assert.match(identity.rows[0].external_subject,/^[0-9a-f]{64}$/);
  assert.notEqual(identity.rows[0].external_subject,subject);
  assert.notEqual(identity.rows[0].external_subject,employee);
  assert.equal((await f.db.query('select count(*)::int n from uat_private.pl_initial_member_receipt')).rows[0].n,1);
  await f.db.query("update uat_private.test_onboarding_authority set facts=jsonb_set(facts,'{employeeId}',to_jsonb('EMP-SYNTHETIC-OTHER'::text)) where request_id=$1",[request]);
  await assert.rejects(invoke,/onboarding_conflict/);
  await f.db.query('update uat_private.test_onboarding_authority set facts=$2::jsonb where request_id=$1',[request,JSON.stringify({...facts,tenantId:randomUUID()})]);
  await assert.rejects(invoke,/onboarding_conflict/);
  await f.db.query('update uat_private.test_onboarding_authority set facts=$2::jsonb where request_id=$1',[request,JSON.stringify({...facts,proposalVersion:2,sourceVersion:3})]);
  await assert.rejects(invoke,/onboarding_conflict/);
  await f.db.query('update uat_private.test_onboarding_authority set approved=false where request_id=$1',[request]);
  await assert.rejects(invoke,/onboarding_forbidden/);
  assert.equal((await f.db.query('select count(*)::int n from uat_private.pl_initial_member_receipt')).rows[0].n,1);
  // A second approval must never silently rebind the same source identity to a
  // different employee, even when a central test double says it is approved.
  const otherRequest=randomUUID(),otherFacts={...facts,requestId:otherRequest,employeeId:'EMP-SYNTHETIC-OTHER',receiptId:randomUUID()};
  await f.db.query('insert into uat_private.test_onboarding_authority values ($1,$2,$3::jsonb,true)',[otherRequest,actor,JSON.stringify(otherFacts)]);
  const invokeOther=()=>f.db.transaction(async tx=>{
    await tx.query("select set_config('request.jwt.claim.sub',$1,true)",[actor]);
    return tx.query('select uat_private.pl_initial_member($1)',[otherRequest]);
  });
  await assert.rejects(invokeOther,/onboarding_conflict/);
  assert.equal((await f.db.query('select count(*)::int n from uat_private.pl_initial_member_receipt')).rows[0].n,1);
  // An existing member with an entitlement but no exact mapping must not be
  // repaired, cleared or rebound by initial onboarding.
  const preexisting=users.author,unmappedRequest=randomUUID();
  await f.db.query("insert into uat_private.workflow_planner_entitlement(user_id,enabled,source) values($1,true,'test')",[preexisting]);
  const unmapped={...facts,requestId:unmappedRequest,subjectId:preexisting,employeeId:'EMP-SYNTHETIC-EXISTING',receiptId:randomUUID(),tenantId:randomUUID(),hrEmployeeId:randomUUID()};
  await f.db.query('insert into uat_private.test_onboarding_authority values ($1,$2,$3::jsonb,true)',[unmappedRequest,actor,JSON.stringify(unmapped)]);
  await assert.rejects(()=>f.db.transaction(async tx=>{
    await tx.query("select set_config('request.jwt.claim.sub',$1,true)",[actor]);
    return tx.query('select uat_private.pl_initial_member($1)',[unmappedRequest]);
  }),/onboarding_conflict/);
  assert.equal((await f.db.query('select enabled from uat_private.workflow_planner_entitlement where user_id=$1',[preexisting])).rows[0].enabled,true);
  // A verified existing exact pair retains its connector ID and rights; the
  // command only records the approved linkage and is idempotent.
  const existingSubject=randomUUID(),existingRequest=randomUUID(),existingExternal='synthetic-existing-opaque';
  await f.db.query('insert into auth.users(id) values($1)',[existingSubject]);
  await f.db.query("insert into public.uat_members(user_id,full_name,department,active,system_role,planner_role,planner_tabs,can_assign_tasks) values($1,'Existing synthetic','Synthetic',false,'user','none',array[]::text[],false)",[existingSubject]);
  await f.db.query('insert into uat_private.access_provisioning_identity(external_subject,user_id) values($1,$2)',[existingExternal,existingSubject]);
  const existingFacts={...facts,requestId:existingRequest,subjectId:existingSubject,employeeId:'EMP-SYNTHETIC-PAIR',receiptId:randomUUID(),tenantId:randomUUID(),hrEmployeeId:randomUUID()};
  await f.db.query('insert into uat_private.test_onboarding_authority values ($1,$2,$3::jsonb,true)',[existingRequest,actor,JSON.stringify(existingFacts)]);
  const invokeExisting=()=>f.db.transaction(async tx=>{
    await tx.query("select set_config('request.jwt.claim.sub',$1,true)",[actor]);
    return (await tx.query('select uat_private.pl_initial_member($1) as value',[existingRequest])).rows[0].value;
  });
  assert.deepEqual(await invokeExisting(),await invokeExisting());
  assert.equal((await f.db.query('select external_subject from uat_private.access_provisioning_identity where user_id=$1',[existingSubject])).rows[0].external_subject,existingExternal);
  // A dormant pre-existing mapping is not usable for managed planner access
  // when its native person ID is invalid. Denial must not repair either row or
  // create a receipt.
  const badSubject=randomUUID(),badRequest=randomUUID(),badExternal='synthetic-invalid-person';
  await f.db.query('insert into auth.users(id) values($1)',[badSubject]);
  await f.db.query("insert into public.uat_members(user_id,full_name,department,active,system_role,planner_role,planner_tabs,planner_person_id,can_assign_tasks) values($1,'Invalid synthetic','Synthetic',false,'user','none',array[]::text[],'bad person',false)",[badSubject]);
  await f.db.query('insert into uat_private.access_provisioning_identity(external_subject,user_id) values($1,$2)',[badExternal,badSubject]);
  const badFacts={...facts,requestId:badRequest,subjectId:badSubject,employeeId:'EMP-SYNTHETIC-BAD',receiptId:randomUUID(),tenantId:randomUUID(),hrEmployeeId:randomUUID()};
  await f.db.query('insert into uat_private.test_onboarding_authority values ($1,$2,$3::jsonb,true)',[badRequest,actor,JSON.stringify(badFacts)]);
  const beforeBad=(await f.db.query('select to_jsonb(m) as member,to_jsonb(i) as mapping from public.uat_members m join uat_private.access_provisioning_identity i using(user_id) where m.user_id=$1',[badSubject])).rows[0];
  const beforeCount=(await f.db.query('select count(*)::int n from uat_private.pl_initial_member_receipt')).rows[0].n;
  await assert.rejects(()=>f.db.transaction(async tx=>{
    await tx.query("select set_config('request.jwt.claim.sub',$1,true)",[actor]);
    return tx.query('select uat_private.pl_initial_member($1)',[badRequest]);
  }),/onboarding_conflict/);
  assert.deepEqual((await f.db.query('select to_jsonb(m) as member,to_jsonb(i) as mapping from public.uat_members m join uat_private.access_provisioning_identity i using(user_id) where m.user_id=$1',[badSubject])).rows[0],beforeBad);
  assert.equal((await f.db.query('select count(*)::int n from uat_private.pl_initial_member_receipt')).rows[0].n,beforeCount);
  await assert.rejects(()=>f.db.query('delete from uat_private.pl_initial_member_receipt where request_id=$1',[request]),/immutable_provisioning_record/);
  const acl=(await f.db.query("select has_function_privilege('authenticated','uat_private.pl_initial_member(uuid)','EXECUTE') as user_call,has_table_privilege('authenticated','uat_private.pl_initial_member_receipt','SELECT') as user_read")).rows[0];
  assert.deepEqual(acl,{user_call:false,user_read:false});
});
