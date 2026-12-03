import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, win32 } from 'node:path';

// Offline, disposable-fixture bootstrap; this file starts no process or listener.
// On any failure, quarantine the owned cluster; do not reuse a partial database.
const sourceSha = '778f702ed6d4d0d575ea15995187727f4f53f78c';
const manifestSha = '70010e1ed067972246f9fb2e1d25fc0cf959e212b2efb754df013ad4ff562ea5';
const ownerSha = '990d17fcec51ff1ea607a7ca149aff37b4dc0df6e4f4167e8b7ec6a5c0aa2e4a';
const dbPattern = /^pl_signed_fixture_[0-9a-f]{16}$/;
const issuerPattern = /^http:\/\/127\.0\.0\.1:([0-9]{1,5})\/auth\/v1\/simulated$/;
const migrationPattern = /^supabase\/migrations\/[a-z0-9_]+\.sql$/;
const roleNames = ['anon','authenticated','service_role','pl_fixture_checker','pl_fixture_issuer','pl_fixture_authenticator'];
const sha = value => createHash('sha256').update(value).digest('hex');
const fail = () => { throw new Error('signed_fixture_bootstrap_failed'); };
const safePort = (value,allowOwned608=false) => Number.isInteger(value) && value >= 1024 && value <= 65535 &&
  !(value >= 57400 && value <= 57499) && !(value >= 57800 && value <= 57899) &&
  !(value >= 58000 && value <= 58199) && (Math.floor(value/100)!==608 || allowOwned608);
const normalizedPath = value => win32.normalize(value).replace(/[\\/]+$/,'').toLowerCase();
function validTarget(target) {
  const issuerPort = Number(issuerPattern.exec(target?.issuer || '')?.[1]);
  const owned608 = issuerPort===60855 && target?.sourcePort===60856 && target?.hubPort===60854 &&
    target?.issuerPin==='08ec88b3b80ef6a3dab230c2034dff99f6216fd3' && target?.issuerOwner==='integration-runner';
  return target?.host === '127.0.0.1' && safePort(target?.port) && safePort(issuerPort,owned608) &&
    issuerPort !== target.port && dbPattern.test(target.database || '') &&
    typeof target.dataDirectory === 'string' && win32.isAbsolute(target.dataDirectory) &&
    !target.dataDirectory.startsWith('\\\\');
}

async function verifiedPackage(packageRoot) {
  const raw = await readFile(join(packageRoot, 'manifest.json'));
  if (sha(raw) !== manifestSha) fail();
  const manifest = JSON.parse(raw.toString('utf8'));
  if (manifest.sourceBaseline !== sourceSha || !Array.isArray(manifest.databaseFiles) || manifest.databaseFiles.length !== 49 ||
      manifest.databaseFiles[0]?.sha256 !== ownerSha ||
      manifest.databaseFiles[45]?.target !== 'supabase/migrations/20261202090100_production_line_043.sql' ||
      manifest.databaseFiles[46]?.target !== 'supabase/migrations/20261203110000_parallel_handoff_evidence.sql') fail();
  const files = [];
  for (const entry of manifest.databaseFiles) {
    if (!migrationPattern.test(entry.target || '') || !/^[0-9a-f]{64}$/.test(entry.sha256 || '')) fail();
    const bytes = await readFile(join(packageRoot, 'HHC_SQL-Database', ...entry.target.split('/')));
    if (sha(bytes) !== entry.sha256) fail();
    files.push(bytes.toString('utf8'));
  }
  return files;
}

const fixturePrerequisites = `
CREATE ROLE anon NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS;
CREATE ROLE authenticated NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS;
CREATE ROLE service_role NOLOGIN NOINHERIT NOSUPERUSER BYPASSRLS;
CREATE ROLE pl_fixture_checker NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS;
CREATE ROLE pl_fixture_issuer LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS;
CREATE ROLE pl_fixture_authenticator LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS;
GRANT anon, authenticated TO pl_fixture_authenticator WITH INHERIT FALSE, SET TRUE;
CREATE SCHEMA auth;
CREATE SCHEMA storage;
CREATE TABLE auth.users(id uuid PRIMARY KEY,email text,encrypted_password text,deleted_at timestamptz);
CREATE TABLE auth.sessions(id uuid PRIMARY KEY,user_id uuid REFERENCES auth.users ON DELETE CASCADE);
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb
$$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT nullif((SELECT auth.jwt())->>'sub','')::uuid
$$;
REVOKE ALL ON SCHEMA auth FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON ALL TABLES IN SCHEMA auth FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION auth.jwt(),auth.uid() FROM PUBLIC,anon,authenticated,service_role;
GRANT USAGE ON SCHEMA auth,storage TO authenticated;
GRANT EXECUTE ON FUNCTION auth.jwt(),auth.uid() TO authenticated;
CREATE TABLE storage.buckets(id text PRIMARY KEY,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
CREATE TABLE storage.objects(bucket_id text,name text,PRIMARY KEY(bucket_id,name));
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
GRANT SELECT,INSERT,UPDATE,DELETE ON storage.objects TO authenticated;
`;

const fixtureAuthority = `
CREATE SCHEMA pl_fixture;
REVOKE ALL ON SCHEMA pl_fixture FROM PUBLIC,anon,authenticated,service_role;
CREATE TABLE pl_fixture.settings(
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  issuer text NOT NULL,
  keeper_pid integer,
  keeper_backend_start timestamptz,
  CHECK((keeper_pid IS NULL) = (keeper_backend_start IS NULL))
);
CREATE TABLE pl_fixture.session_authority(
  session_id uuid PRIMARY KEY,
  subject_id uuid NOT NULL REFERENCES auth.users(id),
  family_id uuid NOT NULL CHECK(family_id=session_id),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
REVOKE ALL ON ALL TABLES IN SCHEMA pl_fixture FROM PUBLIC,anon,authenticated,service_role;
GRANT USAGE ON SCHEMA pl_fixture,auth TO pl_fixture_issuer;
GRANT SELECT(singleton,issuer,keeper_pid,keeper_backend_start) ON pl_fixture.settings TO pl_fixture_issuer;
GRANT SELECT,INSERT ON pl_fixture.session_authority TO pl_fixture_issuer;
GRANT UPDATE(revoked_at) ON pl_fixture.session_authority TO pl_fixture_issuer;
GRANT SELECT(id,user_id),INSERT(id,user_id),DELETE ON auth.sessions TO pl_fixture_issuer;
`;

// `assertOwned` must verify the runner-held process/PID/port and data-directory
// lease; SQL target checks below are additional safeguards, not ownership proof.
export async function bootstrapSignedNative({Client, password, target, assertOwned, packageRoot} = {}) {
  let admin, fixture;
  try {
    if (typeof Client !== 'function' || typeof assertOwned !== 'function' || typeof packageRoot !== 'string' ||
        typeof password !== 'string' || !/^[A-Za-z0-9_-]{32,256}$/.test(password) ||
        !validTarget(target)) fail();
    const scripts = await verifiedPackage(packageRoot);
    if (await assertOwned(target) !== true) fail();
    const options = {host:target.host,port:target.port,user:'postgres',password,connectionTimeoutMillis:5000,statement_timeout:60000};
    admin = new Client({...options,database:'postgres'});
    await admin.connect();
    const identity = await admin.query(`SELECT current_database() AS database,current_user AS role,
      inet_server_addr()::text AS host,inet_server_port() AS port,current_setting('data_directory') AS data_directory,
      (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname=current_user) AS superuser`);
    const actual = identity.rows?.[0];
    if (identity.rows?.length !== 1 || actual.database !== 'postgres' || actual.role !== 'postgres' ||
        !['127.0.0.1','127.0.0.1/32'].includes(actual.host) || Number(actual.port) !== target.port ||
        actual.superuser !== true || normalizedPath(actual.data_directory) !== normalizedPath(target.dataDirectory) ||
        await assertOwned(target) !== true) fail();
    const lease = await admin.query('SELECT pg_try_advisory_lock($1::integer,$2::integer) AS acquired',[1347179334,1]);
    if (lease.rows?.length !== 1 || lease.rows[0].acquired !== true) fail();
    const existing = await admin.query('SELECT 1 FROM pg_catalog.pg_database WHERE datname=$1',[target.database]);
    const roles = await admin.query('SELECT rolname FROM pg_catalog.pg_roles WHERE rolname=ANY($1::text[])',[roleNames]);
    if (existing.rowCount !== 0 || roles.rowCount !== 0 || await assertOwned(target) !== true) fail();
    // The identifier is constrained to a fixed prefix and sixteen lowercase hex digits.
    await admin.query(`CREATE DATABASE "${target.database}"`);
    fixture = new Client({...options,database:target.database});
    await fixture.connect();
    const db = await fixture.query(`SELECT current_database() AS database,current_user AS role,
      inet_server_addr()::text AS host,inet_server_port() AS port,current_setting('data_directory') AS data_directory`);
    const checked = db.rows?.[0];
    if (db.rows?.length !== 1 || checked.database !== target.database || checked.role !== 'postgres' ||
        !['127.0.0.1','127.0.0.1/32'].includes(checked.host) || Number(checked.port) !== target.port ||
        normalizedPath(checked.data_directory) !== normalizedPath(target.dataDirectory) || await assertOwned(target) !== true) fail();
    await fixture.query('BEGIN');
    await fixture.query(fixturePrerequisites);
    await fixture.query('COMMIT');
    for (const script of scripts.slice(0,46)) {
      if (await assertOwned(target) !== true) fail();
      await fixture.query(script);
    }
    await fixture.query('BEGIN');
    await fixture.query(fixtureAuthority);
    await fixture.query('INSERT INTO pl_fixture.settings(singleton,issuer,keeper_pid,keeper_backend_start) VALUES (true,$1,NULL,NULL)',[target.issuer]);
    const post = await fixture.query(`SELECT
      (SELECT count(*) FROM uat_private.production_release_phase) AS ledger_count,
      (SELECT min(phase_order) FROM uat_private.production_release_phase) AS ledger_min,
      (SELECT max(phase_order) FROM uat_private.production_release_phase) AS ledger_max,
      (SELECT count(*) FROM auth.users) AS users,
      (SELECT count(*) FROM auth.sessions) AS sessions,
      (SELECT count(*) FROM public.uat_members) AS members,
      (SELECT count(*) FROM uat_private.workflow_project) AS projects,
      (SELECT count(*) FROM uat_private.workflow_event) AS events,
      (SELECT count(*) FROM uat_private.workflow_planner_entitlement) AS entitlements,
      (SELECT count(*) FROM pl_fixture.session_authority) AS authorities`);
    const result = post.rows?.[0];
    if (post.rows?.length !== 1 || Number(result.ledger_count) !== 45 || Number(result.ledger_min) !== 2 ||
        Number(result.ledger_max) !== 46 || ['users','sessions','members','projects','events','entitlements','authorities'].some(k=>Number(result[k])!==0) ||
        await assertOwned(target) !== true) fail();
    await fixture.query('COMMIT');
    return {scope:'synthetic-local-only',sourceBaseline:sourceSha,manifestSha256:manifestSha,verifiedFiles:49,
      installedBaselineFiles:46,ledgerMin:2,ledgerMax:46,parallelPhasesInstalled:false,provider:'not-verified'};
  } catch {
    if (fixture) await fixture.query('ROLLBACK').catch(()=>{});
    fail();
  } finally {
    const closed = await Promise.allSettled([
      Promise.resolve().then(()=>fixture?.end()),
      Promise.resolve().then(()=>admin?.end()),
    ]);
    if (closed.some(value=>value.status==='rejected')) fail();
  }
}

// Registration is separate so the runner can bind the live keeper without ever
// granting the issuer permission to alter trusted settings.
export async function registerKeeper({Client,password,target,assertOwned,keeperPid} = {}) {
  let client;
  try {
    if (typeof Client !== 'function' || typeof assertOwned !== 'function' ||
        typeof password !== 'string' || !/^[A-Za-z0-9_-]{32,256}$/.test(password) ||
        !validTarget(target) || !Number.isInteger(keeperPid) || keeperPid <= 0 || keeperPid > 2147483647 ||
        await assertOwned(target) !== true) fail();
    client = new Client({host:target.host,port:target.port,user:'postgres',password,database:target.database,
      connectionTimeoutMillis:5000,statement_timeout:10000});
    await client.connect();
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const identity = await client.query(`SELECT current_database() AS database,current_user AS role,
      inet_server_addr()::text AS host,inet_server_port() AS port,current_setting('data_directory') AS data_directory,
      (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname=current_user) AS superuser`);
    const checked = identity.rows?.[0];
    if (identity.rows?.length !== 1 || checked.database !== target.database || checked.role !== 'postgres' ||
        checked.superuser !== true || !['127.0.0.1','127.0.0.1/32'].includes(checked.host) ||
        Number(checked.port) !== target.port || normalizedPath(checked.data_directory) !== normalizedPath(target.dataDirectory) ||
        await assertOwned(target) !== true) fail();
    const roles = await client.query(`SELECT rolname,rolcanlogin,rolsuper,rolinherit,rolbypassrls,
      rolcreatedb,rolcreaterole,rolreplication FROM pg_catalog.pg_roles
      WHERE rolname=ANY($1::text[])`,[['pl_fixture_checker','pl_fixture_issuer','pl_fixture_authenticator']]);
    if (roles.rows?.length !== 3 || roles.rows.some(role=>
      role.rolcanlogin !== (role.rolname !== 'pl_fixture_checker') || role.rolsuper || role.rolinherit ||
      role.rolbypassrls || role.rolcreatedb || role.rolcreaterole || role.rolreplication)) fail();
    const memberships = await client.query(`SELECT role.rolname AS role_name,member.rolname AS member_name,
      m.admin_option,m.inherit_option,m.set_option FROM pg_catalog.pg_auth_members m
      JOIN pg_catalog.pg_roles role ON role.oid=m.roleid JOIN pg_catalog.pg_roles member ON member.oid=m.member
      WHERE role.rolname=ANY($1::text[]) OR member.rolname=ANY($1::text[])`,
      [['pl_fixture_checker','pl_fixture_issuer','pl_fixture_authenticator']]);
    if (memberships.rows?.length !== 2 || memberships.rows.some(row=>row.member_name !== 'pl_fixture_authenticator' ||
        !['anon','authenticated'].includes(row.role_name) || row.admin_option || row.inherit_option || row.set_option !== true)) fail();
    const lock = await client.query('SELECT pg_try_advisory_xact_lock($1::integer,$2::integer) AS acquired',[1347179334,2]);
    if (lock.rows?.length !== 1 || lock.rows[0].acquired !== true) fail();
    await client.query('LOCK TABLE pl_fixture.settings,pl_fixture.session_authority,auth.sessions IN SHARE ROW EXCLUSIVE MODE');
    const state = await client.query(`SELECT
      (SELECT count(*) FROM pl_fixture.settings WHERE singleton IS TRUE AND issuer=$1) AS settings_count,
      (SELECT count(*) FROM pl_fixture.session_authority WHERE revoked_at IS NULL) AS active_authorities,
      (SELECT count(*) FROM auth.sessions) AS sessions`,[target.issuer]);
    if (state.rows?.length !== 1 || Number(state.rows[0].settings_count) !== 1 ||
        Number(state.rows[0].active_authorities) !== 0 || Number(state.rows[0].sessions) !== 0) fail();
    const updated = await client.query(`UPDATE pl_fixture.settings s SET keeper_pid=a.pid,keeper_backend_start=a.backend_start
      FROM pg_catalog.pg_stat_activity a JOIN pg_catalog.pg_locks l ON l.pid=a.pid
      WHERE s.singleton IS TRUE AND s.issuer=$2 AND a.pid=$1 AND a.datname=current_database()
        AND a.usename='pl_fixture_issuer' AND a.application_name='pl-fixture-issuer-keeper'
        AND a.backend_type='client backend' AND a.state='idle' AND a.xact_start IS NULL
        AND l.locktype='advisory' AND l.database=(SELECT oid FROM pg_catalog.pg_database WHERE datname=current_database())
        AND l.classid=1347179334::oid AND l.objid=0::oid AND l.objsubid=2 AND l.mode='ExclusiveLock' AND l.granted IS TRUE
        AND (s.keeper_pid IS NULL OR s.keeper_pid=a.pid OR NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_stat_activity old WHERE old.pid=s.keeper_pid AND old.backend_start=s.keeper_backend_start
        )) RETURNING s.keeper_pid`,[keeperPid,target.issuer]);
    if (updated.rowCount !== 1 || await assertOwned(target) !== true) fail();
    await client.query('COMMIT');
    return {scope:'synthetic-local-only',keeperRegistered:true,activeAuthorities:0,sessions:0};
  } catch {
    if (client) await client.query('ROLLBACK').catch(()=>{});
    fail();
  } finally {
    if (client) await client.end().catch(()=>fail());
  }
}
