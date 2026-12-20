import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

import { buildDatabaseFixture } from './release-fixture.mjs';
let db;

before(async () => {
  const migrations = new URL('HHC_SQL-Database/supabase/migrations/', await buildDatabaseFixture());
  db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(`
    create schema auth;
    create schema storage;
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create role supabase_auth_admin;
    create table auth.users(
      id uuid primary key,
      email text unique,
      email_confirmed_at timestamptz,
      encrypted_password text,
      deleted_at timestamptz
    );
    create table auth.sessions(id uuid primary key, user_id uuid references auth.users on delete cascade);
    create function auth.jwt() returns jsonb language sql stable
      as 'select jsonb_build_object(''session_id'', nullif(current_setting(''request.jwt.claim.sub'', true), ''''))';
    create function auth.uid() returns uuid language sql stable
      as 'select nullif(current_setting(''request.jwt.claim.sub'', true), '''')::uuid';
    create table storage.buckets(id text primary key, name text, public boolean,
      file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects(bucket_id text, name text, primary key(bucket_id, name));
    alter table storage.objects enable row level security;
    grant usage on schema auth, storage to authenticated;
    grant select, insert, update, delete on storage.objects to authenticated;
    grant select, update on auth.users to supabase_auth_admin;
  `);
  const files = (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort();
  assert.equal(files.length, 49);
  assert.equal(files[45], '20261202090100_production_line_043.sql');
  for (const file of files.slice(0, 46)) await db.exec(await readFile(new URL(file, migrations), 'utf8'));
  await db.exec('grant usage on schema auth to supabase_auth_admin; grant select,update on auth.users to supabase_auth_admin');
});

after(() => db?.close());

test('historical phase 1–46 fixture is empty of tenant data and retains central owner authority', async () => {
  const objects = await db.query(`
    select
      to_regprocedure('public.hhc_admin_claim_owner()') is not null as claim_owner,
      to_regprocedure('public.hhc_admin_current_actor()') is not null as current_actor,
      to_regclass('public.uat_cash_requests') is null as cash_requests_removed,
      to_regclass('public.uat_cash_events') is null as cash_events_removed
  `);
  assert.deepEqual(objects.rows, [{
    claim_owner: true,
    current_actor: true,
    cash_requests_removed: true,
    cash_events_removed: true,
  }]);
  assert.equal((await db.query('select count(*)::int as count from public.uat_members')).rows[0].count, 0);
  assert.equal((await db.query('select count(*)::int as count from uat_private.workflow_project')).rows[0].count, 0);
  assert.equal((await db.query('select count(*)::int as count from uat_private.access_provisioning_identity')).rows[0].count, 0);
  assert.deepEqual((await db.query('select managed, token_digest from uat_private.access_provisioning_config where id')).rows, [
    { managed: true, token_digest: null },
  ]);
  assert.deepEqual((await db.query("select id,public from storage.buckets where id='uat-receipts'")).rows,
    [{ id: 'uat-receipts', public: false }]);
  assert.equal((await db.query("select count(*)::int as count from storage.objects where bucket_id='uat-receipts'")).rows[0].count, 0);
  assert.equal((await db.query("select count(*)::int as count from pg_policies where schemaname='storage' and tablename='objects' and policyname like 'uat_receipt_%'")).rows[0].count, 0);
  assert.equal((await db.query("select count(*)::int as count from hhc_admin.owner_bootstrap where claimed_user_id is not null")).rows[0].count, 0);
});

test('central owner receives no implicit Production Line role or membership', async () => {
  const owner = '10000000-0000-4000-8000-000000000001';
  await db.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'hhc_admin@hamhang.co',now())`, [owner]);
  const actor = await db.transaction(async tx => {
    await tx.exec('set local role authenticated');
    await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [owner]);
    return (await tx.query('select public.hhc_admin_claim_owner() as value')).rows[0].value;
  });
  assert.equal(actor.active, true);
  assert.deepEqual(actor.roles, [{ role: 'policy_admin', scope: '*' }]);
  assert.equal((await db.query('select count(*)::int as count from public.uat_members where user_id=$1', [owner])).rows[0].count, 0);
});

test('Production members start closed and Supabase Auth remains the password authority', async () => {
  const user = '20000000-0000-4000-8000-000000000001';
  await db.query(`insert into auth.users(id,email,email_confirmed_at,encrypted_password)
    values($1,'safe-default@hamhang.co',now(),'old-auth-hash')`, [user]);
  await db.query(`insert into public.uat_members(user_id,full_name,department)
    values($1,'Safe Default','Production')`, [user]);
  assert.deepEqual((await db.query(`select active,planner_tabs from public.uat_members where user_id=$1`, [user])).rows,
    [{ active: false, planner_tabs: [] }]);
  await db.transaction(async tx => {
    await tx.exec('set local role supabase_auth_admin');
    await tx.query(`update auth.users set encrypted_password='new-auth-managed-hash' where id=$1`, [user]);
  });
  assert.equal((await db.query('select encrypted_password from auth.users where id=$1', [user])).rows[0].encrypted_password,
    'new-auth-managed-hash');
  const legacy = await db.query(`select
    to_regprocedure('public.uat_account_register_activation(uuid,uuid,text,text,text)') is null as register_closed,
    to_regprocedure('public.uat_account_setup_probe(text,text)') is null as probe_closed,
    to_regprocedure('public.uat_account_setup_finish(text,text,text)') is null as setup_closed,
    to_regprocedure('public.uat_account_reset_password(uuid)') is null as reset_closed,
    to_regprocedure('public.uat_admin_password_history()') is null as history_closed,
    to_regprocedure('public.uat_employee_pin_worker(text,jsonb)') is null as pin_closed,
    to_regprocedure('public.uat_revoke_current_session()') is null as session_revoke_closed,
    not exists(select 1 from pg_trigger where tgname='uat_guard_account_password' and not tgisinternal) as password_trigger_removed`);
  assert.deepEqual(legacy.rows, [{
    register_closed: true, probe_closed: true, setup_closed: true, reset_closed: true,
    history_closed: true, pin_closed: true, session_revoke_closed: true, password_trigger_removed: true,
  }]);
});

test('Production access revoke is app-scoped and hides all entitlements immediately', async () => {
  const user = '20000000-0000-4000-8000-000000000002';
  await db.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'revoke@hamhang.co',now())`, [user]);
  await db.query(`insert into public.uat_members(user_id,full_name,department)
    values($1,'Revoke User','Production')`, [user]);
  await db.query(`insert into uat_private.access_provisioning_identity(external_subject,user_id)
    values('revoke-user',$1)`, [user]);
  await db.query(`update uat_private.access_provisioning_config
    set managed=true,token_digest=encode(sha256(convert_to('local-test-token','UTF8')),'hex') where id`);
  await db.query(`insert into auth.sessions(id,user_id) values
    ('20000000-0000-4000-8000-000000000011',$1),('20000000-0000-4000-8000-000000000012',$1)`, [user]);
  const dormant = await db.transaction(async tx => {
    await tx.exec('set local role anon');
    await tx.query("select set_config('request.headers',$1,true)", [JSON.stringify({ 'x-access-provisioning-token': 'local-test-token' })]);
    return (await tx.query("select public.uat_access_provisioning_identity('revoke-user') as value")).rows[0].value;
  });
  assert.deepEqual(dormant.entitlements, []);
  const granted = await db.transaction(async tx => {
    await tx.exec('set local role anon');
    await tx.query("select set_config('request.headers',$1,true)", [JSON.stringify({ 'x-access-provisioning-token': 'local-test-token' })]);
    return (await tx.query(`select public.uat_access_provisioning_command(
      'assign_role','revoke-user','access','1','production-grant-test') as value`)).rows[0].value;
  });
  assert.equal(granted.outcome, 'applied');
  assert.deepEqual(granted.entitlements, ['access']);
  const changed = await db.transaction(async tx => {
    await tx.exec('set local role anon');
    await tx.query("select set_config('request.headers',$1,true)", [JSON.stringify({ 'x-access-provisioning-token': 'local-test-token' })]);
    return (await tx.query(`select public.uat_access_provisioning_command(
      'revoke_role','revoke-user','access','2','production-revoke-test') as value`)).rows[0].value;
  });
  assert.equal(changed.outcome, 'applied');
  assert.equal((await db.query('select count(*)::int as count from auth.sessions where user_id=$1', [user])).rows[0].count, 2);
  const after = await db.transaction(async tx => {
    await tx.exec('set local role anon');
    await tx.query("select set_config('request.headers',$1,true)", [JSON.stringify({ 'x-access-provisioning-token': 'local-test-token' })]);
    return (await tx.query("select public.uat_access_provisioning_identity('revoke-user') as value")).rows[0].value;
  });
  assert.deepEqual(after.entitlements, []);
  await assert.rejects(db.transaction(async tx => {
    await tx.exec('set local role authenticated');
    await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [user]);
    return tx.query('select public.uat_profile()');
  }), { code: '42501', message: 'no_membership' });
  await db.query('update auth.users set deleted_at=now() where id=$1', [user]);
  const deleted = await db.transaction(async tx => {
    await tx.exec('set local role anon');
    await tx.query("select set_config('request.headers',$1,true)", [JSON.stringify({ 'x-access-provisioning-token': 'local-test-token' })]);
    return (await tx.query("select public.uat_access_provisioning_identity('revoke-user') as value")).rows[0].value;
  });
  assert.deepEqual(deleted.entitlements, []);
});
