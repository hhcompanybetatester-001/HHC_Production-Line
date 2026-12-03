// Local source pairing: Hub broker/HTTP are real candidate modules. Stores, issuer,
// native verification and the browser form POST are simulated; no listener/network.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createHubSso} from '../hub-sso.mjs';
const hubSource=process.env.PL_HUB_TEST_SOURCE;
if (!hubSource) throw Error('PL_HUB_TEST_SOURCE must point to the pinned Hub source checkout');
for (const [file, expected] of Object.entries({
  'src/hosted-sso-broker.ts': 'de92a7398621fce70a7f29319206631b95d3ce6fcb9f836915994039294ba3b4',
  'src/hosted-sso-http.ts': '16a3e4a70c94a8dcf7b1a2400e71b242108b6c273f5aeee79a9b420b591a7165',
  'src/hosted-sso-request.ts': 'f7166f24f3f9895a5d40e5a3616bcbb9043d5559b8d185dbaa4b33d5f994eec8',
  'src/sso-request-core.ts': 'f39c028ae2f399ca7e73323a06834252ad89ffa3f835be2cc23b4cf7f3a21399',
})) {
  const bytes = (await readFile(resolve(hubSource, file), 'utf8')).replace(/\r\n/g, '\n');
  if (createHash('sha256').update(bytes).digest('hex') !== expected) throw Error('Hub source pin mismatch: ' + file);
}
const {HostedSsoBroker}=await import(pathToFileURL(resolve(hubSource,'src/hosted-sso-broker.ts')));
const {handleHostedSsoHttp}=await import(pathToFileURL(resolve(hubSource,'src/hosted-sso-http.ts')));
const hub='https://hub.example.test',source='https://production.example.test',callback=source+'/auth/sso/callback';
const subject='10000000-0000-4000-8000-000000001101',token='a.b.c',secret='s'.repeat(43);
const env={APP_ENV:'UAT',HUB_SSO_ENABLED:'true',HUB_SSO_SOURCE_ORIGIN:source,HUB_SSO_HUB_ORIGIN:hub,HUB_SSO_CLIENT_ID:'production',HUB_SSO_CLIENT_SECRET:secret};
function fixture(){
 const codes=new Map(),refs=new Map(),revoked=new Set(),members=new Map(); let allowed=true, native=true, issuer=true;
 const brokerStore={
  async insertCode(k,v){if(codes.has(k))return false;codes.set(k,v);return true}, async getCode(k){return codes.get(k)??null}, async discardCode(k){codes.delete(k)},
  async exchangeCode(k,e,r,v){if(codes.get(k)!==e||revoked.has(e.identity.sessionId)||refs.has(r))return false;codes.delete(k);refs.set(r,v);return true},
  async getReference(k){return refs.get(k)??null}, async deleteReference(k){refs.delete(k)},async isFamilyRevoked(id){return revoked.has(id)},
  async revokeFamily(id){revoked.add(id);for(const [k,v] of refs)if(v.identity.sessionId===id)refs.delete(k);for(const [k,v] of codes)if(v.identity.sessionId===id)codes.delete(k)}
 };
 const end=Date.now()+600000, identity={issuer:'https://issuer.example.test/auth/v1',audience:'authenticated',subjectId:subject,sessionId:'synthetic-family',employmentGeneration:'1',expiresAt:end,familyExpiresAt:end};
 const broker=new HostedSsoBroker({registrations:{production:callback},issuer:identity.issuer,audience:identity.audience,now:()=>Date.now(),store:brokerStore,
  verifySession:async t=>{if(!issuer)throw Error('unavailable');return t===token?identity:null},authenticateClient:async(c,s)=>c==='production'&&s===secret,
  authorizeClient:async()=>allowed,seal:async t=>'sealed:'+t,open:async s=>s.slice(7),revokeIssuerSession:async()=>{}});
 const sourceStore={getByName(name){if(!members.has(name))members.set(name,{});const r=members.get(name);return {async putTransaction(v){r.tx=v},async takeTransaction(s){const v=r.tx;delete r.tx;return v?.state===s?v:null},async putSession(v){r.session=v},async getSession(){return r.session},async deleteSession(){delete r.session}}}};
 const transport=(url,init)=>handleHostedSsoHttp(new Request(url,init),broker,hub,{production:callback});
 const api=createHubSso({env,store:sourceStore,fetchImpl:transport,verify:async(t,id)=>{assert.equal(t,token);assert.equal(id,subject);if(!native)throw Object.assign(Error(),{status:403})}});
 return {api,broker,transport,denyHub:()=>allowed=false,denyNative:()=>native=false,outage:()=>issuer=false};
}
async function open(f){
 const start=await f.api.begin(new Request(source+'/auth/sso/start')), u=new URL(start.headers.get('location'));
 const transaction=start.headers.get('set-cookie').match(/__Secure-pl_sso_tx=([^;]+)/)[1];
 const response=await f.transport(hub+'/sso/authorize',{method:'POST',headers:{origin:hub,authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(Object.fromEntries(u.searchParams))});
 assert.equal(response.status,200); const form=await response.json();
 const finish=await f.api.callback(new Request(callback,{method:'POST',headers:{origin:hub,'content-type':'application/x-www-form-urlencoded',cookie:'__Secure-pl_sso_tx='+transaction},body:new URLSearchParams({code:form.code,state:form.state})}));
 const cookie=finish.headers.getSetCookie().find(x=>x.startsWith('__Host-pl_sso=')).split(';')[0];
 return new Request(source+'/workflows',{headers:{cookie}});
}
test('actual candidate Hub HTTP and broker pair with source receiver, revocation denies next call',async()=>{
 const f=fixture(),request=await open(f); assert.equal((await f.api.current(request)).subjectId,subject); assert.equal(await f.broker.logout(token),true); await assert.rejects(f.api.current(request),e=>e.status===401);
});
test('fresh Hub grant, native access, and issuer outage are rechecked',async()=>{
 for(const [change,status] of [['denyHub',403],['denyNative',403],['outage',503]]) {const f=fixture(),request=await open(f);f[change]();await assert.rejects(f.api.current(request),e=>e.status===status);}
});
