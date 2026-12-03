import { createHmac, timingSafeEqual } from 'node:crypto';

// Runner-owned, synthetic-only component probe: this module starts no services.
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
class ProbeError extends Error {}
const fail=code=>{throw new ProbeError(code);};
const allowedErrors=new Set(['fixture_token_invalid','fixture_clock_invalid','fixture_response_invalid',
  'fixture_transport_unavailable','fixture_issuer_unavailable','fixture_issuer_inactive','fixture_issuer_mismatch',
  'fixture_precondition_failed','fixture_actor_mismatch','fixture_subject_mismatch','fixture_expiry_inconclusive',
  'fixture_revocation_unavailable','fixture_revocation_unconfirmed','fixture_revoked_denial_failed','fixture_target_unowned',
  'fixture_cleanup_unconfirmed']);
function checkPort(port, issuer=false, target) {
  if(!Number.isInteger(port)||port<1024||port>65535||[574,578,580,581].includes(Math.floor(port/100))||
    (Math.floor(port/100)===608 && !(issuer&&port===60855&&target.issuerOwner==='integration-runner'))) fail('fixture_target_invalid');
}
function verifyToken(token,key,issuer,now) {
  if(typeof token!=='string'||token.length>8192)fail('fixture_token_invalid');
  const parts=token.split('.');if(parts.length!==3||parts.some(part=>!/^[-_A-Za-z0-9]+$/.test(part)))fail('fixture_token_invalid');
  let header,claims,signature;
  try {header=JSON.parse(Buffer.from(parts[0],'base64url'));claims=JSON.parse(Buffer.from(parts[1],'base64url'));signature=Buffer.from(parts[2],'base64url');}
  catch {fail('fixture_token_invalid');}
  const expected=createHmac('sha256',key).update(`${parts[0]}.${parts[1]}`).digest();
  if(signature.length!==expected.length||!timingSafeEqual(signature,expected)||header?.alg!=='HS256'||header?.typ!=='JWT'||
    claims?.iss!==issuer||claims?.aud!=='authenticated'||claims?.role!=='authenticated'||claims?.fixture!==true||
    !uuid.test(claims?.sub||'')||!uuid.test(claims?.session_id||'')||claims?.family_id!==claims?.session_id||
    !Number.isSafeInteger(claims?.iat)||!Number.isSafeInteger(claims?.exp)||claims.iat>now+30||
    claims.exp<=claims.iat||claims.exp-claims.iat>3600)fail('fixture_token_invalid');
  return claims;
}
async function json(response) {
  const length=response.headers.get('content-length');
  if(!/^application\/json\b/i.test(response.headers.get('content-type')||'')||
    (length!==null&&(!/^\d+$/.test(length)||Number(length)>16384)))fail('fixture_response_invalid');
  const reader=response.body?.getReader();if(!reader)fail('fixture_response_invalid');
  const chunks=[];let size=0;
  try {for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;
    if(size>16384){await reader.cancel();fail('fixture_response_invalid');}chunks.push(Buffer.from(value));}}
  finally {reader.releaseLock();}
  try {return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{fail('fixture_response_invalid');}
}
async function request(fetchImpl,url,token) {
  try {return await fetchImpl(url,{method:'POST',headers:{authorization:`Bearer ${token}`,accept:'application/json',
    'content-type':'application/json'},body:'{}',redirect:'manual',signal:AbortSignal.timeout(15000)});}
  catch {fail('fixture_transport_unavailable');}
}
async function discard(response) { try{await response?.body?.cancel();}catch{} }

// issue/revoke/cleanup and target ownership belong to the fixture runner.
// withLease must hold the owner's exclusive lease across issue through cleanup.
// cleanup must quarantine and reconcile, including unacknowledged issue/revoke.
export async function runActorDenialProbe({target,key,issue,revoke,cleanup,assertOwned,withLease,readApprovedSubject,fetchImpl=fetch,now=()=>Math.floor(Date.now()/1000)}={}) {
  if(!target||target.scope!=='PL_NATIVE_SIGNED_SYNTHETIC_ONLY'||target.issuerMode!=='simulated-not-gotrue'||
    !Buffer.isBuffer(key)||key.length<32||key.length>128||[issue,revoke,cleanup,assertOwned,withLease,readApprovedSubject,fetchImpl,now].some(x=>typeof x!=='function')) fail('fixture_config_invalid');
  checkPort(target.issuerPort,true,target);checkPort(target.restPort,false,target);
  if(target.issuerPort===target.restPort)fail('fixture_target_invalid');
  const issuer=`http://127.0.0.1:${target.issuerPort}`,rest=`http://127.0.0.1:${target.restPort}`;
  const inspect=token=>request(fetchImpl,`${issuer}/session/introspect`,token);
  const actor=token=>request(fetchImpl,`${rest}/rpc/hhc_admin_current_actor`,token);
  const profile=token=>request(fetchImpl,`${rest}/rpc/uat_profile`,token);
  let started=false,completed=false,output,receipt;
  try {output=await withLease(target,async()=>{
    if(started)fail('fixture_target_unowned');started=true;
    let owned=false;try{owned=await assertOwned(target)===true;}catch{}
    if(!owned)fail('fixture_target_unowned');
    const ensureOwned=async()=>{let valid=false;try{valid=await assertOwned(target)===true;}catch{}if(!valid)fail('fixture_target_unowned');};
    let token,claims,lastClock,result;
    const ensureFresh=()=>{const clock=now();if(!Number.isSafeInteger(clock))fail('fixture_clock_invalid');
      if((lastClock!==undefined&&clock<lastClock)||claims.exp-clock<60)fail('fixture_expiry_inconclusive');lastClock=clock;};
    try {
    const approved=await readApprovedSubject();
    if(typeof approved!=='string'||!uuid.test(approved))fail('fixture_subject_mismatch');
    await ensureOwned();
    try{token=await issue();}catch{fail('fixture_issuer_unavailable');}
    const clock=now();if(!Number.isSafeInteger(clock))fail('fixture_clock_invalid');
    claims=verifyToken(token,key,`${issuer}/auth/v1/simulated`,clock);
    if(claims.sub.toLowerCase()!==approved.toLowerCase())fail('fixture_subject_mismatch');
    ensureFresh();await ensureOwned();
    const live=await inspect(token);if(live.status!==200){await discard(live);fail('fixture_issuer_inactive');}
    const identity=await json(live);
    if(identity?.active!==true||identity.subject_id!==claims.sub||identity.session_id!==claims.session_id||
       identity.family_id!==claims.session_id||Date.parse(identity.expires_at)!==claims.exp*1000)fail('fixture_issuer_mismatch');
    const current=await actor(token),source=await profile(token);
    if(current.status!==200||source.status!==403){await discard(current);fail('fixture_precondition_failed');}
    const value=await json(current);
    if(value?.subject_id!==claims.sub||value.active!==false||!Array.isArray(value.roles)||value.roles.length!==0)fail('fixture_actor_mismatch');
    const denial=await json(source);
    if(denial?.code!=='42501'||denial?.message!=='no_membership')fail('fixture_precondition_failed');
    ensureFresh();await ensureOwned();
    try{await revoke(token);}catch{fail('fixture_revocation_unavailable');}
    ensureFresh();await ensureOwned();
    const checked=await inspect(token);const revoked=checked.status===401;await discard(checked);
    if(!revoked)fail('fixture_revocation_unconfirmed');
    const afterActor=await actor(token),afterProfile=await profile(token);
    if(afterActor.status!==401||afterProfile.status!==401)fail('fixture_revoked_denial_failed');
    const actorDenial=await json(afterActor),profileDenial=await json(afterProfile);
    if(actorDenial?.code!=='PT401'||actorDenial?.message!=='invalid session'||
       profileDenial?.code!=='PT401'||profileDenial?.message!=='invalid session')fail('fixture_revoked_denial_failed');
    ensureFresh();await ensureOwned();
    result=Object.freeze({scope:'synthetic-local-only',issuer:'simulated-not-gotrue',
      before:Object.freeze({issuer:200,actor:200,profile:403}),
      after:Object.freeze({issuer:401,actor:401,profile:401}),cleanup:'runner-confirmed'});
    } finally {
      let safe=false;try{safe=await cleanup({quarantineAndReconcile:true})===true;}catch{}
      if(!safe)fail('fixture_cleanup_unconfirmed');
    }
    await ensureOwned();receipt=result;completed=true;return result;
  });} catch(error) {
    if(error instanceof ProbeError&&allowedErrors.has(error.message))throw Error(error.message);
    throw Error('fixture_probe_failed');
  }
  if(!started||!completed||!receipt||output!==receipt)throw Error('fixture_probe_failed');
  return output;
}
