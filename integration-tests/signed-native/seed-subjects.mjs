import { win32 } from 'node:path';

// Runner must hold its exclusive process/gateway interlock for the entire callback.
export async function seedSubjects({Client,password,target,assertOwned,withQuiescence,assertGatewayClosed,readPrivateManifest,quarantine}={}) {
  let client, touched=false,commitStarted=false,callbackStarted=false,callbackCompleted=false,committed=false;
  const receipt={scope:'synthetic-local-only',seededCount:9};
  const fail=()=>{throw Error('signed_fixture_seed_failed');};
  const hold=async()=>{
    let confirmed=false;
    try { confirmed=await Promise.resolve().then(()=>quarantine())===true; } catch {}
    touched=false;
    if(!confirmed) throw Error('signed_fixture_seed_failed_quarantine_unconfirmed');
  };
  const norm=value=>win32.normalize(value).replace(/[\\/]+$/,'').toLowerCase();
  try {
    if(typeof Client!=='function' || typeof password!=='string' || !/^[A-Za-z0-9_-]{32,256}$/.test(password) ||
      !target || target.host!=='127.0.0.1' || !Number.isInteger(target.port) || target.port<1024 || target.port>65535 ||
      (target.port>=57400 && target.port<=57499) || (target.port>=57800 && target.port<=57899) ||
      (target.port>=58000 && target.port<=58199) || Math.floor(target.port/100)===608 ||
      !/^pl_signed_fixture_[0-9a-f]{16}$/.test(target.database||'') || typeof target.dataDirectory!=='string' ||
      !win32.isAbsolute(target.dataDirectory) || target.dataDirectory.startsWith('\\\\') ||
      [assertOwned,withQuiescence,assertGatewayClosed,readPrivateManifest,quarantine].some(fn=>typeof fn!=='function')) fail();
    const result=await withQuiescence(target,async()=>{
      if(callbackStarted) fail();
      callbackStarted=true;
      try {
      if(await assertOwned(target)!==true || await assertGatewayClosed(target)!==true) fail();
      const manifest=await readPrivateManifest();
      if(!manifest || Object.keys(manifest).join(',')!=='subjects' || !Array.isArray(manifest.subjects) || manifest.subjects.length!==9 ||
         manifest.subjects.some(s=>typeof s!=='string'||! /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s)) ||
         new Set(manifest.subjects).size!==9) fail();
      const subjects=manifest.subjects;
      client=new Client({host:target.host,port:target.port,user:'postgres',password,database:target.database,
        connectionTimeoutMillis:5000,statement_timeout:10000});
      await client.connect(); touched=true;
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      const identity=await client.query(`SELECT current_database() AS database,current_user AS role,
        inet_server_addr()::text AS host,inet_server_port() AS port,current_setting('data_directory') AS data_directory,
        (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname=current_user) AS superuser`);
      const db=identity.rows?.[0];
      if(identity.rows?.length!==1 || db.database!==target.database || db.role!=='postgres' || db.superuser!==true ||
        !['127.0.0.1','127.0.0.1/32'].includes(db.host) || Number(db.port)!==target.port ||
        norm(db.data_directory)!==norm(target.dataDirectory) || await assertOwned(target)!==true || await assertGatewayClosed(target)!==true) fail();
      for(const key of [2,0]) {
        const lock=await client.query('SELECT pg_try_advisory_xact_lock($1::integer,$2::integer) AS acquired',[1347179334,key]);
        if(lock.rows?.length!==1 || lock.rows[0].acquired!==true) fail();
      }
      await client.query('LOCK TABLE auth.users,auth.sessions,pl_fixture.session_authority,pl_fixture.settings,public.uat_members,uat_private.workflow_planner_entitlement,uat_private.workflow_project,uat_private.workflow_event IN SHARE ROW EXCLUSIVE MODE');
      const otherFingerprint=`md5(
        (SELECT coalesce(string_agg(row_to_json(t)::text,chr(10) ORDER BY row_to_json(t)::text),'') FROM public.uat_members t) ||
        (SELECT coalesce(string_agg(row_to_json(t)::text,chr(10) ORDER BY row_to_json(t)::text),'') FROM uat_private.workflow_planner_entitlement t) ||
        (SELECT coalesce(string_agg(row_to_json(t)::text,chr(10) ORDER BY row_to_json(t)::text),'') FROM uat_private.workflow_project t) ||
        (SELECT coalesce(string_agg(row_to_json(t)::text,chr(10) ORDER BY row_to_json(t)::text),'') FROM uat_private.workflow_event t))`;
      const before=await client.query(`SELECT (SELECT count(*) FROM auth.users) AS users,
        (SELECT count(*) FROM auth.sessions) AS sessions,
        (SELECT count(*) FROM pl_fixture.session_authority WHERE revoked_at IS NULL) AS authorities,
        (SELECT count(*) FROM pl_fixture.settings s WHERE (s.keeper_pid IS NULL) <> (s.keeper_backend_start IS NULL)) AS partial_keeper_pairs,
        (SELECT count(*) FROM pl_fixture.settings s JOIN pg_catalog.pg_stat_activity a
          ON a.pid=s.keeper_pid AND a.backend_start=s.keeper_backend_start) AS matching_keeper_backends,
        (SELECT count(*) FROM pg_catalog.pg_stat_activity a WHERE
          a.usename='pl_fixture_issuer' AND a.application_name='pl-fixture-issuer-keeper'
          AND a.backend_type='client backend') AS active_issuer_keepers,
        (SELECT count(*) FROM pl_fixture.settings WHERE singleton IS TRUE) AS settings,
        (SELECT count(*) FROM pg_catalog.pg_trigger WHERE tgrelid='auth.users'::regclass AND NOT tgisinternal) AS triggers,
        (SELECT count(*) FROM auth.users WHERE id=ANY($1::uuid[])) AS overlap,
        (SELECT md5(coalesce(string_agg(row_to_json(u)::text,chr(10) ORDER BY u.id),'')) FROM auth.users u) AS before_fingerprint,
        ${otherFingerprint} AS other_fingerprint`,[subjects]);
      const b=before.rows?.[0];
      if(before.rows?.length!==1 || ['sessions','authorities','partial_keeper_pairs','matching_keeper_backends','active_issuer_keepers','triggers','overlap'].some(k=>Number(b[k])!==0) || Number(b.settings)!==1) fail();
      const added=await client.query('INSERT INTO auth.users(id) SELECT unnest($1::uuid[])',[subjects]);
      if(added.rowCount!==9) fail();
      const after=await client.query(`SELECT (SELECT count(*) FROM auth.users WHERE id=ANY($1::uuid[]) AND email IS NULL AND encrypted_password IS NULL AND deleted_at IS NULL) AS expected_users,
        (SELECT count(*) FROM auth.users) AS total_users,
        (SELECT md5(coalesce(string_agg(row_to_json(u)::text,chr(10) ORDER BY u.id),'')) FROM auth.users u WHERE NOT (id=ANY($1::uuid[]))) AS previous_fingerprint,
        ${otherFingerprint} AS other_fingerprint`,[subjects]);
      const a=after.rows?.[0];
      if(after.rows?.length!==1 || Number(a.expected_users)!==9 || Number(a.total_users)!==Number(b.users)+9 ||
        a.previous_fingerprint!==b.before_fingerprint || typeof b.other_fingerprint!=='string' || a.other_fingerprint!==b.other_fingerprint ||
        await assertOwned(target)!==true || await assertGatewayClosed(target)!==true) fail();
      commitStarted=true;
      await client.query('COMMIT');
      committed=true;
      return receipt;
      } catch {
        if(client) await client.query('ROLLBACK').catch(()=>{});
        if(touched) await hold();
        if(commitStarted) throw Error('signed_fixture_seed_failed_commit_unconfirmed');
        fail();
      } finally {
        if(client) { const c=client; client=undefined; await c.end().catch(async()=>{
          if(touched) await hold();
          throw Error(commitStarted?'signed_fixture_seed_failed_commit_unconfirmed':'signed_fixture_seed_failed');
        }); }
        if(committed) callbackCompleted=true;
      }
    });
    if(!callbackStarted || !callbackCompleted || result!==receipt) fail();
    return receipt;
  } catch (error) {
    if(client) await client.query('ROLLBACK').catch(()=>{});
    if(touched) await hold();
    if(/^signed_fixture_seed_failed_(quarantine_unconfirmed|commit_unconfirmed)$/.test(error?.message||'')) throw error;
    if(commitStarted) throw Error('signed_fixture_seed_failed_commit_unconfirmed');
    fail();
  } finally {
    if(client) await client.end().catch(()=>{throw Error('signed_fixture_seed_failed');});
  }
}
