import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { runSignedNativeProbe } from '../integration-tests/signed-native-profile-probe.mjs';

// Harness unit test: all HTTP responses are simulated and this proves no DB or signed runtime.
const target={scope:'PL_NATIVE_SIGNED_SYNTHETIC_ONLY',sourceSha:'778f702ed6d4d0d575ea15995187727f4f53f78c',
  transport:'loopback-logical-origin-adapter',logicalSourceOrigin:'https://production.example.test',issuerMode:'simulated-not-gotrue',
  issuerPort:60332,sourcePort:60333,restPort:60334};
const member='12345678-1234-4234-8234-123456789abc',outsider='12345678-1234-4234-8234-123456789abd';
const session='12345678-1234-4234-8234-123456789abe',outsideSession='12345678-1234-4234-8234-123456789abf';
const key=randomBytes(32), now=2000000000, active=new Set();
const enc=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
const sign=(head,claims)=>{const unsigned=`${enc(head)}.${enc(claims)}`;return `${unsigned}.${createHmac('sha256',key).update(unsigned).digest('base64url')}`;};
function issue(kind) {
  const sub=kind==='member'?member:outsider, sid=kind==='member'?session:outsideSession;active.add(sid);
  return sign({alg:'HS256',typ:'JWT'},{iss:`http://127.0.0.1:${target.issuerPort}/auth/v1/simulated`,aud:'authenticated',role:'authenticated',
    sub,session_id:sid,family_id:sid,iat:now,exp:now+300,fixture:true});
}
function verify(token) {
  try {const [head,body,sig]=token.split('.'),data=JSON.parse(Buffer.from(body,'base64url'));
    return sig===createHmac('sha256',key).update(`${head}.${body}`).digest('base64url')&&
      data.iss===`http://127.0.0.1:${target.issuerPort}/auth/v1/simulated`&&data.aud==='authenticated'&&data.exp>now&&active.has(data.session_id)&&
      data.family_id===data.session_id&&((data.session_id===session&&data.sub===member)||(data.session_id===outsideSession&&data.sub===outsider))?data:null;
  } catch {return null;}
}
function fakeFetch(url,init) {
  const path=new URL(url).pathname,claims=verify(new Headers(init.headers).get('authorization').slice(7));
  if(!claims)return Promise.resolve(Response.json({error:'invalid'},{status:401}));
  if(path==='/session/introspect')return Promise.resolve(Response.json({active:true,subject_id:claims.sub,session_id:claims.session_id,
    family_id:claims.family_id,expires_at:new Date(claims.exp*1000).toISOString()}));
  if(claims.sub===outsider)return Promise.resolve(Response.json({error:'forbidden'},{status:403}));
  return Promise.resolve(path==='/rpc/uat_profile'?Response.json({user_id:claims.sub}):Response.json({allowed:true,subjectId:claims.sub},{headers:{'cache-control':'no-store'}}));
}
test('synthetic probe performs all cases without returning the token or identity',async()=>{
  active.clear();const result=await runSignedNativeProbe({target,key,issue,fetchImpl:fakeFetch,now:()=>now,
    assertOwned:async()=>true,revoke:async token=>{const claims=verify(token);if(!claims)throw Error('invalid');active.delete(claims.session_id);},cleanup:async()=>true});
  assert.equal(result.positive.source,200);assert.equal(result.rejected.wrong_issuer.native,401);
  assert.equal(result.rejected.wrong_subject.source,401);assert.equal(result.rejected.wrong_family.native,401);
  assert.equal(result.outsider.source,403);assert.equal(result.revoked.native,401);
  assert.equal(active.size,0);assert(!JSON.stringify(result).includes(member));assert(!JSON.stringify(result).includes(key.toString('hex')));
});
test('unowned or reserved targets fail before issuing any credential',async()=>{
  let issued=false;const options={target:{...target,sourcePort:58067},key,issue:async()=>{issued=true;},revoke:async()=>{},cleanup:async()=>true,assertOwned:async()=>true};
  await assert.rejects(runSignedNativeProbe(options),/invalid_fixture_port/);assert.equal(issued,false);
  options.target={...target,issuerPort:60855};await assert.rejects(runSignedNativeProbe(options),/invalid_fixture_port/);assert.equal(issued,false);
  options.target={...target,issuerPort:60855,sourcePort:60856,hubPort:60854,issuerPin:'08ec88b3b80ef6a3dab230c2034dff99f6216fd3',issuerOwner:'integration-runner'};
  options.assertOwned=async()=>false;await assert.rejects(runSignedNativeProbe(options),/fixture_target_unowned/);assert.equal(issued,false);
  options.target={...options.target,issuerPin:'wrong'};await assert.rejects(runSignedNativeProbe(options),/invalid_fixture_port/);assert.equal(issued,false);
  options.target=target;options.assertOwned=async()=>false;
  await assert.rejects(runSignedNativeProbe(options),/fixture_target_unowned/);assert.equal(issued,false);
});
test('failed checks still revoke the session and ask the owner to reconcile',async()=>{
  active.clear();let profileCalls=0,cleaned=0;
  const badFetch=(url,init)=>new URL(url).pathname==='/rpc/uat_profile'&&++profileCalls===2
    ? Promise.resolve(Response.json({unexpected:true})) : fakeFetch(url,init);
  await assert.rejects(runSignedNativeProbe({target,key,issue,fetchImpl:badFetch,now:()=>now,assertOwned:async()=>true,
    revoke:async token=>{const claims=verify(token);if(!claims)throw Error('invalid');active.delete(claims.session_id);},
    cleanup:async()=>{cleaned++;return true;}}),/signed_negative_failed/);
  assert.equal(active.size,0);assert.equal(cleaned,1);
});
