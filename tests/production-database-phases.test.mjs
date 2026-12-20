import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

import { buildDatabaseFixture } from './release-fixture.mjs';
let migrationsUrl, manifestUrl, deploymentLedgerUrl;
const ownerId = '10000000-0000-4000-8000-000000000001';
const employeeId = '20000000-0000-4000-8000-000000000001';
const ownerSession = '10000000-0000-4000-8000-000000000011';
const employeeSession = '20000000-0000-4000-8000-000000000011';

const legacyAuthRpcs = [
  'public.uat_account_register_activation(uuid,uuid,text,text,text)',
  'public.uat_account_setup_probe(text,text)',
  'public.uat_account_setup_finish(text,text,text)',
  'public.uat_account_reset_password(uuid)',
  'public.uat_admin_password_history()',
  'public.uat_account_setup_admit(text,text)',
  'public.uat_account_setup_admit_worker(text,text,text,text)',
  'public.uat_account_setup_admit_worker(text,text,text,text,text)',
  'public.uat_employee_pin_worker(text,jsonb)',
  'public.uat_revoke_current_session()',
];

async function createDatabase() {
  const db = new PGlite({ extensions: { pgcrypto } });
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
      as 'select jsonb_build_object(''session_id'', nullif(current_setting(''request.jwt.claim.session_id'', true), ''''))';
    create function auth.uid() returns uuid language sql stable
      as 'select nullif(current_setting(''request.jwt.claim.sub'', true), '''')::uuid';
    create table storage.buckets(id text primary key, name text, public boolean,
      file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects(bucket_id text, name text, primary key(bucket_id, name));
    create function storage.protect_managed_bucket_delete() returns trigger
      language plpgsql as $$begin raise exception 'storage_managed' using errcode='42501'; end$$;
    create trigger protect_managed_bucket_delete before delete on storage.buckets
      for each statement execute function storage.protect_managed_bucket_delete();
    alter table storage.objects enable row level security;
    create policy foreign_app_object_read on storage.objects for select to authenticated
      using (bucket_id = 'foreign-assets');
    grant usage on schema auth, storage to authenticated;
    grant usage on schema auth to supabase_auth_admin;
    grant select, insert, update, delete on storage.objects to authenticated;
    grant select, update on auth.users to supabase_auth_admin;
  `);
  await db.query(`insert into auth.users(id,email,email_confirmed_at,encrypted_password) values
    ($1,'hhc_admin@hamhang.co',now(),'owner-auth-hash'),
    ($2,'existing-user@another-hhc-app.test',now(),'employee-auth-hash')`, [ownerId, employeeId]);
  await db.query(`insert into auth.sessions(id,user_id) values ($1,$2),($3,$4)`,
    [ownerSession, ownerId, employeeSession, employeeId]);
  await db.exec(`
    insert into storage.buckets(id,name,public) values('foreign-assets','foreign-assets',false);
    insert into storage.objects(bucket_id,name) values('foreign-assets','keep.txt');
  `);
  return db;
}

async function asRole(db, role, subject, session, sql, parameters = []) {
  return db.transaction(async tx => {
    await tx.exec(`set local role ${role}`);
    if (subject) await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [subject]);
    if (session) await tx.query("select set_config('request.jwt.claim.session_id',$1,true)", [session]);
    return tx.query(sql, parameters);
  });
}

async function relationExists(db, name) {
  return (await db.query('select to_regclass($1) is not null as value', [name])).rows[0].value;
}

async function procedureExists(db, signature) {
  return (await db.query('select to_regprocedure($1) is not null as value', [signature])).rows[0].value;
}

async function claimAndReadOwner(db) {
  if (!await procedureExists(db, 'public.hhc_admin_claim_owner()')) return;
  await asRole(db, 'authenticated', ownerId, ownerSession, 'select public.hhc_admin_claim_owner()');
  const actor = await asRole(db, 'authenticated', ownerId, ownerSession, 'select public.hhc_admin_current_actor() as value');
  assert.equal(actor.rows[0].value.active, true);
  assert.deepEqual(actor.rows[0].value.roles, [{ role: 'policy_admin', scope: '*' }]);
}

async function assertPhaseClosed(db, phase) {
  await db.transaction(async tx => {
    await tx.exec('set local role supabase_auth_admin');
    await tx.query("update auth.users set encrypted_password='phase-probe' where id=$1", [employeeId]);
    await tx.query("update auth.users set encrypted_password='employee-auth-hash' where id=$1", [employeeId]);
  });
  assert.deepEqual((await db.query('select id,encrypted_password from auth.users order by id')).rows, [
    { id: ownerId, encrypted_password: 'owner-auth-hash' },
    { id: employeeId, encrypted_password: 'employee-auth-hash' },
  ], `${phase}: shared Auth users/passwords changed`);
  assert.equal((await db.query('select count(*)::int as count from auth.sessions')).rows[0].count, 2,
    `${phase}: shared Auth sessions changed`);
  assert.equal((await db.query("select count(*)::int as count from storage.buckets where id='foreign-assets'")).rows[0].count, 1,
    `${phase}: foreign bucket changed`);
  assert.equal((await db.query("select count(*)::int as count from storage.objects where bucket_id='foreign-assets' and name='keep.txt'")).rows[0].count, 1,
    `${phase}: foreign object changed`);
  assert.equal((await db.query("select count(*)::int as count from pg_policies where schemaname='storage' and tablename='objects' and policyname='foreign_app_object_read'")).rows[0].count, 1,
    `${phase}: foreign policy changed`);

  if (await relationExists(db, 'public.uat_members')) {
    assert.equal((await db.query('select count(*)::int as count from public.uat_members')).rows[0].count, 0,
      `${phase}: migration created a Product member`);
  }
  if (await relationExists(db, 'uat_private.access_provisioning_identity')) {
    assert.equal((await db.query('select count(*)::int as count from uat_private.access_provisioning_identity')).rows[0].count, 0,
      `${phase}: migration created a source identity mapping`);
  }
  if (await relationExists(db, 'uat_private.account_setup_worker')) {
    assert.equal((await db.query('select count(*)::int as count from uat_private.account_setup_worker')).rows[0].count, 0,
      `${phase}: migration seeded an executor digest`);
  }

  for (const signature of legacyAuthRpcs) {
    if (!await procedureExists(db, signature)) continue;
    for (const role of ['anon', 'authenticated', 'service_role']) {
      const privilege = await db.query('select has_function_privilege($1,$2,\'EXECUTE\') as value', [role, signature]);
      assert.equal(privilege.rows[0].value, false, `${phase}: ${role} can execute ${signature}`);
    }
  }

  if (await procedureExists(db, 'public.uat_profile()')) {
    await assert.rejects(
      asRole(db, 'authenticated', employeeId, employeeSession, 'select public.uat_profile()'),
      error => error?.code === '42501' && error?.message === 'no_membership',
      `${phase}: existing cross-app user reached Product profile`,
    );
  }
  if (await procedureExists(db, 'public.uat_admin_update_user(uuid,jsonb)')) {
    await assert.rejects(
      asRole(db, 'authenticated', ownerId, ownerSession,
        "select public.uat_admin_update_user($1,'{\"active\":true,\"system_role\":\"admin\"}'::jsonb)", [employeeId]),
      error => ['42501', 'PT403'].includes(error?.code) &&
        ['no_membership', 'access_managed_by_hub'].some(value => error?.message?.startsWith(value)),
      `${phase}: central owner could mutate Product access`,
    );
  }
  await claimAndReadOwner(db);
}

let files;
let db;

before(async () => {
  const generated = await buildDatabaseFixture();
  migrationsUrl = new URL('HHC_SQL-Database/supabase/migrations/', generated);
  manifestUrl = new URL('manifest.json', generated);
  deploymentLedgerUrl = new URL('deployment-ledger.template.json', generated);
  files = (await readdir(migrationsUrl)).filter(name => name.endsWith('.sql')).sort();
  db = await createDatabase();
});

after(() => db?.close());

test('release is an ordered bounded migration package, not a connector-sized SQL blob', async () => {
  const manifest = JSON.parse(await readFile(manifestUrl, 'utf8'));
  const targets = manifest.databaseFiles.map(file => file.target.split('/').at(-1));
  assert.deepEqual(targets, files);
  assert.equal(files.length, 49);
  assert.deepEqual(files.slice(46), [
    '20261203110000_parallel_handoff_evidence.sql',
    '20261203110100_parallel_engine_closed.sql',
    '20261203110200_parallel_activation.sql',
  ]);
  assert.equal(files.some(name => /consolidated|combined|bundle/i.test(name)), false);
  const sizes = await Promise.all(files.map(async name => (await stat(new URL(name, migrationsUrl))).size));
  assert.ok(Math.max(...sizes) <= 70 * 1024, `largest migration is ${Math.max(...sizes)} bytes`);
  // The audited historical privilege rewrites are static. New overlays have
  // separately reviewed guarded dynamic SQL and must not inherit that claim.
  for (const name of files.slice(0, 46)) {
    const sql = await readFile(new URL(name, migrationsUrl), 'utf8');
    assert.doesNotMatch(sql, /\bexecute\s+(?:format\s*\(|['"])/i, `${name} contains dynamic EXECUTE`);
  }
});

test('each historical phase through 46 stays closed to Product and shared-Auth mutation', async () => {
  const ledger = JSON.parse(await readFile(deploymentLedgerUrl, 'utf8'));
  for (const [index, file] of files.slice(0, 46).entries()) {
    await db.exec(await readFile(new URL(file, migrationsUrl), 'utf8'));
    await assertPhaseClosed(db, file);
    if (index > 0) {
      const receipts = (await db.query('select phase_id,target,content_sha256 from uat_private.production_release_phase order by phase_order')).rows;
      assert.equal(receipts.length, index, `${file}: missing phase receipt`);
      assert.deepEqual(receipts.at(-1), {
        phase_id: ledger.entries[index - 1].phaseId,
        target: ledger.entries[index - 1].target,
        content_sha256: ledger.entries[index - 1].contentSha256,
      });
    }
  }
  assert.deepEqual((await db.query('select managed,token_digest from uat_private.access_provisioning_config where id')).rows,
    [{ managed: true, token_digest: null }]);
  assert.deepEqual((await db.query("select id,public from storage.buckets where id='uat-receipts'")).rows,
    [{ id: 'uat-receipts', public: false }]);
  assert.equal((await db.query("select count(*)::int as count from storage.objects where bucket_id='uat-receipts'")).rows[0].count, 0);
  assert.equal((await db.query("select count(*)::int as count from pg_policies where schemaname='storage' and tablename='objects' and policyname like 'uat_receipt_%'")).rows[0].count, 0);
});

test('parallel activation without the HR receiver rolls back and leaves the engine closed', async () => {
  assert.equal((await db.query("select exists(select 1 from pg_namespace where nspname='hhc_hr') as value")).rows[0].value, false);
  await db.exec(await readFile(new URL(files[46], migrationsUrl), 'utf8'));
  await db.exec(await readFile(new URL(files[47], migrationsUrl), 'utf8'));
  const inspect = async () => (await db.query(`select
    (select prosrc from pg_proc where oid='public.uat_workflow_command(uuid,bigint,text,jsonb,uuid)'::regprocedure) as command,
    (select prosrc from pg_proc where oid='public.uat_workflow_context()'::regprocedure) as context,
    (select pg_get_constraintdef(oid) from pg_constraint where conrelid='uat_private.production_release_phase'::regclass
      and conname='production_release_phase_phase_order_check') as receipt_constraint,
    (select jsonb_agg(to_jsonb(r) order by phase_order) from uat_private.production_release_phase r) as receipts`)).rows[0];
  const before = await inspect();
  assert.equal(before.receipts.at(-1).phase_order, 48);
  await assert.rejects(db.exec(await readFile(new URL(files[48], migrationsUrl), 'utf8')),
    error => error?.message?.includes('parallel_hr_receiver_mismatch'));
  await db.exec('rollback');
  assert.deepEqual(await inspect(), before);
  await assertPhaseClosed(db, files[48]);
});

test('phase 44 appends to the installed phase 2-43 receipt history', async () => {
  const currentDb = await createDatabase();
  try {
    const evidenceIndex = files.indexOf('20261201090034_production_line_041.sql');
    assert.equal(evidenceIndex, 43);
    for (const file of files.slice(0, evidenceIndex)) {
      await currentDb.exec(await readFile(new URL(file, migrationsUrl), 'utf8'));
    }
    const before = (await currentDb.query(
      'select phase_order,phase_id,target,content_sha256 from uat_private.production_release_phase order by phase_order',
    )).rows;
    assert.equal(before.length, 42);
    assert.deepEqual(before.map(row => row.phase_order), Array.from({ length: 42 }, (_, index) => index + 2));

    await currentDb.exec(await readFile(new URL(files[evidenceIndex], migrationsUrl), 'utf8'));
    const after = (await currentDb.query(
      'select phase_order,phase_id,target,content_sha256 from uat_private.production_release_phase order by phase_order',
    )).rows;
    assert.deepEqual(after.slice(0, 42), before);
    assert.equal(after.at(-1).phase_order, 44);
    assert.equal(after.at(-1).target, 'supabase/migrations/20261201090034_production_line_041.sql');
  } finally {
    await currentDb.close();
  }
});

test('phases 45 and 46 append without changing the installed phase 2-44 receipts',async()=>{
  const currentDb=await createDatabase();
  try{
    const phase45=files.indexOf('20261202090000_production_line_042.sql');
    const phase46=files.indexOf('20261202090100_production_line_043.sql');
    assert.equal(phase45,44);
    assert.equal(phase46,45);
    for(const file of files.slice(0,phase45)) await currentDb.exec(await readFile(new URL(file,migrationsUrl),'utf8'));
    const before=(await currentDb.query(`select phase_order,phase_id,target,content_sha256
      from uat_private.production_release_phase order by phase_order`)).rows;
    assert.equal(before.length,43);
    assert.equal(before.at(-1).phase_order,44);
    await currentDb.exec(await readFile(new URL(files[phase45],migrationsUrl),'utf8'));
    await currentDb.exec(await readFile(new URL(files[phase46],migrationsUrl),'utf8'));
    const after=(await currentDb.query(`select phase_order,phase_id,target,content_sha256
      from uat_private.production_release_phase order by phase_order`)).rows;
    assert.deepEqual(after.slice(0,43),before);
    assert.deepEqual(after.slice(43).map(row=>[row.phase_order,row.target]),[
      [45,'supabase/migrations/20261202090000_production_line_042.sql'],
      [46,'supabase/migrations/20261202090100_production_line_043.sql']
    ]);
  }finally{await currentDb.close();}
});

test('a late authority-guard failure is non-destructive and the ordered phase can be retried', async () => {
  const retryDb = await createDatabase();
  try {
    const guardIndex = files.indexOf('20261201052000_production_authority_guard.sql');
    assert.ok(guardIndex > 0);
    for (const file of files.slice(0, guardIndex)) {
      await retryDb.exec(await readFile(new URL(file, migrationsUrl), 'utf8'));
    }
    await retryDb.query(`insert into public.uat_members(user_id,full_name,department)
      values($1,'Blocked Retry','Production')`, [employeeId]);
    const finalSql = await readFile(new URL(files[guardIndex], migrationsUrl), 'utf8');
    await assert.rejects(retryDb.exec(finalSql),
      error => error?.message?.startsWith('Production Line first production release requires an empty member roster'));
    await retryDb.exec('rollback').catch(() => {});

    assert.equal(await relationExists(retryDb, 'public.uat_cash_requests'), true);
    assert.equal((await retryDb.query("select count(*)::int as count from storage.buckets where id='uat-receipts'")).rows[0].count, 1);
    assert.deepEqual((await retryDb.query('select managed,token_digest from uat_private.access_provisioning_config where id')).rows,
      [{ managed: false, token_digest: null }]);
    assert.equal((await retryDb.query('select count(*)::int as count from auth.sessions')).rows[0].count, 2);

    await retryDb.query('delete from public.uat_members where user_id=$1', [employeeId]);
    await retryDb.exec(`alter table uat_private.production_release_phase
      add constraint force_final_receipt_failure check (phase_order <> 43)`);
    await assert.rejects(retryDb.exec(finalSql), error => error?.code === '23514');
    await retryDb.exec('rollback').catch(() => {});
    assert.equal(await relationExists(retryDb, 'public.uat_cash_requests'), true,
      'final DDL committed before its receipt failed');
    assert.deepEqual((await retryDb.query('select managed,token_digest from uat_private.access_provisioning_config where id')).rows,
      [{ managed: false, token_digest: null }]);
    assert.equal((await retryDb.query('select count(*)::int as count from uat_private.production_release_phase where phase_order=43')).rows[0].count, 0);
    await retryDb.exec('alter table uat_private.production_release_phase drop constraint force_final_receipt_failure');
    await retryDb.exec(finalSql);
    assert.equal(await relationExists(retryDb, 'public.uat_cash_requests'), false);
    assert.deepEqual((await retryDb.query("select id,public from storage.buckets where id='uat-receipts'")).rows,
      [{ id: 'uat-receipts', public: false }]);
    assert.equal((await retryDb.query("select count(*)::int as count from storage.buckets where id='foreign-assets'")).rows[0].count, 1);
    assert.equal((await retryDb.query('select count(*)::int as count from auth.sessions')).rows[0].count, 2);
  } finally {
    await retryDb.close();
  }
});
