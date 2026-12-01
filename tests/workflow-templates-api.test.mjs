import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../worker.mjs';
const origin='https://uat.example.test';
const id='10000000-0000-4000-8000-000000000001';
const request_id='10000000-0000-4000-8000-000000000002';
const headers={origin,cookie:'__Host-hamhang_session=synthetic.jwt.token'};
const env={APP_ENV:'UAT',APP_MODULES:'planner',SUPABASE_URL:'https://db.example.test',SUPABASE_PUBLISHABLE_KEY:'test'};
const call=(p,method='GET',data,context=env,h=headers)=>worker.fetch(
  new Request(origin+p,{method,headers:h,...(data&&{body:JSON.stringify(data)})}),context);
test('template HTTP entry point has authenticated bounded dispatch and retains the UAT gate',async t=>{
  const received=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(options.headers.authorization,'Bearer synthetic.jwt.token');
    received.push([new URL(url).pathname.split('/').at(-1),JSON.parse(options.body)]);
    return Response.json(received.at(-1)[0]==='uat_workflow_templates' ? {templates:[]} : {ok:true});
  });
  const list=await call('/api/workflows/templates');
  assert.equal(list.status,200);
  assert.deepEqual(await list.json(),{templates:[]});
  assert.equal((await call('/api/workflows/templates/'+id,'PUT',{version:0,action:'save',config:{name:'Draft'},request_id})).status,200);
  assert.equal((await call('/api/workflows/templates/'+id+'/apply','POST',{release:20,bindings:{}})).status,200);
  assert.equal((await call('/api/workflows/templates/'+id+'/apply','POST',{release:0,bindings:{}})).status,400);
  assert.equal((await call('/api/workflows/templates/'+id,'PUT',{version:0,action:'other',config:{},request_id})).status,400);
  assert.equal((await call('/api/workflows/templates','GET',null,env,{})).status,401);
  assert.equal((await call('/api/workflows/templates/'+id+'/apply','POST',{release:20,bindings:{}},env,{...headers,origin:'https://external.example.test'})).status,403);
  for (const path of ['/api/workflows/templates','/workflows-templates.html','/workflows-templates.js']) {
    assert.equal((await call(path,'GET',null,{...env,APP_ENV:'PROD'},{})).status,404,path);
  }
  assert.deepEqual(received,[
    ['uat_workflow_templates',{}],
    ['uat_workflow_template_write',{target_template:id,expected_version:0,operation:'save',configuration:{name:'Draft'},request_id}],
    ['uat_workflow_template_apply',{target_template:id,target_release:20,bindings:{}}]
  ]);
});
