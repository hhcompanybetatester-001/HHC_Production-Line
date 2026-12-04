import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

// This test uses real PL SQL in PGlite. Central verification and JWT/session
// claims are synthetic. It is not a signed, central, native-PG or hosted test.
const fixtureModule=process.env.PL_FIXTURE_MODULE?pathToFileURL(process.env.PL_FIXTURE_MODULE):new URL('./helpers/project-workflow-fixture.mjs',import.meta.url);
const {createWorkflowFixture,configuration,users}=await import(fixtureModule.href);
const source=new URL('../release/production/sql/20261204120000_workflow_planner_managed.sql',import.meta.url);

test('ordinary assigned worker retains work after reviewed Creator grant and revoke',async t=>{
  const f=await createWorkflowFixture();t.after(()=>f.db.close());
  const actor=users.admin,target=users.author,external='synthetic-creator-connector';
  // A synthetic approved request adapter, confined to this disposable DB.
  // It proves the PL side only and does not implement central authority.
  await f.db.exec(`create schema if not exists hhc_admin;
    create table hhc_admin.test_creator_dispatch(request_id text primary key, revision bigint not null,
      actor uuid not null, target uuid not null, external_subject text not null, enabled boolean not null, expected_version text not null);
    create function hhc_admin.pl_creator_authority(text,text,text) returns jsonb language sql volatile set search_path='' as $$ select '{}'::jsonb $$;
    create function hhc_admin.pl_creator_check_authority(text,text,text) returns jsonb language sql volatile set search_path='' as $$ select jsonb_build_object('requestId',$2) $$;
    create function hhc_admin.pl_creator_native_request_check(p_request text,p_revision bigint,p_target uuid,p_external text,p_enabled boolean,p_version text,p_key text)
      returns void language plpgsql volatile set search_path='' as $$ begin
      if not exists(select 1 from hhc_admin.test_creator_dispatch d where d.request_id=p_request and d.revision=p_revision
        and d.actor=auth.uid() and d.target=p_target and d.external_subject=p_external and d.enabled=p_enabled
        and d.expected_version=p_version and p_key=p_request) then raise exception 'synthetic authority denied' using errcode='42501'; end if;
    end $$;`);
  await f.db.query('insert into uat_private.access_provisioning_identity(external_subject,user_id) values($1,$2)',[external,target]);
  await f.db.exec('update uat_private.access_provisioning_config set managed=true');
  await f.db.exec(await readFile(source,'utf8'));
  const roles=(await f.db.query('select system_role,planner_role,planner_tabs from public.uat_members where user_id=$1',[target])).rows[0];
  assert.equal(roles.system_role,'user');assert.equal(roles.planner_role,'team');assert(roles.planner_tabs.includes('w'));

  // Create and start an assignment by another planner before granting Creator.
  const dates=(await f.db.query("select current_date::text as start_on,(current_date+25)::text as delivery_on")).rows[0];
  const config={...configuration(),starts_on:dates.start_on,delivery_on:dates.delivery_on};
  const assignedId=randomUUID();let assigned=await f.command(users.admin,assignedId,0,'create',{config});
  assigned=await f.command(users.admin,assignedId,assigned.version,'start',{});
  const before=(await f.rpc(target,'list')).tasks.filter(x=>x.project_id===assignedId);
  assert(before.length>0,'synthetic ordinary actor has assigned work');
  assert.equal((await f.rpc(target,'context')).can_create,false);
  await assert.rejects(f.command(target,randomUUID(),0,'create',{config}));

  const signed=async(request,enabled,version)=>{
    await f.db.query('insert into hhc_admin.test_creator_dispatch values($1,2,$2,$3,$4,$5,$6)',[request,actor,target,external,enabled,version]);
    return f.db.transaction(async tx=>{
      await tx.query("select set_config('request.jwt.claim.sub',$1,true)",[actor]);
      return (await tx.query('select uat_private.pl_creator_signed_command($1,2,$2,$3,$4,$5,$1) value',[request,target,external,enabled,version])).rows[0].value;
    });
  };
  const grant='access-'+randomUUID().replaceAll('-','');
  const granted=await signed(grant,true,'1');assert.equal(granted.outcome,'applied');assert.equal(granted.sourceVersion,'2');
  const replay=await f.db.transaction(async tx=>{
    await tx.query("select set_config('request.jwt.claim.sub',$1,true)",[actor]);
    return (await tx.query('select uat_private.pl_creator_signed_command($1,2,$2,$3,true,$4,$1) value',[grant,target,external,'1'])).rows[0].value;
  });
  assert.deepEqual(replay,granted);
  assert.equal((await f.rpc(target,'context')).can_create,true);
  const own=await f.command(target,randomUUID(),0,'create',{config});assert.equal(own.status,'draft');

  const revoke='access-'+randomUUID().replaceAll('-','');
  const revoked=await signed(revoke,false,'2');assert.equal(revoked.outcome,'applied');assert.equal(revoked.sourceVersion,'3');
  assert.equal((await f.rpc(target,'context')).can_create,false);
  await assert.rejects(f.command(target,randomUUID(),0,'create',{config}));
  const after=(await f.rpc(target,'list')).tasks.filter(x=>x.project_id===assignedId);
  assert.deepEqual(after.map(x=>[x.project_id,x.stage_id]),before.map(x=>[x.project_id,x.stage_id]));
});
