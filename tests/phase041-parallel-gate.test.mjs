import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createWorkflowFixture, configuration, users } from './helpers/project-workflow-fixture.mjs';

test('the native 041 command rejects an unactivated parallel create', async t => {
  const f=await createWorkflowFixture({includeMigration:name=>name<'20261202090000'});
  t.after(()=>f.db.close());
  // Recreate the observed hosted body in this isolated fixture. The private
  // can-plan helper here models only the legacy admin/co_admin actors; it is
  // not a proof of the hosted entitlement, identity or session checks.
  const source=await readFile(new URL('../supabase/migrations/20261125025500_uat_workflow_dependencies.sql',import.meta.url),'utf8');
  let command=/create or replace function public\.uat_workflow_command\([\s\S]*?\nend \$\$;/i.exec(source)?.[0];
  assert.ok(command);
  command=command.replace("  -- The receipt lock is always acquired before the project lock, including first creation.\n",'')
    .replace("if m.system_role not in ('admin','co_admin') then",'if not uat_private.wf_can_plan(m) then');
  await f.db.exec(`create function uat_private.wf_can_plan(m public.uat_members) returns boolean language sql stable
    as $$ select m.system_role in ('admin','co_admin') $$;`);
  await f.db.exec(command);
  assert.equal((await f.db.query("select md5(prosrc) v from pg_proc where oid='public.uat_workflow_command(uuid,bigint,text,jsonb,uuid)'::regprocedure")).rows[0].v,
    '9e5cb1754bc1f407bf9e20466564a68e');
  const c=configuration();
  c.workflow_kind='planner_parallel_v1'; c.stage_flow='dependencies';
  c.stages=[{...c.stages[0],stage_type:'graphic',completion_mode:'review',depends_on:[],reviewers:[c.stages[0].reviewers[0]]}];
  // Reproduce an already-committed native retry from before gate installation.
  const existing=randomUUID(),key=randomUUID();
  const created=await f.command(users.planner,existing,0,'create',{config:c},key);
  const before=(await f.db.query(`select oid,proowner,proacl::text from pg_proc
    where oid='public.uat_workflow_command(uuid,bigint,text,jsonb,uuid)'::regprocedure`)).rows[0];
  const candidate=await readFile(new URL('../release-candidates/phase041-parallel-closed-gate.sql',import.meta.url),'utf8');
  await f.db.exec(candidate);
  assert.deepEqual((await f.db.query(`select oid,proowner,proacl::text from pg_proc
    where oid='public.uat_workflow_command(uuid,bigint,text,jsonb,uuid)'::regprocedure`)).rows[0],before);
  const id=randomUUID();
  await assert.rejects(f.command(users.planner,id,0,'launch_parallel',{config:c}));
  await assert.rejects(f.command(users.planner,id,0,'create',{config:c}));
  assert.equal((await f.db.query('select count(*)::int n from uat_private.workflow_project where id=$1',[id])).rows[0].n,0);
  await assert.rejects(f.command(users.planner,existing,0,'create',{config:c},key));
  const stripped=structuredClone(c);delete stripped.workflow_kind;
  await assert.rejects(f.command(users.planner,existing,created.version,'save_draft',{config:stripped}));
  assert.equal((await f.db.query('select version from uat_private.workflow_project where id=$1',[existing])).rows[0].version,created.version);
  const legacy=configuration(),legacyId=randomUUID();
  const legacyCreated=await f.command(users.planner,legacyId,0,'create',{config:legacy});
  assert.equal(legacyCreated.status,'draft');
  await assert.rejects(f.command(users.planner,legacyId,legacyCreated.version,'save_draft',{config:c}));
  assert.equal((await f.db.query('select version from uat_private.workflow_project where id=$1',[legacyId])).rows[0].version,legacyCreated.version);
  await assert.rejects(f.db.exec(candidate),/phase041_command_source_mismatch/);
  await f.db.exec('rollback');
});
