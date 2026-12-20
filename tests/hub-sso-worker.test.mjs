import {test} from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.mjs';

// Component only: broker, issuer and RPC transport are simulated. Native SQL,
// signed issuer/session and shared logout require separate integration proof.
const source='https://production.example.test',hub='https://hub.example.test';
const actor='00000000-0000-4000-8000-000000000101',other='00000000-0000-4000-8000-000000000102';
const token='synthetic.user.jwt',ref='r'.repeat(43),secret='s'.repeat(48);
const expires=()=>new Date(Date.now()+60_000).toISOString();
function store(){const objects=new Map();let deleteFail=false;return {failDelete(){deleteFail=true;},getByName(name){if(!objects.has(name)){let transaction,session;objects.set(name,{
  async putTransaction(v){transaction=structuredClone(v);},async takeTransaction(state){if(!transaction||transaction.state!==state)return null;const t=transaction;transaction=null;return t;},
  async putSession(v){session=structuredClone(v);},async getSession(){return session&&structuredClone(session);},async deleteSession(){if(deleteFail)throw Error('synthetic store failure');session=null;}
});}return objects.get(name);}};}
function cookie(response,name){const value=response.headers.getSetCookie().find(x=>x.startsWith(name+'='));assert(value,'missing cookie '+name);return value.split(';')[0];}
function harness(t){
  let active=true,subject=actor,permission=true,outage=false;const calls=[];
  const env={APP_ENV:'UAT',APP_MODULES:'planner',WORKFLOWS_ENABLED:'true',HUB_SSO_ENABLED:'true',
    HUB_SSO_SOURCE_ORIGIN:source,HUB_SSO_HUB_ORIGIN:hub,HUB_SSO_CLIENT_ID:'production',HUB_SSO_CLIENT_SECRET:secret,
    SUPABASE_URL:'https://db.example.test',SUPABASE_PUBLISHABLE_KEY:'synthetic',PLANNER_SYNC:store(),LOGIN_RATE_LIMIT:{limit:async()=>({success:true})},
    ASSETS:{fetch:async()=>new Response('asset')}};
  t.mock.method(globalThis,'fetch',async(input,options={})=>{
    const url=new URL(input);calls.push(url.pathname);
    if(url.origin===hub){const headers=new Headers(options.headers);assert.equal(headers.has('origin'),false);assert.match(headers.get('authorization'),/^Basic /);
      if(outage)throw Error('synthetic outage');
      if(url.pathname==='/sso/token')return Response.json({session_ref:ref,expires_at:expires()});
      if(url.pathname==='/sso/introspect')return active?Response.json({active:true,subject_id:subject,access_token:token,expires_at:expires()}):Response.json({error:'invalid'}, {status:401});
    }
    if(url.origin==='https://db.example.test'){
      if(url.pathname==='/auth/v1/token')return Response.json({access_token:token,expires_in:60});
      assert.equal(options.headers.authorization,'Bearer '+token);
      if(url.pathname.endsWith('/uat_profile'))return permission?Response.json({user_id:actor,planner_role:'team',planner_tabs:['w']}):Response.json({message:'forbidden'}, {status:403});
      if(url.pathname.endsWith('/uat_workflow_context'))return Response.json({profile:{user_id:actor},can_create:true});
    }
    throw Error('unexpected synthetic fetch');
  });
  const call=(path,options={})=>worker.fetch(new Request(source+path,options),env,{});
  return {env,call,calls,revoke(){active=false;},mismatch(){subject=other;},deny(){permission=false;},outage(){outage=true;}};
}
async function enter(h){
  const start=await h.call('/auth/sso/start');assert.equal(start.status,303);
  const target=new URL(start.headers.get('location'));assert.equal(target.origin,hub);assert.equal(target.pathname,'/sso/authorize');
  const tx=cookie(start,'__Secure-pl_sso_tx');
  const callback=await h.call('/auth/sso/callback',{method:'POST',headers:{origin:hub,cookie:tx,'content-type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({code:'c'.repeat(43),state:target.searchParams.get('state')})});
  assert.equal(callback.status,200);return {tx,state:target.searchParams.get('state'),session:cookie(callback,'__Host-pl_sso')};
}

test('SSO remains closed unless explicitly enabled',async t=>{
  const h=harness(t);h.env.HUB_SSO_ENABLED='false';
  assert.equal((await h.call('/auth/sso/start')).status,404);
});

test('SSO session reaches workflow with native actor and is rechecked on every request',async t=>{
  const h=harness(t),s=await enter(h);
  const call=()=>h.call('/api/workflows/context',{headers:{cookie:s.session}});
  assert.equal((await call()).status,200);assert(h.calls.includes('/rest/v1/rpc/uat_workflow_context'));
  h.revoke();assert.equal((await call()).status,401);
});

test('revoked document session with retry guard returns to Hub and clears stale cookies while API stays 401',async t=>{
  const h=harness(t),s=await enter(h);h.revoke();
  const headers={cookie:s.session+'; __Host-pl_reauth=1'};
  const response=await h.call('/',{headers});
  assert.equal(response.status,303);
  assert.equal(new URL(response.headers.get('location')).pathname,'/auth/sso/return');
  const cookies=response.headers.getSetCookie().join(' ');
  assert.match(cookies,/__Host-pl_sso=;[^,]*Max-Age=0/);
  assert.match(cookies,/__Host-pl_reauth=;[^,]*Max-Age=0/);
  assert.equal((await h.call('/api/workflows/context',{headers})).status,401);
  const onward=await h.call('/auth/sso/return');
  assert.equal(onward.headers.get('location'),hub+'/');
});

test('wrong identity, revoked source access and broker outage fail closed',async t=>{
  const h=harness(t),s=await enter(h),call=()=>h.call('/api/workflows/context',{headers:{cookie:s.session}});
  h.mismatch();assert.equal((await call()).status,401);
  const h2=harness(t),s2=await enter(h2);h2.deny();assert.equal((await h2.call('/api/workflows/context',{headers:{cookie:s2.session}})).status,403);
  const h3=harness(t),s3=await enter(h3);h3.outage();assert.equal((await h3.call('/api/workflows/context',{headers:{cookie:s3.session}})).status,503);
});

test('callback is one-use and source logout clears only source session',async t=>{
  const h=harness(t),s=await enter(h);
  const replay=await h.call('/auth/sso/callback',{method:'POST',headers:{origin:hub,cookie:s.tx,'content-type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({code:'c'.repeat(43),state:s.state})});assert.equal(replay.status,401);
  const out=await h.call('/api/logout',{method:'POST',headers:{origin:source,cookie:s.session}});assert.equal(out.status,200);
  assert.equal((await h.call('/api/workflows/context',{headers:{cookie:s.session}})).status,401);
});

test('native login is unavailable and cannot replace an existing SSO identity',async t=>{
  const h=harness(t),s=await enter(h);
  const response=await h.call('/api/login',{method:'POST',headers:{origin:source,cookie:s.session,'content-type':'application/json'},body:'{}'});
  assert.equal(response.status,404);
  assert.equal((await h.call('/api/workflows/context',{headers:{cookie:s.session}})).status,200);
});

test('malformed SSO cookie never falls back to an existing native session',async t=>{
  const h=harness(t);
  const response=await h.call('/api/workflows/context',{headers:{cookie:'__Host-pl_sso=bad; __Host-hamhang_session=old.native.token'}});
  assert.equal(response.status,401);
});

test('SSO does not open a socket that could outlive revocation',async t=>{
  const h=harness(t),s=await enter(h);
  const response=await h.call('/api/sync',{headers:{cookie:s.session,origin:source,upgrade:'websocket'}});
  assert.equal(response.status,503);
  h.revoke();
  assert.equal((await h.call('/api/sync',{headers:{cookie:s.session,origin:source,upgrade:'websocket'}})).status,401);
});

test('an unusable SSO session never enables a native login',async t=>{
  const h=harness(t),s=await enter(h);h.revoke();
  const login=origin=>h.call('/api/login',{method:'POST',headers:{origin,cookie:s.session+'; __Host-hamhang_session=old.native.token','content-type':'application/json'},body:JSON.stringify({identifier:'person@example.test',password:'synthetic-password'})});
  assert.equal((await login('https://untrusted.example.test')).status,404);
  const retired=await login(source);assert.equal(retired.status,404);
  assert.equal(retired.headers.has('set-cookie'),false);
  assert.equal(h.calls.filter(path=>path==='/auth/v1/token').length,0);
  assert.equal((await h.call('/api/login',{method:'POST',headers:{origin:source,'content-type':'application/json'},body:JSON.stringify({identifier:'person@example.test',password:'synthetic-password'})})).status,404);
  assert.equal(h.calls.filter(path=>path==='/auth/v1/token').length,0);
});

test('malformed or duplicate SSO login cookies fail closed without forwarding credentials',async t=>{
  const h=harness(t);
  for (const cookies of ['__Host-pl_sso=bad','__Host-pl_sso=bad; __Host-pl_sso=other']) {
    const response=await h.call('/api/login',{method:'POST',headers:{origin:source,cookie:cookies,'content-type':'application/json'},body:JSON.stringify({identifier:'person@example.test',password:'synthetic-password'})});
    assert.equal(response.status,404);assert.equal(response.headers.has('set-cookie'),false);
  }
  assert.equal(h.calls.filter(path=>path==='/auth/v1/token').length,0);
});

test('disabled native login does not clear SSO on authority outage or denial',async t=>{
  const h=harness(t),s=await enter(h),login=()=>h.call('/api/login',{method:'POST',headers:{origin:source,cookie:s.session,'content-type':'application/json'},body:'{}'});
  h.deny();const denied=await login();assert.equal(denied.status,404);assert.equal(denied.headers.has('set-cookie'),false);
  const h2=harness(t),s2=await enter(h2);h2.outage();const unavailable=await h2.call('/api/login',{method:'POST',headers:{origin:source,cookie:s2.session,'content-type':'application/json'},body:'{}'});assert.equal(unavailable.status,404);assert.equal(unavailable.headers.has('set-cookie'),false);
});
