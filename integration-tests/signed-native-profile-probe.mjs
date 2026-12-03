import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// Synthetic component probe. Its runner must own all three loopback listeners,
// the disposable database, and the issuer lifecycle. No caller-selected actor
// is sent to the source. The runner supplies one process-only test signing key.
const sourceSha='778f702ed6d4d0d575ea15995187727f4f53f78c';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
const fail=code=>{ throw new Error(code); };
function localPort(value,allowOwned608=false) {
  if(!Number.isInteger(value)||value<1024||value>65535||
    [574,578,580].includes(Math.floor(value/100))||(Math.floor(value/100)===608&&!allowOwned608)) fail('invalid_fixture_port');
  return value;
}
function origin(port,allowOwned608=false) { return `http://127.0.0.1:${localPort(port,allowOwned608)}`; }
function signed(header,claims,key) {
  const payload=`${encode(header)}.${encode(claims)}`;
  return `${payload}.${createHmac('sha256',key).update(payload).digest('base64url')}`;
}
function verifiedClaims(token,key,issuer,now) {
  if(typeof token!=='string'||token.length>8192) fail('fixture_token_invalid');
  const parts=token.split('.'); if(parts.length!==3) fail('fixture_token_invalid');
  let header,claims,signature;
  try { header=JSON.parse(Buffer.from(parts[0],'base64url')); claims=JSON.parse(Buffer.from(parts[1],'base64url')); signature=Buffer.from(parts[2],'base64url'); }
  catch { fail('fixture_token_invalid'); }
  const expected=createHmac('sha256',key).update(`${parts[0]}.${parts[1]}`).digest();
  if(signature.length!==expected.length||!timingSafeEqual(signature,expected)||header.alg!=='HS256'||header.typ!=='JWT'||
    claims.iss!==issuer||claims.aud!=='authenticated'||claims.role!=='authenticated'||claims.fixture!==true||
    !uuid.test(claims.sub||'')||!uuid.test(claims.session_id||'')||claims.family_id!==claims.session_id||
    !Number.isSafeInteger(claims.iat)||!Number.isSafeInteger(claims.exp)||claims.iat>now+30||claims.exp<=now||claims.exp<=claims.iat) fail('fixture_token_invalid');
  return {header,claims};
}
async function responseJson(response) {
  if(!/^application\/json\b/i.test(response.headers.get('content-type')||'')||Number(response.headers.get('content-length'))>16384) fail('fixture_response_invalid');
  const reader=response.body?.getReader(); if(!reader) fail('fixture_response_invalid');
  const parts=[];let size=0;
  try { for(;;) { const {done,value}=await reader.read(); if(done)break; size+=value.length; if(size>16384){await reader.cancel();fail('fixture_response_invalid');}parts.push(value); } }
  finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(parts.map(value=>Buffer.from(value))).toString('utf8')); }
  catch { fail('fixture_response_invalid'); }
}
async function call(fetchImpl,url,{method,token}={}) {
  const headers={authorization:`Bearer ${token}`,accept:'application/json'};
  if(method==='POST')headers['content-type']='application/json';
  try { return await fetchImpl(url,{method,headers,body:method==='POST'?'{}':undefined,redirect:'manual',signal:AbortSignal.timeout(15000)}); }
  catch { fail('fixture_transport_unavailable'); }
}

// This is intentionally not a CLI and starts no processes. `assertOwned` must
// verify runner-held leases and disposable DB before `issue` or network calls.
export async function runSignedNativeProbe({target,key,issue,revoke,cleanup,assertOwned,fetchImpl=fetch,now=()=>Math.floor(Date.now()/1000)}) {
  if(!target||target.scope!=='PL_NATIVE_SIGNED_SYNTHETIC_ONLY'||target.sourceSha!==sourceSha||
    target.transport!=='loopback-logical-origin-adapter'||target.logicalSourceOrigin!=='https://production.example.test'||
    target.issuerMode!=='simulated-not-gotrue'||typeof issue!=='function'||typeof revoke!=='function'||typeof cleanup!=='function'||typeof assertOwned!=='function'||
    !Buffer.isBuffer(key)||key.length<32||typeof fetchImpl!=='function'||typeof now!=='function') fail('fixture_config_invalid');
  const owned608=target.issuerPort===60855&&target.sourcePort===60856&&target.hubPort===60854&&
    target.issuerPin==='89db431970e27aab67bfed9793deb3ba9be140ea'&&target.issuerOwner==='integration-runner';
  const ports=[localPort(target.issuerPort,owned608),localPort(target.sourcePort,owned608),localPort(target.restPort)];
  if(new Set(ports).size!==ports.length)fail('fixture_target_unowned');
  let owned=false;try {owned=await assertOwned(target)===true;} catch {fail('fixture_target_unowned');}
  if(!owned)fail('fixture_target_unowned');
  const issuerApi=origin(target.issuerPort,owned608), source=origin(target.sourcePort,owned608), rest=origin(target.restPort);
  const expectedIssuer=issuerApi+'/auth/v1/simulated';
  const inspect=token=>call(fetchImpl,issuerApi+'/session/introspect',{method:'POST',token});
  const profile=token=>call(fetchImpl,rest+'/rpc/uat_profile',{method:'POST',token});
  const capability=token=>call(fetchImpl,source+'/api/hub/entry/capability',{method:'GET',token});
  const issueToken=async role=>{try{return await issue(role);}catch{fail('fixture_issuer_unavailable');}};
  const revokeToken=async token=>{try{await revoke(token);}catch{fail('fixture_revocation_unavailable');}};
  let member,outsider,memberRevoked=false,result;
  try {
  member=await issueToken('member');
  const {header,claims}=verifiedClaims(member,key,expectedIssuer,now());
  const live=await inspect(member); if(live.status!==200)fail('issuer_active_failed');
  const verified=await responseJson(live);
  if(verified.active!==true||verified.subject_id!==claims.sub||verified.session_id!==claims.session_id||
     verified.family_id!==claims.session_id||Date.parse(verified.expires_at)!==claims.exp*1000) fail('issuer_identity_mismatch');
  const native=await profile(member), entry=await capability(member);
  if(native.status!==200||entry.status!==200||!/(?:^|,)\s*no-store\s*(?:,|$)/i.test(entry.headers.get('cache-control')||'')) fail('native_positive_failed');
  if((await responseJson(native)).user_id!==claims.sub)fail('native_subject_mismatch');
  const entryValue=await responseJson(entry);
  if(Object.keys(entryValue).sort().join(',')!=='allowed,subjectId'||entryValue.allowed!==true||entryValue.subjectId!==claims.sub)fail('entry_subject_mismatch');
  const current=now();
  const variants={
    wrong_signature:signed(header,claims,randomBytes(32)),
    wrong_issuer:signed(header,{...claims,iss:'https://invalid.invalid'},key),
    wrong_audience:signed(header,{...claims,aud:'untrusted'},key),
    expired:signed(header,{...claims,iat:current-120,exp:current-60},key),
  };
  const rejected={};
  for(const [name,value] of Object.entries(variants)) {
    const direct=await profile(value), through=await capability(value);
    if(direct.status!==401||through.status!==401)fail('signed_negative_failed');
    rejected[name]={native:direct.status,source:through.status};
  }
  outsider=await issueToken('outsider');
  const outsideClaims=verifiedClaims(outsider,key,expectedIssuer,now()).claims;
  if(outsideClaims.sub===claims.sub||outsideClaims.session_id===claims.session_id)fail('fixture_actor_collision');
  const outsideLive=await inspect(outsider); if(outsideLive.status!==200)fail('outsider_auth_failed');
  const outside=await responseJson(outsideLive);
  if(outside.active!==true||outside.subject_id!==outsideClaims.sub||outside.session_id!==outsideClaims.session_id||
     outside.family_id!==outsideClaims.session_id||Date.parse(outside.expires_at)!==outsideClaims.exp*1000)fail('outsider_identity_mismatch');
  for(const [name,value] of Object.entries({
    wrong_subject:signed(header,{...claims,sub:outsideClaims.sub},key),
    wrong_family:signed(header,{...claims,family_id:outsideClaims.family_id},key),
  })) {
    const direct=await profile(value),through=await capability(value);
    if(direct.status!==401||through.status!==401)fail('signed_negative_failed');
    rejected[name]={native:direct.status,source:through.status};
  }
  const outsiderNative=await profile(outsider),outsiderSource=await capability(outsider);
  if(outsiderNative.status!==403||outsiderSource.status!==403)fail('outsider_denial_failed');
  await revokeToken(member);
  const revokedIssuer=await inspect(member),revokedNative=await profile(member),revokedSource=await capability(member);
  memberRevoked=revokedIssuer.status===401;
  if(revokedIssuer.status!==401||revokedNative.status!==401||revokedSource.status!==401)fail('revocation_failed');
  result={kind:'probe-results-unattested',sourcePinEvidence:'runner-declared-requires-independent-readback',scope:target.scope,sourceSha,issuer:'simulated-not-gotrue',transport:target.transport,
    positive:{issuer:live.status,native:native.status,source:entry.status},rejected,
    outsider:{issuer:outsideLive.status,native:outsiderNative.status,source:outsiderSource.status},
    revoked:{issuer:revokedIssuer.status,native:revokedNative.status,source:revokedSource.status}};
  } finally {
    let cleanupFailed=false;
    for(const token of [memberRevoked?null:member,outsider]) if(token) {
      try {await revokeToken(token);if((await inspect(token)).status!==401)cleanupFailed=true;} catch {cleanupFailed=true;}
    }
    // The runner must reconcile both private/native rows and close or safely
    // quarantine owned listeners even if an earlier response was ambiguous.
    try {if(await cleanup()!==true)cleanupFailed=true;} catch {cleanupFailed=true;}
    if(cleanupFailed)fail('fixture_cleanup_unconfirmed');
  }
  return {...result,cleanup:'runner_confirmed_requires_readback'};
}
