import {test} from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.mjs';

// Synthetic component transport: no provider, account, listener, or database.
const source='https://production.example.test', hub='https://hub.example.test';
const actor='00000000-0000-4000-8000-000000000101';
const cookie=(response,name)=>response.headers.getSetCookie().find(value=>value.startsWith(name+'='))?.split(';')[0];
function harness(t){
  const records=new Map(); let state='active', consumed=0;
  const store={getByName(name){if(name.startsWith('hamhang:'))return {
    async peekHubLaunch(){return {actorId:actor,entry:'personal-tasks',href:'/'};},
    async consumeHubLaunch(){consumed++;return {ok:true,href:'/'};},
  };if(!records.has(name)) records.set(name,{}); const item=records.get(name);return {
    async putTransaction(value){item.tx=value;},async takeTransaction(state){const value=item.tx;delete item.tx;return value?.state===state?value:null;},
    async putSession(value){item.session=value;},async getSession(){return item.session;},async deleteSession(){delete item.session;},
  };}};
  const env={APP_ENV:'UAT',APP_MODULES:'planner',WORKFLOWS_ENABLED:'true',HUB_SSO_ENABLED:'true',
    HUB_SSO_SOURCE_ORIGIN:source,HUB_SSO_HUB_ORIGIN:hub,HUB_SSO_CLIENT_ID:'production',HUB_SSO_CLIENT_SECRET:'s'.repeat(48),
    SUPABASE_URL:'https://db.example.test',SUPABASE_PUBLISHABLE_KEY:'synthetic',PLANNER_SYNC:store,
    ASSETS:{fetch:async()=>new Response('synthetic app shell')}};
  t.mock.method(globalThis,'fetch',async(input)=>{
    const url=new URL(input),expiry=new Date(Date.now()+60000).toISOString();
    if(url.origin===hub){if(state==='outage')throw Error('offline');if(url.pathname==='/sso/token')return Response.json({session_ref:'r'.repeat(43),expires_at:expiry});
      if(url.pathname==='/sso/introspect')return state==='expired'?new Response('',{status:401}):Response.json({active:true,subject_id:actor,access_token:'synthetic.user.jwt',expires_at:expiry});}
    if(url.origin==='https://db.example.test'&&url.pathname.endsWith('/uat_profile'))return state==='denied'?new Response('',{status:403}):Response.json({user_id:actor,system_role:'admin',planner_role:'team',planner_tabs:['w'],...(state==='untrusted'?{session_source:'hub'}:{})});
    throw Error('unexpected fixture request');
  });
  return {env,call:(path,options={})=>worker.fetch(new Request(source+path,options),env,{}),setState(value){state=value;},get consumed(){return consumed;}};
}
async function enter(h){
  const start=await h.call('/auth/sso/start'),state=new URL(start.headers.get('location')).searchParams.get('state');
  const callback=await h.call('/auth/sso/callback',{method:'POST',headers:{origin:hub,cookie:cookie(start,'__Secure-pl_sso_tx'),'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({state,code:'c'.repeat(43)})});
  assert.equal(callback.status,200);return cookie(callback,'__Host-pl_sso');
}
test('signed-out root begins Hub authentication and active SSO serves app',async t=>{
  const h=harness(t),first=await h.call('/');assert.equal(first.status,303);assert.equal(new URL(first.headers.get('location')).origin,hub);
  assert.match(first.headers.get('set-cookie'),/HttpOnly; Secure; SameSite=None/);
  const session=await enter(h),root=await h.call('/',{headers:{cookie:session}});assert.equal(root.status,200);assert.equal(await root.text(),'synthetic app shell');
});
test('Hub-only HTML carries an explicit trusted UI mode',async t=>{
  const h=harness(t),session=await enter(h),attributes={};
  const original=globalThis.HTMLRewriter;
  globalThis.HTMLRewriter=class {on(selector,handler){assert.equal(selector,'html');this.handler=handler;return this;} transform(response){this.handler.element({setAttribute:(key,value)=>attributes[key]=value});return response;}};
  try {h.env.ASSETS.fetch=async()=>new Response('<html></html>',{headers:{'content-type':'text/html'}});
    assert.equal((await h.call('/',{headers:{cookie:session}})).status,200);assert.equal(attributes['data-session-mode'],'hub');
  } finally {if(original===undefined)delete globalThis.HTMLRewriter;else globalThis.HTMLRewriter=original;}
});
test('expired source session starts Hub flow; denial and outage do not',async t=>{
  for(const [state,status] of [['expired',303],['denied',403],['outage',503]]){
    const h=harness(t),session=await enter(h);h.setState(state);const response=await h.call('/',{headers:{cookie:session}});assert.equal(response.status,status,state);
    if(status===303)assert.equal(new URL(response.headers.get('location')).origin,hub);
    t.mock.restoreAll();
  }
});
test('automatic root reauthentication is bounded and clears its noncredential guard after success',async t=>{
  const h=harness(t),session=await enter(h);h.setState('expired');
  const first=await h.call('/',{headers:{cookie:session}}),guard=cookie(first,'__Host-pl_reauth');
  assert.equal(first.status,303);assert.equal(guard,'__Host-pl_reauth=1');
  assert.match(first.headers.get('set-cookie'),/Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=300/);
  assert.equal((await h.call('/',{headers:{cookie:session+'; '+guard}})).status,401);
  for(const bad of ['__Host-pl_reauth=x','__Host-pl_reauth=1; __Host-pl_reauth=1']){
    assert.equal((await h.call('/',{headers:{cookie:session+'; '+bad}})).status,401);
  }
  h.setState('active');const recovered=await h.call('/',{headers:{cookie:session+'; '+guard}});
  assert.equal(recovered.status,200);assert.match(recovered.headers.get('set-cookie'),/__Host-pl_reauth=;.*Max-Age=0/);
});
test('a session that fails after root load marks the profile error as Hub-only',async t=>{
  for(const [state,status] of [['expired',401],['denied',403],['outage',503]]){
    const h=harness(t),session=await enter(h);assert.equal((await h.call('/',{headers:{cookie:session}})).status,200);
    h.setState(state);const response=await h.call('/api/me',{headers:{cookie:session}});assert.equal(response.status,status,state);
    assert.equal((await response.json()).session_mode,'hub');t.mock.restoreAll();
  }
});
test('Hub-only requests never fall back to native credentials or legacy session cookie',async t=>{
  const h=harness(t),legacy='__Host-hamhang_session=old.native.token';
  assert.equal((await h.call('/api/me',{headers:{cookie:legacy}})).status,401);
  assert.equal((await h.call('/api/login',{method:'POST',headers:{origin:source,'content-type':'application/json'},body:'{}'})).status,404);
});
test('a native UAT profile cannot assert that its session came from Hub',async t=>{
  const h=harness(t);h.env.HUB_SSO_ENABLED='false';h.setState('untrusted');
  const response=await h.call('/api/me',{headers:{cookie:'__Host-hamhang_session=old.native.token'}});
  assert.equal(response.status,200);assert.equal((await response.json()).session_source,undefined);
});
test('admin documents cannot use legacy session and expired session returns to Hub entry',async t=>{
  const h=harness(t),legacy='__Host-hamhang_session=old.native.token';
  const noSso=await h.call('/admin.html',{headers:{cookie:legacy}});assert.equal(noSso.status,303);assert.equal(new URL(noSso.headers.get('location'),source).pathname,'/');
  const session=await enter(h),original=globalThis.HTMLRewriter;
  globalThis.HTMLRewriter=class {on(){return this;}transform(response){return response;}};
  try {const active=await h.call('/admin.html',{headers:{cookie:session}});assert.equal(active.status,200);}
  finally {if(original===undefined)delete globalThis.HTMLRewriter;else globalThis.HTMLRewriter=original;}
  h.setState('expired');const expired=await h.call('/admin.html',{headers:{cookie:session}});assert.equal(expired.status,303);assert.equal(new URL(expired.headers.get('location'),source).pathname,'/');
});
test('task launch does not redeem using a pre-existing legacy session',async t=>{
  const h=harness(t);h.env.HUB_SOURCE_API_ENABLED='true';
  const response=await h.call('/hub/task/launch/'+'C'.repeat(43),{headers:{cookie:'__Host-hamhang_session=old.native.token'}});
  assert.equal(response.status,303);assert.equal(new URL(response.headers.get('location')).origin,hub);assert.equal(h.consumed,0);
});
test('expired task launch reauthenticates before consuming its continuation',async t=>{
  const h=harness(t);h.env.HUB_SOURCE_API_ENABLED='true';const session=await enter(h);h.setState('expired');
  const path='/hub/task/launch/'+'C'.repeat(43);
  const response=await h.call(path,{headers:{cookie:session}});
  assert.equal(response.status,303);assert.equal(new URL(response.headers.get('location')).origin,hub);assert.equal(h.consumed,0);
  const guard=cookie(response,'__Host-pl_reauth');assert.equal(guard,'__Host-pl_reauth=1');
  assert.doesNotMatch(response.headers.get('location'),/C{43}/);
  assert.equal((await h.call(path,{headers:{cookie:session+'; '+guard}})).status,401);
  const state=new URL(response.headers.get('location')).searchParams.get('state');h.setState('active');
  const callback=await h.call('/auth/sso/callback',{method:'POST',headers:{origin:hub,cookie:cookie(response,'__Secure-pl_sso_tx'),'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({state,code:'c'.repeat(43)})});
  assert.equal(callback.status,200);const resumed=await h.call('/auth/sso/continue',{headers:{cookie:cookie(callback,'__Host-pl_sso')}});
  assert.equal(resumed.status,303);assert.equal(resumed.headers.get('location'),path);assert.equal(h.consumed,0);
  const opened=await h.call(path,{headers:{cookie:cookie(callback,'__Host-pl_sso')+'; '+guard}});
  assert.equal(opened.status,303);assert.match(opened.headers.get('set-cookie'),/__Host-pl_reauth=;.*Max-Age=0/);assert.equal(h.consumed,1);
});
test('production planner does not show a separate login when Hub SSO is unavailable',async t=>{
  const h=harness(t);h.env.APP_ENV='PROD';delete h.env.HUB_SSO_ENABLED;
  assert.equal((await h.call('/')).status,503);
  assert.equal((await h.call('/api/login',{method:'POST',headers:{origin:source,'content-type':'application/json'},body:'{}'})).status,503);
});
test('production rejects missing or unsupported app modules before legacy entry',async t=>{
  const h=harness(t);h.env.APP_ENV='PROD';
  for(const value of [undefined,'plannner','cash']){
    if(value===undefined)delete h.env.APP_MODULES;else h.env.APP_MODULES=value;
    for(const path of ['/','/admin.html','/api/login','/api/me','/api/health']){
      const options=path==='/api/login'?{method:'POST',headers:{origin:source,cookie:'__Host-hamhang_session=legacy.token', 'content-type':'application/json'},body:'{}'}:{headers:{cookie:'__Host-hamhang_session=legacy.token'}};
      const response=await h.call(path,options);assert.equal(response.status,503,`${value} ${path}`);
      if(path==='/api/me')assert.equal((await response.json()).session_mode,'hub');
    }
  }
});
test('local logout returns to the fixed Hub origin without claiming Hub revocation',async t=>{
  const h=harness(t),session=await enter(h);
  const logout=await h.call('/api/logout',{method:'POST',headers:{origin:source,cookie:session}});
  assert.equal(logout.status,200);assert.deepEqual(await logout.json(),{ok:true,returnTo:'/auth/sso/return'});
  assert.match(logout.headers.get('set-cookie'),/Max-Age=0/);
  const returned=await h.call('/auth/sso/return');assert.equal(returned.status,303);assert.equal(returned.headers.get('location'),hub+'/');
  assert.equal(returned.headers.get('cache-control'),'no-store');assert.equal(returned.headers.get('referrer-policy'),'no-referrer');
  assert.equal((await h.call('/auth/sso/return?next=https://evil.example')).status,400);
  assert.equal((await h.call('/auth/sso/return',{method:'POST'})).status,405);
});
