// Disposable fixture authority. The runner owns the cluster, network leases,
// authenticated issuer and quarantine callback; this module starts nothing.
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const databaseName=/^pl_signed_fixture_[0-9a-f]{16}$/;
const issuerShape=/^http:\/\/127\.0\.0\.1:([0-9]{1,5})\/auth\/v1\/simulated$/;
export class FixtureSessionStoreError extends Error {}
const fail=code=>{throw new FixtureSessionStoreError(code);};
function validPort(port,allowOwned608=false) { return Number.isInteger(port)&&port>=1024&&port<=65535&&![574,578,580].includes(Math.floor(port/100))&&(Math.floor(port/100)!==608||allowOwned608); }

export function createSignedFixtureSessionStore({target,allowedSubjects,connect,assertOwned,quarantine,now=()=>Math.floor(Date.now()/1000)}={}) {
  const issuerPort=Number(issuerShape.exec(target?.issuer||'')?.[1]);
  const owned608=issuerPort===60855&&target?.sourcePort===60856&&target?.hubPort===60854&&
    target?.issuerPin==='89db431970e27aab67bfed9793deb3ba9be140ea'&&target?.issuerOwner==='integration-runner';
  if(!target||!databaseName.test(target.database||'')||!validPort(target.port)||!validPort(issuerPort,owned608)||issuerPort===target.port||
     !Array.isArray(allowedSubjects)||!allowedSubjects.length||allowedSubjects.some(value=>!uuid.test(value))||
     typeof connect!=='function'||typeof assertOwned!=='function'||typeof quarantine!=='function'||typeof now!=='function') fail('fixture_target_invalid');
  const subjects=new Set(allowedSubjects.map(value=>value.toLowerCase()));
  function validate(record) {
    if(!record||Object.keys(record).sort().join(',')!=='expiresAt,familyId,sessionId,subjectId'||
      !uuid.test(record.subjectId||'')||!subjects.has(record.subjectId.toLowerCase())||
      !uuid.test(record.sessionId||'')||!uuid.test(record.familyId||'')||
      record.sessionId.toLowerCase()!==record.familyId.toLowerCase()||!Number.isSafeInteger(record.expiresAt)||record.expiresAt<=0) fail('fixture_session_invalid');
    return {subjectId:record.subjectId.toLowerCase(),sessionId:record.sessionId.toLowerCase(),familyId:record.familyId.toLowerCase(),expiresAt:record.expiresAt};
  }
  async function stop(reason) {
    try { if(await quarantine(reason)!==true)fail('fixture_quarantine_failed'); }
    catch { fail('fixture_quarantine_failed'); }
  }
  async function transaction(record,shared,operation) {
    let client,committing=false,committed=false;
    try {
      if(await assertOwned(target)!==true){await stop('fixture_target_unowned');fail('fixture_target_invalid');}
      client=await connect();
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await client.query("SET LOCAL lock_timeout='3s'");
      await client.query("SET LOCAL statement_timeout='5s'");
      const checked=await client.query('SELECT current_database() AS database,current_user AS role,inet_server_addr()::text AS host,inet_server_port() AS port');
      const row=checked.rows?.[0];
      if(checked.rows?.length!==1||row.database!==target.database||row.role!=='pl_fixture_issuer'||
         !['127.0.0.1','127.0.0.1/32'].includes(row.host)||Number(row.port)!==target.port) {
        await stop('fixture_target_unowned');fail('fixture_target_invalid');
      }
      const settings=await client.query('SELECT issuer FROM pl_fixture.settings WHERE singleton IS TRUE');
      if(settings.rows?.length!==1||settings.rows[0].issuer!==target.issuer) {
        await stop('fixture_target_unowned');fail('fixture_target_invalid');
      }
      await client.query(`SELECT pg_catalog.pg_advisory_xact_lock${shared?'_shared':''}(pg_catalog.hashtextextended('pl-fixture-session:' || $1::text,0))`,[record.sessionId]);
      const result=await operation(client);
      committing=true;await client.query('COMMIT');committed=true;
      return result;
    } catch(error) {
      if(client&&!committing)try {await client.query('ROLLBACK');} catch {await stop('fixture_rollback_unavailable');}
      if(committing&&!committed){await stop('fixture_outcome_unknown');fail('fixture_outcome_unknown');}
      if(error instanceof FixtureSessionStoreError)throw error;
      await stop('fixture_store_unavailable');fail('fixture_store_unavailable');
    } finally {
      if(client)try {await client.end();} catch {await stop('fixture_close_unavailable');fail('fixture_close_unavailable');}
    }
  }
  async function readRows(client,r) {
    const found=await client.query('SELECT subject_id,family_id,extract(epoch from expires_at)::bigint AS expires_epoch,revoked_at IS NOT NULL AS revoked,expires_at > clock_timestamp() AS fresh FROM pl_fixture.session_authority WHERE session_id=$1',[r.sessionId]);
    const item=found.rows[0];
    if(item&&(String(item.subject_id).toLowerCase()!==r.subjectId||String(item.family_id).toLowerCase()!==r.familyId||Number(item.expires_epoch)!==r.expiresAt)) fail('fixture_session_invalid');
    const sessions=await client.query('SELECT user_id FROM auth.sessions WHERE id=$1',[r.sessionId]);
    if(sessions.rows[0]&&String(sessions.rows[0].user_id).toLowerCase()!==r.subjectId)fail('fixture_session_invalid');
    return {item,native:sessions.rows[0]};
  }
  async function create(value) {
    const r=validate(value);if(r.expiresAt<=now()||r.expiresAt>now()+3600)fail('fixture_session_invalid');
    return transaction(r,false,async client=>{
      const inserted=await client.query('INSERT INTO pl_fixture.session_authority(session_id,subject_id,family_id,expires_at,revoked_at) SELECT $1,$2,$3,to_timestamp($4),NULL WHERE to_timestamp($4)>clock_timestamp() RETURNING session_id',[r.sessionId,r.subjectId,r.familyId,r.expiresAt]);
      if(inserted.rows?.length!==1)fail('fixture_session_invalid');
      await client.query('INSERT INTO auth.sessions(id,user_id) VALUES ($1,$2)',[r.sessionId,r.subjectId]);
    });
  }
  async function isActive(value) {
    const r=validate(value);if(r.expiresAt<=now())return false;
    return transaction(r,true,async client=>{const result=await readRows(client,r);return Boolean(result.item&&!result.item.revoked&&result.item.fresh===true&&result.native);});
  }
  async function retire(value,allowMissing) {
    const r=validate(value);
    return transaction(r,false,async client=>{
      const result=await readRows(client,r);
      if(!result.item&&!allowMissing)fail('fixture_session_invalid');
      if(result.item)await client.query('UPDATE pl_fixture.session_authority SET revoked_at=COALESCE(revoked_at,clock_timestamp()) WHERE session_id=$1',[r.sessionId]);
      if(result.native)await client.query('DELETE FROM auth.sessions WHERE id=$1 AND user_id=$2',[r.sessionId,r.subjectId]);
    });
  }
  return {create,isActive,revoke:value=>retire(value,false),reconcile:value=>retire(value,true),onUnsafe:()=>stop('fixture_issuer_unsafe')};
}
