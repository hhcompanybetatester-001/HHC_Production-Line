import test from 'node:test';
import assert from 'node:assert/strict';
import { setupOwner } from '../integration-tests/signed-native/owner-setup.mjs';

const target={host:'127.0.0.1',port:59151,database:'pl_signed_fixture_0123456789abcdef',dataDirectory:'C:\\isolated\\data',
  expectedIssuer:'http://127.0.0.1:33373/auth/v1/simulated',issuer:'http://127.0.0.1:60855/auth/v1/simulated',
  issuerPin:'8d1200a4d08dc3ae30d4d5b91c33ee3bb537a7c6',issuerOwner:'integration-runner',hubPort:60854,sourcePort:60856};
function fixture(overrides={}){
  const calls=[]; let holds=0; let leased=false;
  class Client {
    async connect(){assert.equal(leased,true)} async end(){if(overrides.closeError)throw Error('close')}
    async query(sql,args){
      calls.push([sql,args]);
      if(sql.includes('inet_server_addr'))return {rows:[{database:target.database,role:'postgres',host:target.host,port:target.port,data_directory:target.dataDirectory,superuser:true}]};
      if(sql.includes('pg_try_advisory_xact_lock'))return {rows:[{acquired:args[1]!==overrides.busy}]};
      if(sql.includes('AS unsafe_logging'))return {rows:[{unsafe_logging:0}]};
      if(sql.includes('AS state_ok'))return {rows:[{state_ok:true,metadata_fingerprint:'same',...overrides.state}]};
      if(sql.includes('AS role_ok'))return {rows:[{role_ok:true,...overrides.roles}]};
      if(sql.startsWith('UPDATE pl_fixture.settings'))return {rowCount:overrides.casFailure?0:1};
      if(sql==='COMMIT' && overrides.commitFailure)throw Error('unknown');
      return {rows:[],rowCount:0};
    }
  }
  const opts={Client,password:'x'.repeat(40),target,assertOwned:async()=>true,assertClosed:async()=>true,
    assertIssuerApproved:async()=>true,assertLoggingSafe:async()=>true,withQuiescence:async(_t,fn)=>{leased=true;try{return await fn()}finally{leased=false}},
    readPrivateSetup:async()=>({issuerPassword:'i'.repeat(40),authenticatorPassword:'a'.repeat(40)}),
    quarantine:async()=>{holds++;return true;},...overrides.options};
  return {opts,calls,get holds(){return holds}};
}
test('sets only the two existing role passwords and compares issuer in one transaction',async()=>{
 const f=fixture(); assert.deepEqual(await setupOwner(f.opts),{scope:'synthetic-local-only',configured:true});
 assert.ok(f.calls.some(([q])=>q==='COMMIT')); assert.equal(f.calls.filter(([q])=>q.startsWith('UPDATE pl_fixture.settings')).length,1);
 assert.equal(f.calls.filter(([q])=>q.includes('ALTER ROLE')).length,1);
 assert.equal(f.calls.some(([q])=>q.includes('i'.repeat(40))||q.includes('a'.repeat(40))),false);
 assert.deepEqual(f.calls.find(([q])=>q.includes("set_config('pl_fixture.setup_issuer_password'"))[1],['i'.repeat(40),'a'.repeat(40)]);
});
for(const [name,config] of [
 ['non-quiescent',{options:{assertClosed:async()=>false}}], ['unowned',{options:{assertOwned:async()=>false}}],
 ['unapproved issuer',{options:{assertIssuerApproved:async()=>false}}], ['unsafe logging',{options:{assertLoggingSafe:async()=>false}}],
 ['same credentials',{options:{readPrivateSetup:async()=>({issuerPassword:'a'.repeat(40),authenticatorPassword:'a'.repeat(40)})}}],
 ['busy keeper lock',{busy:0}], ['busy control lock',{busy:2}],
 ['invalid session/keeper state',{state:{state_ok:false}}], ['invalid role or ACL',{roles:{role_ok:false}}], ['CAS mismatch',{casFailure:true}],
]) test(`denies ${name}`,async()=>{const f=fixture(config);await assert.rejects(setupOwner(f.opts),/setup_failed/);assert.equal(f.calls.some(([q])=>q==='COMMIT'),false)});
test('commit ambiguity requires hold and reconciliation',async()=>{const f=fixture({commitFailure:true});await assert.rejects(setupOwner(f.opts),/commit_unconfirmed/);assert.equal(f.holds,1)});
test('release failure after commit requires hold and reconciliation',async()=>{const f=fixture();const acquire=f.opts.withQuiescence;f.opts.withQuiescence=async(t,w)=>{await acquire(t,w);throw Error('release')};await assert.rejects(setupOwner(f.opts),/commit_unconfirmed/);assert.equal(f.holds,1)});
test('fabricated callback success is refused',async()=>{const f=fixture({options:{withQuiescence:async()=>({scope:'synthetic-local-only',configured:true})}});await assert.rejects(setupOwner(f.opts),/setup_failed/)});
test('unconfirmed quarantine is explicit',async()=>{const f=fixture({commitFailure:true,options:{quarantine:async()=>undefined}});await assert.rejects(setupOwner(f.opts),/quarantine_unconfirmed/)});
test('connection close failure after commit requires reconciliation',async()=>{const f=fixture({closeError:true});await assert.rejects(setupOwner(f.opts),/commit_unconfirmed/);assert.equal(f.holds,1)});
test('role audit covers column grants, SET ROLE chains, table owners and private function exposure',async()=>{
 const f=fixture();await setupOwner(f.opts);const sql=f.calls.find(([q])=>q.includes('AS role_ok'))[0];
 for(const [role,table] of [['pl_fixture_issuer','pl_fixture.settings'],['pl_fixture_issuer','auth.sessions'],['pl_fixture_issuer','auth.users'],
   ['pl_fixture_authenticator','pl_fixture.settings'],['pl_fixture_authenticator','auth.users'],['pl_fixture_authenticator','auth.sessions'],['pl_fixture_authenticator','pl_fixture.session_authority']])
   for(const permission of ['INSERT','UPDATE'])assert.ok(sql.includes(`has_any_column_privilege('${role}','${table}','${permission}')`),`${role} ${table} ${permission}`);
 assert.ok(sql.includes("has_column_privilege('pl_fixture_issuer','pl_fixture.session_authority','session_id','UPDATE')"));
 assert.ok(sql.includes("pg_has_role('authenticated','pl_fixture_issuer','SET')"));
 assert.ok(sql.includes("pg_has_role('anon','service_role','SET')"));
 assert.ok(sql.includes("'pl_fixture.keeper_active()'::regprocedure"));
 assert.ok(sql.includes("'pl_fixture.authorize_request()'::regprocedure"));
 assert.match(sql,/relowner/);assert.match(sql,/proowner/);assert.match(sql,/has_function_privilege/);
});
test('denies effective column and table access to private authority for API roles',async()=>{
 const f=fixture();await setupOwner(f.opts);const sql=f.calls.find(([q])=>q.includes('AS role_ok'))[0];
 assert.ok(sql.includes("NOT has_any_column_privilege('pl_fixture_authenticator','pl_fixture.session_authority','SELECT')"));
 assert.ok(sql.includes("ARRAY['anon','authenticated']"));
 assert.ok(sql.includes("ARRAY['SELECT','INSERT','UPDATE','REFERENCES']"));
 assert.ok(sql.includes("ARRAY['DELETE','TRUNCATE','TRIGGER']"));
 assert.match(sql,/has_any_column_privilege\(u\.role_name,t\.table_oid,p\.privilege_name\)/);
 assert.match(sql,/pg_auth_members m JOIN pg_catalog\.pg_roles u ON u\.oid=m\.member WHERE u\.rolname IN \('anon','authenticated'\)/);
});
