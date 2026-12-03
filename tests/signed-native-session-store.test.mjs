import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSignedFixtureSessionStore } from '../integration-tests/signed-native-session-store.mjs';

// Component doubles only; these tests do not establish a signed PG session.
const member='12345678-1234-4234-8234-123456789abc';
const other='12345678-1234-4234-8234-123456789abd';
const session='12345678-1234-4234-8234-123456789abe';
const target={database:'pl_signed_fixture_0123456789abcdef',port:60331,issuer:'http://127.0.0.1:60332/auth/v1/simulated'};
const record={subjectId:member,sessionId:session,familyId:session,expiresAt:2000000600};
function fixture({failure}={}) {
  const calls=[],quarantines=[];let saved=null,auth=null,failCommit=failure==='commit';
  const connect=async()=>({
    async query(sql,params=[]) {
      calls.push(sql);
      if(failCommit&&sql==='COMMIT')throw Error('untrusted driver detail');
      if(failure==='read'&&sql.startsWith('SELECT subject_id'))throw Error('synthetic database unavailable');
      if(sql.includes('current_database()'))return {rows:[{database:failure==='target'?'postgres':target.database,role:'pl_fixture_issuer',host:'127.0.0.1/32',port:target.port}]};
      if(sql.startsWith('SELECT issuer FROM pl_fixture.settings'))return {rows:[{issuer:target.issuer}]};
      if(sql.startsWith('INSERT INTO pl_fixture.session_authority')){if(saved)throw Error('unique');saved={...record};return {rows:[{session_id:session}]};}
      if(sql.startsWith('INSERT INTO auth.sessions')){auth={id:params[0],user_id:params[1]};return {rows:[]};}
      if(sql.startsWith('SELECT subject_id'))return {rows:saved?[{subject_id:saved.subjectId,family_id:saved.familyId,expires_epoch:saved.expiresAt,revoked:saved.revoked===true,fresh:saved.fresh!==false}]:[]};
      if(sql.startsWith('SELECT user_id FROM auth.sessions'))return {rows:auth?[{user_id:auth.user_id}]:[]};
      if(sql.startsWith('UPDATE pl_fixture.session_authority')){if(saved)saved.revoked=true;return {rows:[]};}
      if(sql.startsWith('DELETE FROM auth.sessions')){auth=null;return {rows:[]};}
      return {rows:[]};
    },async end(){calls.push('END_CLIENT');}
  });
  const store=createSignedFixtureSessionStore({target,allowedSubjects:[member,other],connect,assertOwned:async()=>true,
    quarantine:async()=>{quarantines.push('closed');return true;},now:()=>2000000000});
  return {store,calls,quarantines,seed(){saved={...record};auth={id:session,user_id:member};},expireNative(){saved.fresh=false;},dropNative(){auth=null;},allowCommit(){failCommit=false;}};
}
test('create stores both rows in one transaction and issuer is live only while both match',async()=>{
  const f=fixture();await f.store.create(record);assert.equal(await f.store.isActive(record),true);
  const authority=f.calls.findIndex(sql=>sql.startsWith('INSERT INTO pl_fixture.session_authority'));
  const native=f.calls.findIndex(sql=>sql.startsWith('INSERT INTO auth.sessions'));
  const lock=f.calls.findIndex(sql=>sql.startsWith('SELECT pg_catalog.pg_advisory_xact_lock('));
  assert(lock>=0&&authority>lock&&native>authority);assert(f.calls.includes('COMMIT'));
  assert(f.calls.some(sql=>sql.startsWith('SELECT pg_catalog.pg_advisory_xact_lock_shared(')));
  await f.store.revoke(record);assert.equal(await f.store.isActive(record),false);
});
test('validation denies unregistered actor, inconsistent family and unknown target before connecting',async()=>{
  const f=fixture();
  for(const bad of [{...record,subjectId:'12345678-1234-4234-8234-123456789abb'}, {...record,familyId:other}, {...record,expiresAt:1}])
    await assert.rejects(f.store.create(bad),/fixture_session_invalid/);
  assert.equal(f.calls.length,0);
  assert.throws(()=>createSignedFixtureSessionStore({target:{...target,database:'postgres'},allowedSubjects:[member],connect:async()=>{},assertOwned:async()=>true,quarantine:async()=>{}}),/fixture_target_invalid/);
});
test('unknown commit quarantines before reporting a sanitized failure',async()=>{
  const f=fixture({failure:'commit'});
  await assert.rejects(f.store.create(record),e=>e.message==='fixture_outcome_unknown'&&!e.message.includes('driver'));
  assert.deepEqual(f.quarantines,['closed']);
  f.allowCommit();await f.store.reconcile(record);assert.equal(await f.store.isActive(record),false);
  await f.store.reconcile(record);assert.equal(await f.store.isActive(record),false);
});
test('issuer requires the native row and quarantines if ownership cannot be verified',async()=>{
  const f=fixture();f.seed();f.expireNative();assert.equal(await f.store.isActive(record),false);
  f.seed();f.dropNative();assert.equal(await f.store.isActive(record),false);
  let connections=0,closed=0;
  const store=createSignedFixtureSessionStore({target,allowedSubjects:[member],connect:async()=>{connections++;},assertOwned:async()=>false,quarantine:async()=>{closed++;return true;},now:()=>2000000000});
  await assert.rejects(store.create(record),/fixture_target_invalid/);assert.equal(connections,0);assert.equal(closed,1);
});
test('issuer unsafe callback requests quarantine and never acknowledges a global logout',async()=>{
  const f=fixture();await f.store.onUnsafe();assert.deepEqual(f.quarantines,['closed']);
});
test('database outage throws and quarantines rather than claiming an inactive account',async()=>{
  const f=fixture({failure:'read'});f.seed();
  await assert.rejects(f.store.isActive(record),/fixture_store_unavailable/);assert.deepEqual(f.quarantines,['closed']);
});
test('wrong connected database is rejected before reading fixture rows',async()=>{
  const f=fixture({failure:'target'});
  await assert.rejects(f.store.create(record),/fixture_target_invalid/);
  assert.equal(f.calls.some(sql=>sql.includes('FROM pl_fixture.settings')),false);
  assert.equal(f.calls.some(sql=>sql.startsWith('INSERT ')),false);assert.deepEqual(f.quarantines,['closed']);
});
test('the current runner tuple still requires explicit ownership attestation',async()=>{
  const ownedTarget={...target,issuer:'http://127.0.0.1:60855/auth/v1/simulated',sourcePort:60856,hubPort:60854,
    issuerPin:'89db431970e27aab67bfed9793deb3ba9be140ea',issuerOwner:'integration-runner'};
  let connected=0,closed=0;
  const options={target:ownedTarget,allowedSubjects:[member],connect:async()=>{connected++;},assertOwned:async()=>false,quarantine:async()=>{closed++;return true;},now:()=>2000000000};
  const store=createSignedFixtureSessionStore(options);await assert.rejects(store.create(record),/fixture_target_invalid/);
  assert.equal(connected,0);assert.equal(closed,1);
  assert.throws(()=>createSignedFixtureSessionStore({...options,target:{...ownedTarget,issuerPin:'wrong'}}),/fixture_target_invalid/);
});
test('an unconfirmed quarantine is itself an error',async()=>{
  const store=createSignedFixtureSessionStore({target,allowedSubjects:[member],connect:async()=>{},assertOwned:async()=>false,quarantine:async()=>false,now:()=>2000000000});
  await assert.rejects(store.create(record),/fixture_quarantine_failed/);
});
