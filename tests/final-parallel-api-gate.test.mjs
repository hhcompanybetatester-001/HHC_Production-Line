import {test} from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.mjs';
import {isWorkflowAsset} from '../workflow-api.mjs';

const origin='https://uat.example.test',project='10000000-0000-4000-8000-000000000001',key='10000000-0000-4000-8000-000000000004',actor='10000000-0000-4000-8000-000000000005',other='10000000-0000-4000-8000-000000000006';
const base={APP_ENV:'UAT',APP_MODULES:'planner',SUPABASE_URL:'https://db.example.test',SUPABASE_PUBLISHABLE_KEY:'synthetic',SETUP_WORKER_KEY:'a'.repeat(64)};
const headers={origin,cookie:'__Host-hamhang_session=synthetic.jwt.token','content-type':'application/json'};
const call=(path,method='GET',data,env={})=>worker.fetch(new Request(origin+path,{method,headers,body:data&&JSON.stringify(data)}),{...base,...env});
const configuration={workflow_kind:'planner_parallel_v1',stages:[]};

test('parallel asset is workflow scoped and launch remains closed unless explicitly enabled',async t=>{
  const calls=[];t.mock.method(globalThis,'fetch',async input=>{calls.push(String(input));return Response.json({can_create:true});});
  assert.equal(isWorkflowAsset('/planner-parallel-launch.js'),true);
  for(const env of [{},{APP_ENV:'PROD',WORKFLOWS_ENABLED:'true'},{APP_ENV:'PROD',WORKFLOWS_ENABLED:'true',FINAL_PARALLEL_LAUNCH_ENABLED:'true'}]){
    assert.equal((await call('/api/workflows/'+project+'/final-parallel-launch','POST',{configuration,request_id:key,expected_actor_id:actor},env)).status,env.APP_ENV==='PROD'?503:404);
    assert.equal((await call('/api/workflows/preview','POST',{config:configuration},env)).status,env.APP_ENV==='PROD'?503:400);
  }
  assert(calls.every(path=>path.endsWith('/uat_workflow_context')));
});

test('opt-in uses fresh native create permission and caller-bound RPC',async t=>{
  let allowed=false;const calls=[];
  t.mock.method(globalThis,'fetch',async(input,options)=>{
    const name=new URL(input).pathname.split('/').at(-1);calls.push({name,body:JSON.parse(options.body)});
    assert.equal(options.headers.authorization,'Bearer synthetic.jwt.token');
    if(name==='uat_workflow_context')return Response.json({can_create:allowed,profile:{user_id:actor}});
    if(name==='uat_workflow_command')return Response.json({id:project,version:2});
    throw Error('unexpected RPC');
  });
  const env={FINAL_PARALLEL_LAUNCH_ENABLED:'true'};
  assert.equal((await call('/api/workflows/context','GET',undefined,env)).status,200);
  assert.equal((await call('/api/workflows/'+project+'/final-parallel-launch','POST',{configuration,request_id:key,expected_actor_id:actor},env)).status,403);
  assert(!calls.some(call=>call.name==='uat_workflow_command'));
  allowed=true;
  const context=await (await call('/api/workflows/context','GET',undefined,env)).json();assert.equal(context.final_parallel_launch,true);
  assert.equal((await call('/api/workflows/'+project+'/final-parallel-launch','POST',{configuration,request_id:key,expected_actor_id:other},env)).status,403);
  assert.equal((await call('/api/workflows/'+project+'/final-parallel-launch','POST',{configuration,request_id:key,expected_actor_id:actor},env)).status,200);
  assert.deepEqual(calls.at(-1),{name:'uat_workflow_command',body:{target_project:project,expected_version:0,
    action:'launch_parallel',payload:{config:configuration,expected_actor_id:actor},request_id:key}});
});

test('only matching source validation rollback is surfaced as definitive',async t=>{
  let correct=true,sealed=true;
  t.mock.method(globalThis,'fetch',async input=>{
    const name=new URL(input).pathname.split('/').at(-1);
    if(name==='uat_workflow_context')return Response.json({can_create:true,profile:{user_id:actor}});
    if(name==='uat_workflow_command')return Response.json({outcome:'rejected',reason:'validation',sealed,request_id:correct?key:other,project_id:project});
    throw Error('unexpected RPC');
  });
  const path='/api/workflows/'+project+'/final-parallel-launch',body={configuration,request_id:key,expected_actor_id:actor},env={FINAL_PARALLEL_LAUNCH_ENABLED:'true'};
  const good=await call(path,'POST',body,env);assert.equal(good.status,200);
  assert.deepEqual(await good.json(),{outcome:'rejected',reason:'validation',sealed:true,request_id:key,project_id:project});
  correct=false;assert.equal((await call(path,'POST',body,env)).status,502);
  correct=true;sealed=false;assert.equal((await call(path,'POST',body,env)).status,502);
});

test('an open page cannot create for a different current browser account',async t=>{
  const calls=[];
  t.mock.method(globalThis,'fetch',async(input,options)=>{
    const name=new URL(input).pathname.split('/').at(-1);calls.push(name);
    assert.equal(options.headers.authorization,'Bearer synthetic-B.jwt.token');
    if(name==='uat_workflow_context')return Response.json({can_create:true,profile:{user_id:other}});
    throw Error('must not call command');
  });
  const response=await worker.fetch(new Request(origin+'/api/workflows/'+project+'/final-parallel-launch',{
    method:'POST',headers:{origin,cookie:'__Host-hamhang_session=synthetic-B.jwt.token','content-type':'application/json'},
    body:JSON.stringify({configuration,request_id:key,expected_actor_id:actor})
  }),{...base,FINAL_PARALLEL_LAUNCH_ENABLED:'true'});
  assert.equal(response.status,403);assert.deepEqual(calls,['uat_workflow_context']);
});

test('recovery reads the exact project only for the current asserted actor',async t=>{
  let current=actor;const calls=[];
  t.mock.method(globalThis,'fetch',async(input,options)=>{
    const name=new URL(input).pathname.split('/').at(-1);calls.push(name);
    if(name==='uat_workflow_context')return Response.json({can_create:true,profile:{user_id:current}});
    if(name==='uat_workflow_detail')return Response.json({id:project,status:'active',private:'not returned'});
    throw Error('unexpected RPC');
  });
  const path='/api/workflows/'+project+'/final-parallel-check',env={FINAL_PARALLEL_LAUNCH_ENABLED:'true'};
  const good=await call(path,'POST',{expected_actor_id:actor},env);
  assert.equal(good.status,200);assert.deepEqual(await good.json(),{id:project,status:'active'});
  current=other;calls.length=0;
  assert.equal((await call(path,'POST',{expected_actor_id:actor},env)).status,403);
  assert.deepEqual(calls,['uat_workflow_context']);
  assert.equal((await call(path,'POST',{expected_actor_id:actor},{APP_ENV:'PROD',WORKFLOWS_ENABLED:'true',FINAL_PARALLEL_LAUNCH_ENABLED:'true'})).status,503);
});

test('recovery fences only the caller-bound exact pending operation',async t=>{
  let current=actor,matched=true;const calls=[];
  t.mock.method(globalThis,'fetch',async(input,options)=>{
    const name=new URL(input).pathname.split('/').at(-1);calls.push({name,body:JSON.parse(options.body)});
    if(name==='uat_workflow_context')return Response.json({can_create:true,profile:{user_id:current}});
    if(name==='uat_workflow_command')return Response.json({outcome:'sealed',project_id:project,request_id:matched?key:other});
    throw Error('unexpected RPC');
  });
  const path='/api/workflows/'+project+'/final-parallel-resolve',body={expected_actor_id:actor,request_id:key},env={FINAL_PARALLEL_LAUNCH_ENABLED:'true'};
  const response=await call(path,'POST',body,env);assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{outcome:'sealed',project_id:project,request_id:key});
  assert.deepEqual(calls.at(-1),{name:'uat_workflow_command',body:{target_project:project,expected_version:0,action:'resolve_parallel',payload:{expected_actor_id:actor},request_id:key}});
  matched=false;assert.equal((await call(path,'POST',body,env)).status,502);
  current=other;calls.length=0;assert.equal((await call(path,'POST',body,env)).status,403);assert.deepEqual(calls.map(c=>c.name),['uat_workflow_context']);
});

test('production uses DB-owned capability with existing settings and no new flag',async t=>{
  let enabled=false;const calls=[];
  const production='https://hhc-production-line.hhc-admin.workers.dev',hub='https://hhc-hamhang-hub.hhc-admin.workers.dev',expiry=new Date(Date.now()+60000).toISOString();
  t.mock.method(globalThis,'fetch',async(input,options)=>{
    if(new URL(input).origin===hub)return Response.json({active:true,subject_id:actor,access_token:'synthetic.jwt.token',expires_at:expiry});
    const name=new URL(input).pathname.split('/').at(-1);calls.push(name);
    if(name==='uat_profile')return Response.json({user_id:actor});
    if(name==='uat_workflow_context')return Response.json({can_create:true,final_parallel_launch:enabled,profile:{user_id:actor}});
    if(name==='uat_workflow_command')return Response.json({id:project,version:2});
    throw Error('unexpected RPC');
  });
  const path='/api/workflows/'+project+'/final-parallel-launch',body={configuration,request_id:key,expected_actor_id:actor};
  const env={...base,APP_ENV:'PROD',WORKFLOWS_ENABLED:'true',HUB_SSO_ENABLED:'true',HUB_SSO_SOURCE_ORIGIN:production,HUB_SSO_HUB_ORIGIN:hub,
    HUB_SSO_CLIENT_ID:'production',HUB_SSO_CLIENT_SECRET:'s'.repeat(48),PLANNER_SYNC:{getByName(){return {async getSession(){return {ref:'r'.repeat(43),subjectId:actor,expiresAt:expiry,continuation:'/'};}};}}};
  const prodCall=(path,method='GET',data)=>worker.fetch(new Request(production+path,{method,headers:{origin:production,cookie:'__Host-pl_sso='+'h'.repeat(43),'content-type':'application/json'},body:data&&JSON.stringify(data)}),env);
  assert.equal((await prodCall(path,'POST',body)).status,404);assert(!calls.includes('uat_workflow_command'));
  enabled=true;
  const context=await (await prodCall('/api/workflows/context')).json();assert.equal(context.final_parallel_launch,true);
  assert.equal((await prodCall(path,'POST',body)).status,200);assert.equal(calls.at(-1),'uat_workflow_command');
});
