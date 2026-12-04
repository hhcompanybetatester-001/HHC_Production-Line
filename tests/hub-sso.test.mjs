import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHubSso } from '../hub-sso.mjs';

const env = { APP_ENV:'UAT', HUB_SSO_ENABLED:'true', HUB_SSO_SOURCE_ORIGIN:'https://production.example.test', HUB_SSO_HUB_ORIGIN:'https://hub.example.test', HUB_SSO_CLIENT_ID:'production', HUB_SSO_CLIENT_SECRET:'s'.repeat(43) };
const origin=env.HUB_SSO_SOURCE_ORIGIN, hub=env.HUB_SSO_HUB_ORIGIN;
const subject='10000000-0000-4000-8000-000000001101', ref='r'.repeat(43), code='c'.repeat(43);
const expiry=new Date(Date.now()+600000).toISOString();
function fixture(expiryValue=expiry) {
  const records=new Map(); let active=true, allowed=true, verifies=0;
  const store={getByName(name){if(!records.has(name)) records.set(name,{}); const r=records.get(name); return {
    async putTransaction(v){r.tx=v}, async takeTransaction(state){const v=r.tx; delete r.tx; return v?.state===state?v:null},
    async putSession(v){r.session=v}, async getSession(){return r.session}, async deleteSession(){delete r.session}
  }}};
  const fetchImpl=async (url, init)=>{ assert.ok(String(url).startsWith(hub+'/sso/')); assert.equal(init.headers.get('Origin'),null); if(!active) return new Response('',{status:401}); const body=JSON.parse(init.body); if(String(url).endsWith('/token')) { assert.equal(body.code,code); return Response.json({session_ref:ref,expires_at:expiryValue}); } assert.equal(body.session_ref,ref); return Response.json({active:true,subject_id:subject,access_token:'a.b.c',expires_at:expiryValue}); };
  const verify=async(token,id)=>{verifies++; assert.equal(token,'a.b.c'); assert.equal(id,subject); if(!allowed) throw Object.assign(new Error(),{status:403});};
  const api=createHubSso({env,store,fetchImpl,verify});
  return {api, revoke:()=>active=false, deny:()=>allowed=false, count:()=>verifies};
}
async function started(api){ const res=await api.begin(new Request(origin+'/auth/sso/start'),'/'); const loc=new URL(res.headers.get('location')); const tx=res.headers.get('set-cookie').match(/__Secure-pl_sso_tx=([^;]+)/)[1]; return {state:loc.searchParams.get('state'),tx,loc}; }
async function callback(api,s) { return api.callback(new Request(origin+'/auth/sso/callback',{method:'POST',headers:{origin:hub,'content-type':'application/x-www-form-urlencoded',cookie:'__Secure-pl_sso_tx='+s.tx},body:new URLSearchParams({state:s.state,code})})); }
test('fresh flow binds PKCE and keeps broker credentials out of browser; every request rechecks',async()=>{
 const f=fixture(),s=await started(f.api); assert.equal(s.loc.origin,hub); assert.equal(s.loc.searchParams.get('code_challenge_method'),'S256');
 const res=await callback(f.api,s); assert.equal(res.status,200); const cookies=res.headers.getSetCookie(); const cookie=cookies.find(x=>x.startsWith('__Host-pl_sso=')); assert.ok(cookie); assert.ok(cookies.some(x=>x.startsWith('__Host-hamhang_session=') && x.includes('Max-Age=0'))); assert.doesNotMatch(await res.text(),/a\.b\.c|rrrrrrrr/);
 const req=new Request(origin+'/workflows',{headers:{cookie:cookie.split(';')[0]}}); assert.equal((await f.api.current(req)).subjectId,subject); assert.equal(f.count(),2); f.revoke(); await assert.rejects(f.api.current(req),e=>e.status===401);
});
test('state is consumed once; origin, malformed and duplicate cookies fail closed',async()=>{
 const f=fixture(),s=await started(f.api); await assert.rejects(f.api.callback(new Request(origin+'/auth/sso/callback',{method:'POST',headers:{origin:'https://attacker.example','content-type':'application/x-www-form-urlencoded',cookie:'__Secure-pl_sso_tx='+s.tx},body:new URLSearchParams({state:s.state,code})})),e=>e.status===401);
 await callback(f.api,s); await assert.rejects(callback(f.api,s),e=>e.status===401);
 for(const value of ['__Host-pl_sso=', '__Host-pl_sso', '__Host-pl_sso =x', '__Host-pl_sso=x; __Host-pl_sso=y']) {const req=new Request(origin+'/',{headers:{cookie:value}}); assert.equal(f.api.hasSession(req),true); await assert.rejects(f.api.current(req),e=>e.status===401);}
});
test('native authorization is checked afresh and origins/default-off are restricted',async()=>{
 const f=fixture(),s=await started(f.api),res=await callback(f.api,s),c=res.headers.getSetCookie().find(x=>x.startsWith('__Host-pl_sso=')).split(';')[0]; f.deny(); await assert.rejects(f.api.current(new Request(origin+'/',{headers:{cookie:c}})),e=>e.status===403);
 for(const bad of [{...env,HUB_SSO_ENABLED:'false'},{...env,HUB_SSO_SOURCE_ORIGIN:'https://evil.example.test'},{...env,APP_ENV:'PROD'}]) assert.throws(()=>createHubSso({env:bad,store:{},verify(){}}),e=>e.status===503);
});
test('local logout clears both sessions and never claims central revocation',async()=>{
 const f=fixture(),s=await started(f.api),res=await callback(f.api,s),c=res.headers.getSetCookie().find(x=>x.startsWith('__Host-pl_sso=')).split(';')[0];
 await assert.rejects(f.api.end(new Request(origin+'/auth/sso/end',{method:'POST',headers:{origin:hub,cookie:c}})),e=>e.status===403);
 for(const cookie of ['__Host-pl_sso=', `${c}; ${c}`]) await assert.rejects(f.api.end(new Request(origin+'/auth/sso/end',{method:'POST',headers:{origin,cookie}})),e=>e.status===401);
 const out=await f.api.end(new Request(origin+'/auth/sso/end',{method:'POST',headers:{origin,cookie:c}}));
 assert.deepEqual(await out.json(),{ok:true,returnTo:'/auth/sso/return'}); assert.ok(out.headers.getSetCookie().filter(x=>x.includes('Max-Age=0')).length>=2);
 await assert.rejects(f.api.current(new Request(origin+'/',{headers:{cookie:c}})),e=>e.status===401);
});
test('invalid requests, authorization outages and unsafe continuation fail closed',async()=>{
 const f=fixture(); await assert.rejects(f.api.begin(new Request(origin+'/auth/sso/start'),'https://evil.example/'),e=>e.status===400);
 await assert.rejects(f.api.begin(new Request(origin+'/auth/sso/start?next=https://evil.example/')),e=>e.status===400);
 const s=await started(f.api); await assert.rejects(f.api.callback(new Request(origin+'/auth/sso/callback?extra=1',{method:'POST',headers:{origin:hub,'content-type':'application/x-www-form-urlencoded',cookie:'__Secure-pl_sso_tx='+s.tx},body:new URLSearchParams({state:s.state,code})})),e=>e.status===401);
 await assert.rejects(f.api.callback(new Request(origin+'/auth/sso/callback',{method:'POST',headers:{origin:hub,'content-type':'application/x-www-form-urlencoded',cookie:'__Secure-pl_sso_tx='+s.tx},body:`state=${s.state}&code=${code}&code=${code}`})),e=>e.status===400);
 const outage=createHubSso({env,store:{getByName(){return {async putTransaction(){throw Error('unavailable')}}}},verify(){},fetchImpl:async()=>{throw Error('unexpected network')}});
 await assert.rejects(outage.begin(new Request(origin+'/auth/sso/start')),e=>e.status===503);
});
test('callback produces a same-origin bridge for strict cookies and continuation is re-authorized',async()=>{
 const f=fixture(),s=await started(f.api),res=await callback(f.api,s),c=res.headers.getSetCookie().find(x=>x.startsWith('__Host-pl_sso=')).split(';')[0];
 assert.match(res.headers.get('content-security-policy'),/frame-ancestors 'none'/);
 assert.match(await res.text(),/location\.replace\('\/auth\/sso\/continue'\)/);
 const next=await f.api.continue(new Request(origin+'/auth/sso/continue',{headers:{cookie:c}})); assert.equal(next.status,303); assert.equal(next.headers.get('location'),'/');
 f.deny(); await assert.rejects(f.api.continue(new Request(origin+'/auth/sso/continue',{headers:{cookie:c}})),e=>e.status===403);
});
test('expired transaction cannot be redeemed and UAT cannot accidentally use network',async()=>{
 let clock=Date.now(), saved; const store={getByName(){return {async putTransaction(v){saved=v},async takeTransaction(state){const old=saved;saved=null;return old?.state===state?old:null}}}};
 assert.throws(()=>createHubSso({env,store,verify(){}}),e=>e.status===503);
 const api=createHubSso({env,store,verify(){},now:()=>clock,fetchImpl:async()=>{throw Error('unexpected network')}}),s=await started(api);
 clock+=300001; await assert.rejects(callback(api,s),e=>e.status===401);
});
test('long-lived broker sessions get a bounded local lifetime',async()=>{
 const f=fixture(new Date(Date.now()+172800000).toISOString()), s=await started(f.api),res=await callback(f.api,s);
 const cookie=res.headers.getSetCookie().find(x=>x.startsWith('__Host-pl_sso='));
 assert.ok(Number(cookie.match(/Max-Age=(\d+)/)[1])<=86400);
});
test('stalled store fails closed without retry or false logout success',async()=>{
 let calls=0, finish;
 const pending=()=>{calls++;return new Promise(resolve=>{finish=resolve})};
 const store={getByName(){return {putTransaction:pending,deleteSession:pending}}};
 const api=createHubSso({env,store,verify(){},fetchImpl:async()=>{throw Error('unexpected')},storeTimeoutMs:10});
 await assert.rejects(api.begin(new Request(origin+'/auth/sso/start')),e=>e.status===503); assert.equal(calls,1); finish();
 await assert.rejects(api.end(new Request(origin+'/api/logout',{method:'POST',headers:{origin,cookie:'__Host-pl_sso='+ 'x'.repeat(43)}})),e=>e.status===503); assert.equal(calls,2); finish();
});
