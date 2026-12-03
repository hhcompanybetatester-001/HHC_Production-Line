import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.mjs';

// Synthetic RPC transport only: no signed issuer or central authority is claimed.
const origin='https://production.example.test', token='synthetic.caller.token';
const subject='00000000-0000-4000-8000-000000000101';
function fixture(t) {
  let mode='allow'; const calls=[];
  const env={APP_ENV:'UAT', APP_MODULES:'planner', HUB_ENTRY_API_ENABLED:'true', HUB_SSO_ENABLED:'true',
    HUB_SSO_SOURCE_ORIGIN:origin, HUB_SSO_HUB_ORIGIN:'https://hub.example.test', HUB_SSO_CLIENT_ID:'production',
    HUB_SSO_CLIENT_SECRET:'s'.repeat(48), SUPABASE_URL:'https://db.example.test', SUPABASE_PUBLISHABLE_KEY:'synthetic',
    PLANNER_SYNC:{getByName(){throw Error('not used');}}, ASSETS:{fetch:async()=>new Response('asset')}};
  t.mock.method(globalThis,'fetch',async(input,init={})=>{
    const url=new URL(input);calls.push(url.pathname);
    assert.equal(url.origin,'https://db.example.test');assert.equal(url.pathname,'/rest/v1/rpc/uat_profile');
    assert.equal(new Headers(init.headers).get('authorization'),'Bearer '+token);
    if(mode==='401'||mode==='403')return Response.json({message:'denied'},{status:Number(mode)});
    if(mode==='outage')throw Error('synthetic detail');
    if(mode==='bad')return Response.json({user_id:'invalid'});
    return Response.json({user_id:subject,planner_role:'none',planner_tabs:[]});
  });
  const call=(path='/api/hub/entry/capability',init={})=>worker.fetch(new Request(origin+path,init),env,{});
  return {env,call,calls,set(value){mode=value;}};
}
const auth={authorization:'Bearer '+token};
test('capability is closed by default and requires receiver configuration',async t=>{
  const h=fixture(t);delete h.env.HUB_ENTRY_API_ENABLED;
  assert.equal((await h.call(undefined,{headers:auth})).status,404);
  h.env.HUB_ENTRY_API_ENABLED='true';h.env.HUB_SSO_ENABLED='false';
  assert.equal((await h.call(undefined,{headers:auth})).status,404);
  h.env.HUB_SSO_ENABLED='true';h.env.APP_MODULES='other';
  assert.equal((await h.call(undefined,{headers:auth})).status,404);
  h.env.APP_MODULES='planner';
  h.env.HUB_SSO_ENABLED='true';delete h.env.HUB_SSO_CLIENT_SECRET;
  assert.equal((await h.call(undefined,{headers:auth})).status,503);assert.equal(h.calls.length,0);
});
test('end-user bearer receives only native subject without a PL cookie or workflow tab',async t=>{
  const h=fixture(t),r=await h.call(undefined,{headers:auth});
  assert.equal(r.status,200);assert.match(r.headers.get('cache-control'),/no-store/);assert.match(r.headers.get('content-type'),/^application\/json/);
  assert.deepEqual(await r.json(),{allowed:true,subjectId:subject});assert.deepEqual(h.calls,['/rest/v1/rpc/uat_profile']);
});
test('capability never uses a conflicting PL cookie as caller identity',async t=>{
  const h=fixture(t),r=await h.call(undefined,{headers:{...auth,cookie:'__Host-pl_sso=untrusted'}});
  assert.equal(r.status,200);assert.deepEqual(await r.json(),{allowed:true,subjectId:subject});
  assert.deepEqual(h.calls,['/rest/v1/rpc/uat_profile']);
});
test('invalid routes, bearer, methods and source origin fail closed',async t=>{
  const h=fixture(t);
  assert.equal((await h.call()).status,401);
  assert.equal((await h.call('/api/hub/entry/capability?subject=other',{headers:auth})).status,400);
  assert.equal((await h.call(undefined,{headers:{...auth,'content-length':'1'}})).status,400);
  assert.equal((await h.call(undefined,{method:'POST',headers:auth})).status,405);
  const wrong=new Request('https://other.example.test/api/hub/entry/capability',{headers:auth});
  assert.equal((await worker.fetch(wrong,h.env,{})).status,403);assert.equal(h.calls.length,0);
});
test('native session, membership and malformed source responses remain separate',async t=>{
  const h=fixture(t);
  for(const [mode,status] of [['401',401],['403',403],['outage',503],['bad',503]]) {
    h.set(mode);const r=await h.call(undefined,{headers:auth});assert.equal(r.status,status);assert.match(r.headers.get('cache-control'),/no-store/);
  }
});
