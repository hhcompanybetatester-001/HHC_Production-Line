import test from 'node:test';
import assert from 'node:assert/strict';
import { seedSubjects } from './seed-subjects.mjs';

const subjects = Array.from({length:9},(_,i)=>`11111111-1111-4111-8111-${String(i+1).padStart(12,'0')}`);
const subject = subjects[0];
const target = {host:'127.0.0.1',port:59151,database:'pl_signed_fixture_0123456789abcdef',dataDirectory:'C:\\isolated\\data'};
function fixture(overrides={}) {
  const queries=[]; let quarantined=0; let inLease=false;
  class Client {
    async connect() { assert.equal(inLease,true); }
    async end() {if(overrides.endFailure) throw Error('uncertain close');}
    async query(sql, values) {
      queries.push([sql,values]);
      if (sql.includes('inet_server_addr')) return {rows:[{database:target.database,role:'postgres',host:target.host,port:target.port,data_directory:target.dataDirectory,superuser:true}]};
      if (sql.includes('pg_try_advisory_xact_lock')) return {rows:[{acquired:values[1]!==overrides.busyLock}]};
      if (sql.includes('AS users')) return {rows:[{users:2,sessions:0,authorities:0,keepers:0,partial_keeper_pairs:0,matching_keeper_backends:0,active_issuer_keepers:0,settings:1,triggers:0,overlap:0,before_fingerprint:'same',other_fingerprint:'other',...overrides.state}]};
      if (sql.startsWith('INSERT INTO auth.users')) return {rowCount:values[0].length};
      if (sql.includes('AS expected_users')) return {rows:[{expected_users:9,total_users:11,previous_fingerprint:overrides.changed?'changed':'same',other_fingerprint:overrides.otherChanged?'changed':'other'}]};
      if (sql==='COMMIT' && overrides.commitFailure) throw Error('uncertain commit');
      return {rows:[],rowCount:0};
    }
  }
  const opts={Client,password:'a'.repeat(32),target,assertOwned:async()=>true,
    withQuiescence:async (_target,work)=>{inLease=true; try{return await work();}finally{inLease=false;}},
    assertGatewayClosed:async()=>true,readPrivateManifest:async()=>({subjects}),
    quarantine:async()=>{quarantined++;return true;},...overrides.options};
  return {opts,queries,get quarantined(){return quarantined;},get inLease(){return inLease;}};
}
test('inserts only IDs in one quiescent transaction and returns no identifiers',async()=>{
  const f=fixture(); const result=await seedSubjects(f.opts);
  assert.deepEqual(result,{scope:'synthetic-local-only',seededCount:9});
  assert.equal(f.queries.filter(([q])=>q.startsWith('INSERT INTO auth.users')).length,1);
  assert.deepEqual(f.queries.find(([q])=>q.startsWith('INSERT INTO auth.users'))[1],[subjects]);
  assert.ok(f.queries.some(([q])=>q==='COMMIT')); assert.equal(f.quarantined,0);
});
for (const [name,options] of [
  ['duplicate subjects',{readPrivateManifest:async()=>({subjects:[...subjects.slice(0,8),subject]})}],
  ['non-subject fields',{readPrivateManifest:async()=>({subjects,role:'admin'})}],
  ['non-UUID subject',{readPrivateManifest:async()=>({subjects:['nope']})}],
  ['unattested owner',{assertOwned:async()=>false}],
  ['open gateway',{assertGatewayClosed:async()=>false}],
]) test(`rejects ${name}`,async()=>{const f=fixture({options});await assert.rejects(seedSubjects(f.opts),/seed_failed/);assert.equal(f.queries.some(([q])=>q.startsWith('INSERT INTO auth.users')),false);});
for(const key of ['sessions','authorities','partial_keeper_pairs','matching_keeper_backends','active_issuer_keepers','triggers','overlap']) test(`rejects existing ${key}`,async()=>{
  const f=fixture({state:{[key]:1}}); await assert.rejects(seedSubjects(f.opts),/seed_failed/);
  assert.equal(f.queries.some(([q])=>q.startsWith('INSERT INTO auth.users')),false);
});
test('permits a stale pair, including an unrelated PID reuse with a different backend start',async()=>{
  const f=fixture({state:{keepers:1}});
  assert.equal((await seedSubjects(f.opts)).seededCount,9);
  const q=f.queries.find(([sql])=>sql.includes('AS users'))[0];
  assert.match(q,/a\.pid\s*=\s*s\.keeper_pid/);
  assert.match(q,/a\.backend_start\s*=\s*s\.keeper_backend_start/);
  const stateIndex=f.queries.findIndex(([sql])=>sql.includes('AS users'));
  assert.deepEqual(f.queries.slice(0,stateIndex).filter(([sql])=>sql.includes('pg_try_advisory_xact_lock')).map(([,values])=>values[1]),[2,0]);
  assert.equal(f.queries.some(([sql])=>/UPDATE\s+pl_fixture\.settings|DELETE\s+FROM\s+pl_fixture\.settings/i.test(sql)),false);
});
for(const key of [0,2]) test(`rejects a busy advisory lock ${key}`,async()=>{
  const f=fixture({busyLock:key}); await assert.rejects(seedSubjects(f.opts),/seed_failed/);
  assert.equal(f.queries.some(([q])=>q.startsWith('INSERT INTO auth.users')),false);
});
test('rejects a reused PID with a different start if it is an active issuer keeper',async()=>{
  const f=fixture({state:{keepers:1,matching_keeper_backends:0,active_issuer_keepers:1}});
  await assert.rejects(seedSubjects(f.opts),/seed_failed/);
  assert.equal(f.queries.some(([q])=>q.startsWith('INSERT INTO auth.users')),false);
});
test('uncertain commit quarantines rather than reporting success',async()=>{
  const f=fixture({commitFailure:true}); await assert.rejects(seedSubjects(f.opts),/seed_failed/); assert.equal(f.quarantined,1);
});
test('preserves previous user rows or rolls back',async()=>{
  const f=fixture({changed:true}); await assert.rejects(seedSubjects(f.opts),/seed_failed/);
  assert.ok(f.queries.some(([q])=>q==='ROLLBACK')); assert.equal(f.queries.some(([q])=>q==='COMMIT'),false);
});
test('failed connection close quarantines while the owner interlock is held',async()=>{
  let quarantinedInLease=false; const f=fixture({endFailure:true});
  f.opts.quarantine=async()=>{quarantinedInLease=f.inLease;return true;};
  await assert.rejects(seedSubjects(f.opts),/seed_failed/); assert.equal(quarantinedInLease,true);
});
test('rejects unrelated state changes',async()=>{
  const f=fixture({otherChanged:true}); await assert.rejects(seedSubjects(f.opts),/seed_failed/);
  assert.equal(f.queries.some(([q])=>q==='COMMIT'),false);
});
test('unconfirmed quarantine is explicit and never reports success',async()=>{
  const f=fixture({commitFailure:true,options:{quarantine:async()=>undefined}});
  await assert.rejects(seedSubjects(f.opts),/quarantine_unconfirmed/);
});
test('accepts all canonical Postgres UUID bit patterns',async()=>{
  const unusual=['00000000-0000-0000-0000-000000000001',...subjects.slice(1)];
  const f=fixture({options:{readPrivateManifest:async()=>({subjects:unusual})}});
  assert.equal((await seedSubjects(f.opts)).seededCount,9);
});
test('release error after successful commit forces quarantine and reconciliation',async()=>{
  const f=fixture(); const acquire=f.opts.withQuiescence;
  f.opts.withQuiescence=async(target,work)=>{await acquire(target,work);throw Error('release failure');};
  await assert.rejects(seedSubjects(f.opts),/commit_unconfirmed/);
  assert.ok(f.queries.some(([q])=>q==='COMMIT')); assert.equal(f.quarantined,1);
});
test('interlock cannot fabricate success without running the callback',async()=>{
  const f=fixture({options:{withQuiescence:async()=>({scope:'synthetic-local-only',seededCount:9})}});
  await assert.rejects(seedSubjects(f.opts),/seed_failed/);
  assert.equal(f.queries.length,0);
});
