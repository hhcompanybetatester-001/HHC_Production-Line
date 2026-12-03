import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { runActorDenialProbe } from './actor-denial-probe.mjs';

// All HTTP and issuer operations below are simulated; no native service runs.
const key = randomBytes(32), now = 2000000000;
const subject = '12345678-1234-4234-8234-123456789abc';
const session = '12345678-1234-4234-8234-123456789abd';
const target = { scope:'PL_NATIVE_SIGNED_SYNTHETIC_ONLY', issuerMode:'simulated-not-gotrue',
  issuerPort:60332, restPort:60334 };
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const sign = (claims, secret=key) => {
  const body = `${encode({alg:'HS256',typ:'JWT'})}.${encode(claims)}`;
  return `${body}.${createHmac('sha256',secret).update(body).digest('base64url')}`;
};
function harness() {
  let active=false, cleanupCount=0, issueCount=0, revokeCount=0;
  const claims = {iss:`http://127.0.0.1:${target.issuerPort}/auth/v1/simulated`,aud:'authenticated',
    role:'authenticated',fixture:true,sub:subject,session_id:session,family_id:session,iat:now,exp:now+300};
  const token=sign(claims);
  const fetchImpl=async (url, init) => {
    assert.equal(init.method,'POST');
    const path=new URL(url).pathname;
    if(!active) return Response.json(path==='/session/introspect'?{error:'invalid'}:{code:'PT401',message:'invalid session'}, {status:401});
    if(path==='/session/introspect') return Response.json({active:true,subject_id:subject,session_id:session,
      family_id:session,expires_at:new Date(claims.exp*1000).toISOString()});
    if(path==='/rpc/hhc_admin_current_actor') return Response.json({subject_id:subject,active:false,roles:[]});
    if(path==='/rpc/uat_profile') return Response.json({code:'42501',message:'no_membership'},{status:403});
    throw Error('unexpected route');
  };
  return { token, claims, fetchImpl, get counts(){return {active,cleanupCount,issueCount,revokeCount};},
    options:{target,key,now:()=>now,assertOwned:async()=>true,withLease:async(_target,run)=>run(),readApprovedSubject:async()=>subject,
      issue:async()=>{issueCount++;active=true;return token;},
      revoke:async()=>{revokeCount++;active=false;},
      cleanup:async(options)=>{assert.equal(options.quarantineAndReconcile,true);cleanupCount++;active=false;return true;},fetchImpl} };
}
test('before membership the actor and native profile agree, and revoked session is denied on both',async()=>{
  const h=harness();const result=await runActorDenialProbe(h.options);
  assert.deepEqual(result,{scope:'synthetic-local-only',issuer:'simulated-not-gotrue',
    before:{issuer:200,actor:200,profile:403},after:{issuer:401,actor:401,profile:401},cleanup:'runner-confirmed'});
  assert.deepEqual(h.counts,{active:false,cleanupCount:1,issueCount:1,revokeCount:1});
  for(const secret of [subject,session,h.token,key.toString('hex')]) assert(!JSON.stringify(result).includes(secret));
});
test('ownership failure does not issue or clean up resources it does not own',async()=>{
  const h=harness();h.options.assertOwned=async()=>false;
  await assert.rejects(runActorDenialProbe(h.options),/fixture_target_unowned/);
  assert.equal(h.counts.issueCount,0);assert.equal(h.counts.cleanupCount,0);
});
test('bad signature and unexpected actor state fail without exposing data and reconcile',async()=>{
  for(const variant of ['signature','actor']) {
    const h=harness();
    if(variant==='signature')h.options.issue=async()=>sign(h.claims,randomBytes(32));
    else h.options.fetchImpl=async(url,init)=>new URL(url).pathname==='/rpc/hhc_admin_current_actor'
      ? Response.json({subject_id:subject,active:true,roles:[]}) : h.fetchImpl(url,init);
    await assert.rejects(runActorDenialProbe(h.options),error=>!error.message.includes(subject));
    assert.equal(h.counts.cleanupCount,1);
  }
});
test('ambiguous issuer failure still invokes cleanup and cleanup failure overrides success',async()=>{
  const h=harness();h.options.issue=async()=>{throw Error('secret that must not escape');};
  await assert.rejects(runActorDenialProbe(h.options),/fixture_issuer_unavailable/);
  assert.equal(h.counts.cleanupCount,1);
  const other=harness();other.options.cleanup=async()=>false;
  await assert.rejects(runActorDenialProbe(other.options),/fixture_cleanup_unconfirmed/);
});
test('issuer expiry, subject mismatch and oversized actor response fail closed',async()=>{
  for(const variant of ['expired','subject','oversize']) {
    const h=harness();
    if(variant==='expired')h.options.issue=async()=>sign({...h.claims,iat:now-120,exp:now-60});
    if(variant==='subject')h.options.fetchImpl=async(url,init)=>new URL(url).pathname==='/rpc/hhc_admin_current_actor'
      ? Response.json({subject_id:'12345678-1234-4234-8234-123456789abe',active:false,roles:[]}) : h.fetchImpl(url,init);
    if(variant==='oversize')h.options.fetchImpl=async(url,init)=>new URL(url).pathname==='/rpc/hhc_admin_current_actor'
      ? Response.json({subject_id:subject,active:false,roles:[],padding:'x'.repeat(20000)}) : h.fetchImpl(url,init);
    await assert.rejects(runActorDenialProbe(h.options));
    assert.equal(h.counts.cleanupCount,1);
  }
});
test('wrong issuer, audience, session family or expiry is rejected locally before HTTP',async()=>{
  for(const delta of [{iss:'https://invalid.example'},{aud:'other'},{session_id:'not-a-uuid'},
    {family_id:'12345678-1234-4234-8234-123456789abe'},{exp:now+3601}]) {
    const h=harness();const paths=[];
    h.options.issue=async()=>sign({...h.claims,...delta});
    h.options.fetchImpl=async(...args)=>{paths.push(new URL(args[0]).pathname);return h.fetchImpl(...args);};
    await assert.rejects(runActorDenialProbe(h.options),/fixture_token_invalid/);
    // A cleanup introspection may occur; no actor/profile request is authorized.
    assert(paths.every(path=>path==='/session/introspect'));
    assert.equal(h.counts.cleanupCount,1);
  }
});
test('wrong approved subject fails even if issuer and actor agree',async()=>{
  const h=harness();h.options.readApprovedSubject=async()=> '12345678-1234-4234-8234-123456789abe';
  await assert.rejects(runActorDenialProbe(h.options),/fixture_subject_mismatch/);
  assert.equal(h.counts.cleanupCount,1);
});
test('arbitrary 403 is not proof of missing membership',async()=>{
  for(const value of [{code:'42501',message:'permission denied for function uat_profile'},
    {code:'PGRST301',message:'no_membership'},{code:'42501',message:'no_membership',padding:'x'.repeat(20000)}]) {
    const h=harness();h.options.fetchImpl=async(url,init)=>new URL(url).pathname==='/rpc/uat_profile'
      ? Response.json(value,{status:403}) : h.fetchImpl(url,init);
    await assert.rejects(runActorDenialProbe(h.options));assert.equal(h.counts.cleanupCount,1);
  }
});
test('ambiguous revoke never retries before owner quarantine and reconcile',async()=>{
  const h=harness();let revokes=0,quarantined=false;
  h.options.revoke=async()=>{revokes++;throw Error('outcome unknown');};
  h.options.cleanup=async(options)=>{quarantined=options.quarantineAndReconcile===true;return true;};
  await assert.rejects(runActorDenialProbe(h.options),/fixture_revocation_unavailable/);
  assert.equal(revokes,1);assert.equal(quarantined,true);
});
test('natural expiry or insufficient safety margin cannot count as revoke denial',async()=>{
  const h=harness();let clock=now;h.options.now=()=>clock;
  h.options.revoke=async()=>{clock=now+300;};
  await assert.rejects(runActorDenialProbe(h.options),/fixture_expiry_inconclusive/);
  const second=harness();second.options.now=()=>now+250;
  await assert.rejects(runActorDenialProbe(second.options),/fixture_expiry_inconclusive/);
});
test('unconfirmed revocation or a non-401 direct request cannot pass',async()=>{
  const h=harness();let actors=0;
  h.options.fetchImpl=async(url,init)=>new URL(url).pathname==='/rpc/hhc_admin_current_actor'&&++actors===2
    ? Response.json({error:'unavailable'},{status:503}) : h.fetchImpl(url,init);
  await assert.rejects(runActorDenialProbe(h.options),/fixture_revoked_denial_failed/);
  assert.equal(h.counts.cleanupCount,1);
});
test('unrelated 401 cannot count as native session revocation',async()=>{
  const h=harness();let actors=0;
  h.options.fetchImpl=async(url,init)=>new URL(url).pathname==='/rpc/hhc_admin_current_actor'&&++actors===2
    ? Response.json({code:'PGRST301',message:'invalid session'},{status:401}) : h.fetchImpl(url,init);
  await assert.rejects(runActorDenialProbe(h.options),/fixture_revoked_denial_failed/);
  assert.equal(h.counts.cleanupCount,1);
});
test('loss of owner lease forces reconciliation without a blind revoke',async()=>{
  const h=harness();let checks=0;
  h.options.assertOwned=async()=>++checks<3;
  await assert.rejects(runActorDenialProbe(h.options),/fixture_target_unowned/);
  assert.equal(h.counts.cleanupCount,1);assert.equal(h.counts.revokeCount,0);
});
test('callback error text cannot impersonate internal errors',async()=>{
  const h=harness();h.options.readApprovedSubject=async()=>{throw Error('fixture_target_unowned');};
  await assert.rejects(runActorDenialProbe(h.options),error=>error.message==='fixture_probe_failed');
  assert.equal(h.counts.cleanupCount,1);
});
test('lease callback cannot substitute the receipt or skip execution',async()=>{
  for(const variant of ['substitute','skip']) {
    const h=harness();
    h.options.withLease=async(_target,run)=>variant==='skip'?{scope:'forged'}:
      {...await run(),secret:'private-value'};
    await assert.rejects(runActorDenialProbe(h.options),error=>error.message==='fixture_probe_failed'&&!error.message.includes('private-value'));
    assert.equal(h.counts.cleanupCount,variant==='skip'?0:1);
  }
});
test('lease callback cannot mutate the genuine receipt',async()=>{
  const h=harness();h.options.withLease=async(_target,run)=>{
    const result=await run();
    assert.equal(Reflect.set(result,'secret','private-value'),false);
    assert.equal(Reflect.set(result.after,'actor',200),false);
    return result;
  };
  const result=await runActorDenialProbe(h.options);
  assert.equal(result.after.actor,401);assert(!JSON.stringify(result).includes('private-value'));
});
test('unexpected body stream errors never escape with raw content',async()=>{
  const h=harness();
  h.options.fetchImpl=async(url,init)=>new URL(url).pathname==='/rpc/hhc_admin_current_actor'
    ? new Response(new ReadableStream({pull(){throw Error('private-response-content');}}),{headers:{'content-type':'application/json'}})
    : h.fetchImpl(url,init);
  await assert.rejects(runActorDenialProbe(h.options),error=>error.message==='fixture_probe_failed');
  assert.equal(h.counts.cleanupCount,1);
});
