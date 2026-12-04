import assert from 'node:assert/strict';
import { timingSafeEqual } from 'node:crypto';
import { test } from 'node:test';
import { accessProvisioningApi } from '../access-provisioning-api.mjs';

// Service transport is simulated; this is not an approval or signed user test.
test('token-only connector cannot grant Creator while existing roles retain their route', async t => {
  Object.defineProperty(crypto.subtle, 'timingSafeEqual', {configurable:true,value:timingSafeEqual});
  t.after(() => { delete crypto.subtle.timingSafeEqual; });
  const token='synthetic-connector-token', path='/api/access-provisioning';
  const env={ACCESS_PROVISIONING_MANAGED:'true',ACCESS_PROVISIONING_TOKEN:token};
  const calls=[];
  const database={status:async()=>({managed:true}),identity:async()=>({outcome:'applied',entitlements:['access','workflow_planner'],sourceVersion:'2'}),command:async(_token,input,key)=>{
    calls.push({input,key});return {outcome:'applied',sourceVersion:'2',receiptId:'00000000-0000-4000-8000-000000000101',changed:false};
  }};
  const send=(suffix, options={})=>{
    const request=new Request('https://production.example.test'+path+suffix,{...options,headers:{authorization:'Bearer '+token,...options.headers}});
    return accessProvisioningApi(request,env,{pathname:path+suffix,database,readBody:async r=>r.blob(),disconnect:async()=>{}});
  };
  const catalog=await send('/catalog');assert.equal(catalog.status,200);
  const entries=(await catalog.json()).entitlements;
  assert.equal(entries.filter(item=>item.key==='workflow_planner').length,1);
  const identity=await send('/identities/synthetic-creator');assert.equal(identity.status,200);
  assert.deepEqual((await identity.json()).entitlements,['access','workflow_planner']);
  const command={type:'assign_role',externalSubject:'synthetic-creator',role:'workflow_planner',expectedVersion:'1'};
  const result=await send('/commands',{method:'POST',headers:{'idempotency-key':'synthetic-request-001'},body:JSON.stringify(command)});
  assert.equal(result.status,422);assert.equal(calls.length,0);
  const revoke=await send('/commands',{method:'POST',headers:{'idempotency-key':'synthetic-request-003'},body:JSON.stringify({...command,type:'revoke_role'})});
  assert.equal(revoke.status,422);assert.equal(calls.length,0);
  const legacy={...command,role:'access'};
  const accepted=await send('/commands',{method:'POST',headers:{'idempotency-key':'synthetic-request-002'},body:JSON.stringify(legacy)});
  assert.equal(accepted.status,200);assert.deepEqual(calls,[{input:legacy,key:'synthetic-request-002'}]);
});
