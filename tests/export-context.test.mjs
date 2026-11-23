import assert from 'node:assert/strict';
import {test} from 'node:test';
import worker from '../worker.mjs';
test('export supplies only name-resolution context from the same authorized window and denies other tables',async t=>{
  const type={id:'t1',n:'ชื่อคลิป',st:'กำลังตัด',chs:['c1'],ded:['p1'],eh:2,note:'บรีฟ'};
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url.pathname,'/rest/v1/rpc/uat_planner_slice');
    assert.deepEqual(JSON.parse(options.body),{active_tab:'c',starts_on:'2026-11-01',ends_on:'2026-11-30'});
    return Response.json({state:{t:[type],o:[{tid:'t1',k:'2026-11-23'}],ch:[{id:'c1',n:'ช่องหลัก',s:'TT',c:'#f00'}]},directory:{people:[{id:'p1',n:'ชื่อคน',c:'#0f0'}]},export_tables:['o']});
  });
  const env={SUPABASE_URL:'https://supabase.example.test',SUPABASE_PUBLISHABLE_KEY:'test'};
  const request=table=>worker.fetch(new Request('https://uat.example.test/api/planner/export?tab=c&from=2026-11-01&to=2026-11-30&table='+table,{headers:{cookie:'__Host-hamhang_session=test.jwt.token'}}),env);
  const response=await request('o'); assert.equal(response.status,200);
  const body=await response.json();
  assert.deepEqual(Object.keys(body.state),['o']);
  assert.deepEqual(body.context.people,[{id:'p1',n:'ชื่อคน'}]);
  assert.deepEqual(body.context.channels,[{id:'c1',n:'ช่องหลัก',s:'TT'}]);
  assert.deepEqual(body.context.templates,[type]);
  assert.equal((await request('w')).status,403);
});
