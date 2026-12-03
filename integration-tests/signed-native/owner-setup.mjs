import { win32 } from 'node:path';

// Private input, logging safety and the exclusive process/ingress lease are owner trust boundaries.
export async function setupOwner({Client,password,target,assertOwned,assertClosed,assertIssuerApproved,assertLoggingSafe,withQuiescence,readPrivateSetup,quarantine}={}) {
  let client,touched=false,commitStarted=false,committed=false,started=false,completed=false;
  const receipt={scope:'synthetic-local-only',configured:true};
  const error=code=>{throw Error(`signed_fixture_setup_failed${code?'_'+code:''}`)};
  const hold=async()=>{let ok=false;try{ok=await Promise.resolve().then(()=>quarantine())===true}catch{} touched=false;if(!ok)error('quarantine_unconfirmed')};
  const norm=value=>win32.normalize(value).replace(/[\\/]+$/,'').toLowerCase();
  try {
    if(typeof Client!=='function'||typeof password!=='string'||!/^[A-Za-z0-9_-]{32,256}$/.test(password)||
       !target||target.host!=='127.0.0.1'||!Number.isInteger(target.port)||target.port<1024||target.port>65535||
       [574,578,580,581,608].includes(Math.floor(target.port/100))||!/^pl_signed_fixture_[0-9a-f]{16}$/.test(target.database||'')||
       typeof target.dataDirectory!=='string'||!win32.isAbsolute(target.dataDirectory)||target.dataDirectory.startsWith('\\\\')||
       target.expectedIssuer!=='http://127.0.0.1:33373/auth/v1/simulated'||target.issuer!=='http://127.0.0.1:60855/auth/v1/simulated'||
       target.hubPort!==60854||target.sourcePort!==60856||target.issuerOwner!=='integration-runner'||!/^[0-9a-f]{40}$/.test(target.issuerPin||'')||
       [assertOwned,assertClosed,assertIssuerApproved,assertLoggingSafe,withQuiescence,readPrivateSetup,quarantine].some(f=>typeof f!=='function')) error();
    const result=await withQuiescence(target,async()=>{
      if(started)error(); started=true;
      try {
        if(await assertOwned(target)!==true||await assertClosed(target)!==true||await assertIssuerApproved(target)!==true||await assertLoggingSafe(target)!==true)error();
        const secrets=await readPrivateSetup();
        if(!secrets||Object.keys(secrets).sort().join(',')!=='authenticatorPassword,issuerPassword'||
           !/^[A-Za-z0-9_-]{32,256}$/.test(secrets.issuerPassword||'')||!/^[A-Za-z0-9_-]{32,256}$/.test(secrets.authenticatorPassword||'')||
           secrets.issuerPassword===secrets.authenticatorPassword||secrets.issuerPassword===password||secrets.authenticatorPassword===password)error();
        client=new Client({host:target.host,port:target.port,database:target.database,user:'postgres',password,connectionTimeoutMillis:5000,statement_timeout:10000});
        await client.connect();touched=true;
        await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        const identity=await client.query(`SELECT current_database() AS database,current_user AS role,inet_server_addr()::text AS host,
          inet_server_port() AS port,current_setting('data_directory') AS data_directory,
          (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname=current_user) AS superuser`);
        const db=identity.rows?.[0];
        if(identity.rows?.length!==1||db.database!==target.database||db.role!=='postgres'||db.superuser!==true||
           !['127.0.0.1','127.0.0.1/32'].includes(db.host)||Number(db.port)!==target.port||
           norm(db.data_directory)!==norm(target.dataDirectory)||await assertOwned(target)!==true||await assertClosed(target)!==true)error();
        for(const key of [2,0]){const lock=await client.query('SELECT pg_try_advisory_xact_lock($1::integer,$2::integer) AS acquired',[1347179334,key]);if(lock.rows?.length!==1||lock.rows[0].acquired!==true)error()}
        await client.query('LOCK TABLE pl_fixture.settings,pl_fixture.session_authority,auth.sessions IN SHARE ROW EXCLUSIVE MODE');
        const state=await client.query(`SELECT (count(*)=1 AND bool_and(singleton IS TRUE AND issuer=$1) AND
          bool_and((keeper_pid IS NULL)=(keeper_backend_start IS NULL)) AND
          NOT EXISTS (SELECT 1 FROM pl_fixture.settings s JOIN pg_catalog.pg_stat_activity a ON a.pid=s.keeper_pid AND a.backend_start=s.keeper_backend_start) AND
          NOT EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity WHERE usename IN ('pl_fixture_issuer','pl_fixture_authenticator') AND backend_type='client backend') AND
          NOT EXISTS (SELECT 1 FROM auth.sessions) AND NOT EXISTS (SELECT 1 FROM pl_fixture.session_authority WHERE revoked_at IS NULL) AND
          NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid='pl_fixture.settings'::regclass AND NOT tgisinternal)) AS state_ok,
          md5(jsonb_build_array(min(keeper_pid),min(keeper_backend_start))::text) AS metadata_fingerprint FROM pl_fixture.settings`,[target.expectedIssuer]);
        if(state.rows?.length!==1||state.rows[0].state_ok!==true||typeof state.rows[0].metadata_fingerprint!=='string')error();
        const roles=await client.query(`SELECT (
          (SELECT count(*) FROM pg_catalog.pg_roles WHERE rolname IN ('pl_fixture_issuer','pl_fixture_authenticator') AND rolcanlogin AND NOT rolsuper AND NOT rolinherit AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication)=2 AND
          (SELECT count(*) FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles r ON r.oid=m.roleid JOIN pg_catalog.pg_roles u ON u.oid=m.member WHERE r.rolname IN ('pl_fixture_issuer','pl_fixture_authenticator') OR u.rolname IN ('pl_fixture_issuer','pl_fixture_authenticator'))=2 AND
          (SELECT count(*) FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles r ON r.oid=m.roleid JOIN pg_catalog.pg_roles u ON u.oid=m.member WHERE u.rolname='pl_fixture_authenticator' AND r.rolname IN ('anon','authenticated') AND NOT m.admin_option AND NOT m.inherit_option AND m.set_option)=2 AND
          NOT has_schema_privilege('pl_fixture_issuer','auth','CREATE') AND NOT has_schema_privilege('pl_fixture_issuer','pl_fixture','CREATE') AND
          has_table_privilege('pl_fixture_issuer','pl_fixture.session_authority','SELECT') AND has_table_privilege('pl_fixture_issuer','pl_fixture.session_authority','INSERT') AND
          has_column_privilege('pl_fixture_issuer','pl_fixture.session_authority','revoked_at','UPDATE') AND NOT has_table_privilege('pl_fixture_issuer','pl_fixture.session_authority','DELETE') AND
          NOT has_table_privilege('pl_fixture_issuer','pl_fixture.session_authority','UPDATE') AND
          NOT has_column_privilege('pl_fixture_issuer','pl_fixture.session_authority','subject_id','UPDATE') AND
          NOT has_column_privilege('pl_fixture_issuer','pl_fixture.session_authority','family_id','UPDATE') AND
          NOT has_column_privilege('pl_fixture_issuer','pl_fixture.session_authority','expires_at','UPDATE') AND
          has_column_privilege('pl_fixture_issuer','auth.sessions','id','SELECT') AND has_column_privilege('pl_fixture_issuer','auth.sessions','user_id','SELECT') AND
          has_column_privilege('pl_fixture_issuer','auth.sessions','id','INSERT') AND has_column_privilege('pl_fixture_issuer','auth.sessions','user_id','INSERT') AND
          has_table_privilege('pl_fixture_issuer','auth.sessions','DELETE') AND NOT has_table_privilege('pl_fixture_issuer','auth.sessions','UPDATE') AND
          NOT has_table_privilege('pl_fixture_issuer','pl_fixture.settings','UPDATE') AND NOT has_table_privilege('pl_fixture_issuer','auth.users','INSERT') AND
          NOT has_table_privilege('pl_fixture_issuer','auth.users','UPDATE') AND NOT has_table_privilege('pl_fixture_issuer','auth.users','DELETE') AND
          NOT has_schema_privilege('pl_fixture_authenticator','auth','CREATE') AND NOT has_schema_privilege('pl_fixture_authenticator','pl_fixture','CREATE') AND
          NOT has_any_column_privilege('pl_fixture_authenticator','pl_fixture.session_authority','SELECT') AND NOT has_any_column_privilege('pl_fixture_authenticator','auth.sessions','SELECT') AND
          NOT has_any_column_privilege('pl_fixture_authenticator','auth.sessions','INSERT') AND NOT has_table_privilege('pl_fixture_authenticator','auth.sessions','DELETE') AND
          NOT has_any_column_privilege('pl_fixture_issuer','pl_fixture.settings','INSERT') AND NOT has_any_column_privilege('pl_fixture_issuer','pl_fixture.settings','UPDATE') AND
          NOT has_table_privilege('pl_fixture_issuer','pl_fixture.settings','DELETE') AND
          has_any_column_privilege('pl_fixture_issuer','auth.sessions','INSERT') AND NOT has_any_column_privilege('pl_fixture_issuer','auth.sessions','UPDATE') AND
          NOT has_any_column_privilege('pl_fixture_issuer','auth.users','INSERT') AND NOT has_any_column_privilege('pl_fixture_issuer','auth.users','UPDATE') AND
          NOT has_column_privilege('pl_fixture_issuer','pl_fixture.session_authority','session_id','UPDATE') AND
          NOT has_any_column_privilege('pl_fixture_authenticator','pl_fixture.settings','INSERT') AND NOT has_any_column_privilege('pl_fixture_authenticator','pl_fixture.settings','UPDATE') AND
          NOT has_any_column_privilege('pl_fixture_authenticator','auth.users','INSERT') AND NOT has_any_column_privilege('pl_fixture_authenticator','auth.users','UPDATE') AND
          NOT has_any_column_privilege('pl_fixture_authenticator','auth.sessions','UPDATE') AND
          NOT has_any_column_privilege('pl_fixture_authenticator','pl_fixture.session_authority','INSERT') AND NOT has_any_column_privilege('pl_fixture_authenticator','pl_fixture.session_authority','UPDATE') AND
          NOT has_any_column_privilege('pl_fixture_authenticator','pl_fixture.settings','SELECT') AND NOT has_any_column_privilege('pl_fixture_authenticator','auth.users','SELECT') AND
          NOT has_table_privilege('pl_fixture_authenticator','pl_fixture.settings','DELETE') AND NOT has_table_privilege('pl_fixture_authenticator','auth.users','DELETE') AND
          NOT has_table_privilege('pl_fixture_authenticator','pl_fixture.session_authority','DELETE') AND
          (SELECT count(*) FROM pg_catalog.pg_attribute WHERE attrelid='auth.sessions'::regclass AND attnum>0 AND NOT attisdropped)=2 AND
          (SELECT count(*) FROM pg_catalog.pg_attribute WHERE attrelid='pl_fixture.session_authority'::regclass AND attnum>0 AND NOT attisdropped)=5 AND
          NOT pg_has_role('authenticated','pl_fixture_issuer','SET') AND NOT pg_has_role('anon','pl_fixture_issuer','SET') AND
          NOT pg_has_role('authenticated','pl_fixture_authenticator','SET') AND NOT pg_has_role('anon','pl_fixture_authenticator','SET') AND
          NOT pg_has_role('authenticated','pl_fixture_checker','SET') AND NOT pg_has_role('anon','pl_fixture_checker','SET') AND
          NOT pg_has_role('authenticated','service_role','SET') AND NOT pg_has_role('anon','service_role','SET') AND
          (SELECT count(*) FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated') AND NOT rolcanlogin AND NOT rolsuper AND NOT rolinherit AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication)=2 AND
          NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles u ON u.oid=m.member WHERE u.rolname IN ('anon','authenticated')) AND
          NOT EXISTS (SELECT 1 FROM unnest(ARRAY['anon','authenticated']) u(role_name)
            CROSS JOIN unnest(ARRAY['auth.users'::regclass,'auth.sessions'::regclass,'pl_fixture.settings'::regclass,'pl_fixture.session_authority'::regclass]) t(table_oid)
            CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) p(privilege_name)
            WHERE has_any_column_privilege(u.role_name,t.table_oid,p.privilege_name)) AND
          NOT EXISTS (SELECT 1 FROM unnest(ARRAY['anon','authenticated']) u(role_name)
            CROSS JOIN unnest(ARRAY['auth.users'::regclass,'auth.sessions'::regclass,'pl_fixture.settings'::regclass,'pl_fixture.session_authority'::regclass]) t(table_oid)
            CROSS JOIN unnest(ARRAY['DELETE','TRUNCATE','TRIGGER']) p(privilege_name)
            WHERE has_table_privilege(u.role_name,t.table_oid,p.privilege_name)) AND
          (SELECT count(*) FROM pg_catalog.pg_roles WHERE rolname='pl_fixture_checker' AND NOT rolcanlogin AND NOT rolsuper AND NOT rolinherit AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication)=1 AND
          NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles r ON r.oid IN (m.roleid,m.member) WHERE r.rolname='pl_fixture_checker') AND
          NOT EXISTS (SELECT 1 FROM unnest(ARRAY['pl_fixture_issuer','pl_fixture_authenticator']) u(role_name)
            CROSS JOIN unnest(ARRAY['auth.users'::regclass,'auth.sessions'::regclass,'pl_fixture.settings'::regclass,'pl_fixture.session_authority'::regclass]) t(table_oid)
            CROSS JOIN unnest(ARRAY['TRUNCATE','REFERENCES','TRIGGER']) p(privilege_name)
            WHERE has_table_privilege(u.role_name,t.table_oid,p.privilege_name)) AND
          NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.oid IN ('auth.users'::regclass,'auth.sessions'::regclass,'pl_fixture.settings'::regclass,'pl_fixture.session_authority'::regclass)
            AND c.relowner IN (SELECT oid FROM pg_catalog.pg_roles WHERE rolname IN ('pl_fixture_issuer','pl_fixture_authenticator','authenticated','anon'))) AND
          (SELECT pg_catalog.pg_get_userbyid(proowner)='pl_fixture_issuer' AND prosecdef FROM pg_catalog.pg_proc WHERE oid='pl_fixture.keeper_active()'::regprocedure) AND
          (SELECT pg_catalog.pg_get_userbyid(proowner)='pl_fixture_checker' AND prosecdef FROM pg_catalog.pg_proc WHERE oid='pl_fixture.authorize_request()'::regprocedure) AND
          has_function_privilege('pl_fixture_checker','pl_fixture.keeper_active()','EXECUTE') AND
          NOT has_function_privilege('authenticated','pl_fixture.keeper_active()','EXECUTE') AND NOT has_function_privilege('anon','pl_fixture.keeper_active()','EXECUTE') AND
          NOT has_function_privilege('service_role','pl_fixture.keeper_active()','EXECUTE') AND NOT has_function_privilege('pl_fixture_authenticator','pl_fixture.keeper_active()','EXECUTE') AND
          has_function_privilege('authenticated','pl_fixture.authorize_request()','EXECUTE') AND NOT has_function_privilege('anon','pl_fixture.authorize_request()','EXECUTE') AND
          NOT has_function_privilege('service_role','pl_fixture.authorize_request()','EXECUTE') AND NOT has_function_privilege('pl_fixture_authenticator','pl_fixture.authorize_request()','EXECUTE')
        ) AS role_ok`);
        if(roles.rows?.length!==1||roles.rows[0].role_ok!==true)error();
        // Secret values enter only as bind parameters, after local logging is disabled.
        await client.query("SET LOCAL log_statement='none'; SET LOCAL log_min_error_statement='panic'; SET LOCAL log_parameter_max_length='0'; SET LOCAL log_parameter_max_length_on_error='0'");
        const logging=await client.query("SELECT (SELECT count(*) FROM pg_catalog.pg_extension WHERE extname='pgaudit') AS unsafe_logging");
        if(logging.rows?.length!==1||Number(logging.rows[0].unsafe_logging)!==0||await assertLoggingSafe(target)!==true)error();
        await client.query("SELECT pg_catalog.set_config('pl_fixture.setup_issuer_password',$1,true),pg_catalog.set_config('pl_fixture.setup_authenticator_password',$2,true)",[secrets.issuerPassword,secrets.authenticatorPassword]);
        await client.query(`DO $setup$ BEGIN
          EXECUTE pg_catalog.format('ALTER ROLE pl_fixture_issuer PASSWORD %L',current_setting('pl_fixture.setup_issuer_password'));
          EXECUTE pg_catalog.format('ALTER ROLE pl_fixture_authenticator PASSWORD %L',current_setting('pl_fixture.setup_authenticator_password'));
        END $setup$`);
        const updated=await client.query('UPDATE pl_fixture.settings SET issuer=$2 WHERE singleton IS TRUE AND issuer=$1',[target.expectedIssuer,target.issuer]);
        if(updated.rowCount!==1)error();
        const after=await client.query(`SELECT (count(*)=1 AND bool_and(singleton IS TRUE AND issuer=$1) AND
          md5(jsonb_build_array(min(keeper_pid),min(keeper_backend_start))::text)=$2) AS state_ok FROM pl_fixture.settings`,[target.issuer,state.rows[0].metadata_fingerprint]);
        if(after.rows?.length!==1||after.rows[0].state_ok!==true||await assertOwned(target)!==true||await assertClosed(target)!==true||await assertIssuerApproved(target)!==true)error();
        commitStarted=true;await client.query('COMMIT');committed=true;return receipt;
      } catch {
        if(client)await client.query('ROLLBACK').catch(()=>{});
        if(touched)await hold();
        if(commitStarted)error('commit_unconfirmed');error();
      } finally {
        if(client){const c=client;client=undefined;await c.end().catch(async()=>{if(touched)await hold();error(commitStarted?'commit_unconfirmed':'')})}
        if(committed)completed=true;
      }
    });
    if(!started||!completed||result!==receipt)error();return receipt;
  } catch(e) {
    if(client)await client.query('ROLLBACK').catch(()=>{});if(touched)await hold();
    if(/^signed_fixture_setup_failed_(quarantine_unconfirmed|commit_unconfirmed)$/.test(e?.message||''))throw e;
    if(commitStarted)error('commit_unconfirmed');error();
  } finally {if(client)await client.end().catch(()=>error())}
}
