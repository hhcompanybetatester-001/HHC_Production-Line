import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../worker.mjs';
const actor='96011eef-60dc-4fe9-aed2-09ef5339e188';
const fixture={APP_ENV:'UAT',SUPABASE_URL:'https://supabase.example.test',SUPABASE_PUBLISHABLE_KEY:'test',HHC_HOLD_BRIDGE_SECRET:'A'.repeat(40)};
const request=(init={}, env=fixture,url='http://127.0.0.1:8787')=>worker.fetch(new Request(url+'/api/local-inventory-holds',{headers:{cookie:'hamhang_dev_session=test.jwt.token'},...init}),env);
test('authenticated local request is forwarded by trusted stable profile and returns minimal cards', async t=>{
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const u=new URL(url);
    calls.push(u.origin);
    if (u.hostname==='supabase.example.test') {
      assert.equal(options.headers.authorization,'Bearer test.jwt.token');
      return Response.json({user_id:actor});
    }
    assert.equal(u.href,'http://127.0.0.1:8768/api/hold-bridge');
    assert.equal(options.headers['X-Hold-Profile'],actor);
    assert.equal(options.headers.Authorization,'Bearer '+fixture.HHC_HOLD_BRIDGE_SECRET);
    return Response.json({tasks:[
      {id:'HLD-0123456789AB',warehouse:'WH1',created:'2026-11-25T01:00:00+00:00',reason:'do not leak'},
      {id:'<script>',warehouse:'WH1',created:'2026-11-25T01:00:00+00:00'}]});
  });
  const out=await request();
  assert.equal(out.status,200);
  assert.deepEqual(await out.json(),{tasks:[{id:'HLD-0123456789AB',warehouse:'WH1',created:'2026-11-25T01:00:00+00:00',destination:'http://127.0.0.1:8768/?view=hold-tasks'}]});
  assert.equal(calls.length,2);
});
test('anonymous, wrong origin, production, feature-off and mutate are denied before forwarding',async t=>{
  const mocked=t.mock.method(globalThis,'fetch',async()=>{throw new Error('must not call');});
  assert.equal((await request({headers:{}})).status,401);
  assert.equal((await request({},fixture,'https://live.example.com')).status,404);
  assert.equal((await request({},{...fixture,APP_ENV:'PROD'})).status,404);
  assert.equal((await request({},{...fixture,HHC_HOLD_BRIDGE_SECRET:''})).status,404);
  assert.equal((await request({method:'POST'})).status,405);
  assert.equal(mocked.mock.callCount(),0);
});

