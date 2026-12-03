import { randomUUID } from 'node:crypto';
import { createSignedFixtureSessionStore } from './signed-native-session-store.mjs';

// Disposable PostgreSQL component only. No service is started and no signed
// identity is claimed. The runner supplies fresh, already-connected clients.
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const fail=code=>{throw Error(code);};
async function assertGuardClient(client,target) {
  const result=await client.query('SELECT current_database() AS database,current_user AS role,inet_server_addr()::text AS host,inet_server_port() AS port');
  const row=result.rows?.[0];
  if(result.rows?.length!==1||row.database!==target.database||row.role!=='pl_fixture_issuer'||
    !['127.0.0.1','127.0.0.1/32'].includes(row.host)||Number(row.port)!==target.port)fail('fixture_target_invalid');
}
export async function runSignedNativeStorePg({target,allowedSubjects,connect,assertOwned}) {
  if(typeof connect!=='function'||typeof assertOwned!=='function'||await assertOwned(target)!==true)fail('fixture_target_invalid');
  let quarantines=0;
  // No PostgREST/gateway may be running for this injected lost-ACK test.
  const quarantine=async()=>{quarantines++;return true;};
  const store=createSignedFixtureSessionStore({target,allowedSubjects,connect,assertOwned,quarantine});
  const makeRecord=()=>{const sessionId=randomUUID();return {subjectId:allowedSubjects[0],sessionId,familyId:sessionId,expiresAt:Math.floor(Date.now()/1000)+300};};
  const records=[makeRecord(),makeRecord()];let guard;
  try {
    await store.create(records[0]);if(await store.isActive(records[0])!==true)fail('store_create_failed');
    guard=await connect();await guard.query('BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY');await assertGuardClient(guard,target);
    await guard.query("SELECT pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended('pl-fixture-session:' || $1::text,0))",[records[0].sessionId]);
    let finished=false;
    const revocation=store.revoke(records[0]).then(()=>{finished=true;return null;},()=>{finished=true;return 'store_revoke_failed';});
    await wait(150);const blocked=!finished;
    await guard.query('COMMIT');await guard.end();guard=null;
    const revokeError=await revocation;if(!blocked||revokeError||await store.isActive(records[0])!==false)fail('fixture_lock_test_failed');

    let inject=true;
    const lostAckConnect=async()=>{
      const client=await connect();return {query:async(sql,parameters)=>{
        const result=await client.query(sql,parameters);
        if(sql==='COMMIT'&&inject){inject=false;throw Error('synthetic acknowledgement loss');}
        return result;
      },end:()=>client.end()};
    };
    const lostAck=createSignedFixtureSessionStore({target,allowedSubjects,connect:lostAckConnect,assertOwned,quarantine});
    let unknown=false;try {await lostAck.create(records[1]);} catch(error) {unknown=error.message==='fixture_outcome_unknown';}
    if(!unknown||quarantines!==1)fail('fixture_ack_test_failed');
    await store.reconcile(records[1]);await store.reconcile(records[1]);
    if(await store.isActive(records[1])!==false)fail('fixture_reconcile_failed');
    return {mode:'disposable-postgresql-component',signedIssuer:false,postgrest:false,
      create:true,readOnlySharedLockBlocksRevoke:blocked,revoke:true,simulatedCommitAckLoss:unknown,idempotentReconcile:true};
  } finally {
    let cleanupFailed=false;
    if(guard){try{await guard.query('ROLLBACK');}catch{cleanupFailed=true;}try{await guard.end();}catch{cleanupFailed=true;}}
    for(const record of records)try{await store.reconcile(record);}catch{cleanupFailed=true;}
    if(cleanupFailed)fail('fixture_cleanup_unconfirmed');
  }
}
