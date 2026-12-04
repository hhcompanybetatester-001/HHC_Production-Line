import assert from 'node:assert/strict';
import {test} from 'node:test';
import worker from '../worker.mjs';

const origin='https://uat.example.test';
const project='10000000-0000-4000-8000-000000000001';
const stage='10000000-0000-4000-8000-000000000002';
const artifact='10000000-0000-4000-8000-000000000003';
const key='10000000-0000-4000-8000-000000000004';
const env={APP_ENV:'UAT',APP_MODULES:'planner',SUPABASE_URL:'https://db.example.test',SUPABASE_PUBLISHABLE_KEY:'publishable-test',SETUP_WORKER_KEY:'a'.repeat(64)};
const baseHeaders={origin,cookie:'__Host-hamhang_session=synthetic.jwt.token'};
const request=(path,method='GET',body,overrides={},headers=baseHeaders)=>worker.fetch(new Request(origin+path,{method,headers,body:body===undefined?undefined:typeof body==='string'||body instanceof Uint8Array?body:JSON.stringify(body)}),{...env,...overrides});
function mock(t,handlers){
 const calls=[];
 t.mock.method(globalThis,'fetch',async(input,options={})=>{
  const url=new URL(input),name=url.pathname.split('/').at(-1),isRpc=url.pathname.startsWith('/rest/v1/rpc/');
  const body=isRpc?JSON.parse(options.body):options.body;
  calls.push({path:url.pathname,name,body,options});
  assert.equal(options.headers.authorization,'Bearer synthetic.jwt.token');
  const handler=handlers[isRpc?name:url.pathname];
  assert.notEqual(handler,undefined,'unexpected upstream '+url.pathname);
  const value=typeof handler==='function'?await handler(body,options,calls):handler;
  if (!(value instanceof Response)) return Response.json(value);
  if (typeof handler === 'function') return value;
  // The Worker can cancel Storage bodies. An unconsumed Response.clone() branch prevents cancellation.
  return new Response(value.body ? await value.clone().arrayBuffer() : null, {
   status: value.status, headers: value.headers
  });
 });return calls;
}
const command={version:2,action:'start',payload:{},request_id:key};
const bytes=new TextEncoder().encode('Synthetic immutable approved evidence v2');
const storedFile=(body=bytes,type='application/pdf')=>new Response(body,{headers:{'content-type':type}});
const digest=async value=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',value))].map(x=>x.toString(16).padStart(2,'0')).join('');
const meta=async overrides=>({id:artifact,project_id:project,stage_id:stage,path:project+'/'+artifact,filename:'Plot v2.pdf',mime_type:'application/pdf',byte_size:bytes.length,sha256_hex:await digest(bytes),owner_id:project,can_upload:true,uploaded:false,...overrides});

test('workflow routes authenticate, use actor RPCs and require an explicit Production capability',async t=>{
 const calls=mock(t,{uat_workflow_context:{can_create:true},uat_workflow_list:{projects:[],tasks:[],notifications:[]},uat_workflow_detail:{id:project},uat_workflow_preview:{valid:false,errors:[]},uat_workflow_settings_save:{version:2},uat_workflow_command:{id:project,version:3}});
 assert.equal((await request('/api/workflows/context')).status,200);
 assert.equal((await request('/api/workflows')).status,200);
 assert.equal((await request('/api/workflows/'+project)).status,200);
 assert.equal((await request('/api/workflows/preview','POST',{config:{title:'Draft'}})).status,200);
 assert.equal((await request('/api/workflows/settings','PUT',{version:1,config:{cutoff:'23:59'},request_id:key})).status,200);
 assert.equal((await request('/api/workflows/'+project+'/commands','POST',command)).status,200);
 assert.deepEqual(calls.map(c=>[c.name,c.body]),[
  ['uat_workflow_context',{}],['uat_workflow_list',{}],['uat_workflow_detail',{target_project:project}],
  ['uat_workflow_preview',{configuration:{title:'Draft'}}],
  ['uat_workflow_settings_save',{expected_version:1,configuration:{cutoff:'23:59'},request_id:key}],
  ['uat_workflow_command',{target_project:project,expected_version:2,action:'start',payload:{},request_id:key}],
 ]);
 const count=calls.length;
 assert.equal((await request('/api/workflows/context','GET',undefined,{},{})).status,401);
 assert.equal((await request('/api/workflows/'+project+'/commands','POST',command,{}, {...baseHeaders,origin:'https://other.test'})).status,403);
 for(const path of ['/api/workflows','/api/workflows/context','/workflows.html','/workflows.js','/workflows.css','/workflow-inbox.js'])assert.equal((await request(path,'GET',undefined,{APP_ENV:'PROD'},{})).status,404,path);
 assert.equal(calls.length,count);
 // A production deployment without Hub SSO cannot use the old UAT cookie.
 assert.equal((await request('/api/workflows/context','GET',undefined,{APP_ENV:'PROD',WORKFLOWS_ENABLED:'true'})).status,503);
 const beforeReviewVideo=calls.length;
 assert.equal((await request('/api/workflows/preview','POST',{config:{stages:[{review_video:true}]}},{
  APP_ENV:'PROD',WORKFLOWS_ENABLED:'true',REVIEW_ENABLED:'false'
 })).status,503);
 assert.equal(calls.length,beforeReviewVideo);
});

test('workflow requests reject malformed identities, versions and idempotency keys before database writes',async t=>{
 const calls=mock(t,{});
 for(const path of ['/api/workflows/not-a-uuid','/api/workflows/'+project+'/other'])assert.equal((await request(path)).status,404);
 for(const bad of [{...command,version:-1},{...command,version:1.5},{...command,request_id:'title'},{...command,action:'arbitrary_sql'},{...command,payload:[]},{...command,version:Number.MAX_SAFE_INTEGER+1}])assert.equal((await request('/api/workflows/'+project+'/commands','POST',bad)).status,400);
 assert.equal((await request('/api/workflows/'+project+'/commands','POST',{
  ...command,action:'submit',payload:{artifact_ids:[],review_artifact_id:artifact}
 })).status,400);
 assert.equal((await request('/api/workflows/preview','POST','{broken')).status,400);
 assert.equal((await request('/api/workflows/preview','POST',{config:'not-object'})).status,400);
 assert.equal((await request('/api/workflows/preview','POST','x'.repeat(600000))).status,413);
 assert.equal(calls.length,0);
});

test('workflow inbox passes the requested cursor and page size to the actor RPC and returns one page', async t => {
 const page = {
  projects: [{ id: project }], tasks: [], notifications: [], next_cursor: project, has_more: true, total_projects: 4
 };
 const calls = mock(t, { uat_workflow_list: page });
 const cursor = 'a0000000-0000-4000-8000-000000000004';
 for (const query of ['?after=' + cursor.toUpperCase() + '&limit=2', '?limit=50', '?after=' + cursor]) {
  const response = await request('/api/workflows' + query);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), page);
 }
 assert.deepEqual(calls.map(call => [call.name, call.body]), [
  ['uat_workflow_list', { after_project: cursor, page_size: 2 }],
  ['uat_workflow_list', { page_size: 50 }],
  ['uat_workflow_list', { after_project: cursor }]
 ]);
});

test('workflow inbox rejects invalid cursors and limits before calling Supabase', async t => {
 const calls = mock(t, { uat_workflow_list: { projects: [] } });
 for (const query of [
  'after=', 'after=not-a-uuid', 'after=' + project + '%0A',
  'limit=', 'limit=0', 'limit=-1', 'limit=51', 'limit=1.5', 'limit=1e1', 'limit=01', 'limit=%201'
 ]) {
  const response = await request('/api/workflows?' + query);
  assert.equal(response.status, 400, query);
  assert.equal((await response.json()).error, 'workflow_invalid');
 }
 assert.equal(calls.length, 0);
});

test('Hub keeps the existing task routes while reading Production Tasks v2 through the employee-closed workflow RPC',async t=>{
 const calls=mock(t,{
  uat_profile:{user_id:project,planner_tabs:['w']},
  uat_tasks:{tasks:[]},
  uat_workflow_list:{projects:[],tasks:[],notifications:[],has_more:false,next_cursor:null,
   production_tasks_v2:{contract_version:'production_tasks_v2',active:[],completed:[]}}
 });
 const headers={authorization:'Bearer synthetic.jwt.token'};
 const response=await request('/api/hub/tasks?view=active&page=1','GET',undefined,{
  HUB_SOURCE_API_ENABLED:'true',WORKFLOWS_ENABLED:'true'
 },headers);
 assert.equal(response.status,200);
 const page=await response.json();
 assert.equal(page.contractVersion,'production_tasks_v2');
 assert.deepEqual(page.items,[]);
 assert.deepEqual(calls.map(call=>[call.name,call.body]),[
  ['uat_profile',{}],['uat_tasks',{}],['uat_workflow_list',{page_size:50}]
 ]);
 const before=calls.length;
 assert.equal((await request('/api/hub/tasks?view=active&page=1','GET',undefined,{
  HUB_SOURCE_API_ENABLED:'false',WORKFLOWS_ENABLED:'true'
 },headers)).status,404);
 assert.equal(calls.length,before);
});

test('workflow SQL errors expose actionable field errors and safe conflict/reload failures',async t=>{
 const conflict=new Response(JSON.stringify({code:'PT409',message:'workflow_stale'}),{status:409});
 const replies={uat_workflow_command:conflict};mock(t,replies);
 let r=await request('/api/workflows/'+project+'/commands','POST',command);assert.equal(r.status,409);assert.equal((await r.json()).error,'workflow_stale');
 replies.uat_workflow_command=new Response(JSON.stringify({code:'22023',message:'workflow_invalid_plan',details:JSON.stringify([{field:'stages.0.review_due',message:'Review buffer is too short'}])}),{status:400});
 r=await request('/api/workflows/'+project+'/commands','POST',command);assert.equal(r.status,400);assert.deepEqual((await r.json()).details,[{field:'stages.0.review_due',message:'Review buffer is too short'}]);
 replies.uat_workflow_command=new Response(JSON.stringify({code:'42501',message:'workflow_forbidden'}),{status:403});assert.equal((await request('/api/workflows/'+project+'/commands','POST',command)).status,403);
 replies.uat_workflow_command=new Response('private database internals',{status:503});r=await request('/api/workflows/'+project+'/commands','POST',command);assert.equal(r.status,502);assert.doesNotMatch(await r.text(),/private database internals/);
});

test('a rejected project capacity change returns an actionable validation error without an acknowledgement', async t => {
 const details = [{ field: 'project_capacity', message: 'The project has reached its retained history limit.' }];
 const calls = mock(t, {
  uat_workflow_command: Response.json({ code: '22023', message: 'workflow_invalid', details: JSON.stringify(details) }, { status: 400 })
 });
 const response = await request('/api/workflows/' + project + '/commands', 'POST', command);
 assert.equal(response.status, 400);
 const result = await response.json();
 assert.equal(result.error, 'workflow_invalid');
 assert.match(result.message, /ถึงขีดจำกัด/);
 assert.deepEqual(result.details, details);
 assert.equal(result.version, undefined);
 assert.deepEqual(calls.map(c => c.name), ['uat_workflow_command']);
});

test('closeout report uses authorized persisted history, escapes input and re-export has no mutation',async t=>{
 const detail={id:project,title:'Synthetic <script>alert(1)</script>',status:'closed',planner_id:key,version:12,schedule_version:2,config:{timezone:'Asia/Bangkok',cutoff:'23:59',stages:[]},baseline:{starts_on:'2026-11-01',delivery_on:'2026-11-11',stages:[]},plan:{starts_on:'2026-11-01',delivery_on:'2026-11-11',stages:[]},runtime:{stages:[],extensions:[]},history:[{id:key,seq:1,type:'extension_rejected',actor_name:'Synthetic planner',created_at:'2026-11-01T01:00:00Z',detail:{reason:'<img src=x onerror=alert(1)>'}},{id:stage,seq:2,type:'closed',actor_name:'Reviewer',created_at:'2026-11-11T01:00:00Z',detail:{}}],metrics:{extension_pending:0,extension_approved:1,extension_rejected:1,approved_date_changes:2,rework_rounds:1,reviewer_replacements:1,stages:[]},delivered_at:'2026-11-10T01:00:00Z',closed_at:'2026-11-11T01:00:00Z'};
 const replies={uat_workflow_detail:detail},calls=mock(t,replies);
 const first=await request('/api/workflows/'+project+'/report'),second=await request('/api/workflows/'+project+'/report');
 assert.equal(first.status,200);assert.match(first.headers.get('content-type'),/text\/html/);assert.match(first.headers.get('content-disposition'),/attachment/);assert.equal(first.headers.get('cache-control'),'no-store');
 const a=await first.text();assert.equal(a,await second.text());assert.match(a,/Asia\/Bangkok/);assert.match(a,/&lt;script&gt;/);assert.doesNotMatch(a,/<script>|<img src=x/);assert(a.indexOf('extension_rejected')<a.indexOf('closed</'));
 assert.equal(calls.length,2);assert(calls.every(c=>c.name==='uat_workflow_detail'));
 replies.uat_workflow_detail=new Response(JSON.stringify({code:'42501',message:'workflow_forbidden'}),{status:403});assert.equal((await request('/api/workflows/'+project+'/report')).status,403);
});

test('private evidence reserves then uploads without overwrite and attests actual readback bytes with Worker secret only',async t=>{
 const metadata=await meta(),storage='/storage/v1/object/uat-workflow-artifacts/'+metadata.path,storageRead='/storage/v1/object/authenticated/uat-workflow-artifacts/'+metadata.path;
 const calls=mock(t,{uat_workflow_artifact_reserve:metadata,uat_workflow_artifact_read:metadata,uat_workflow_artifact_complete:{...metadata,uploaded:true},[storage]:new Response('{}',{status:200}),[storageRead]:new Response(bytes,{headers:{'content-type':'application/pdf'}})});
 assert.equal((await request('/api/workflows/artifacts','POST',{project_id:project,stage_id:stage,id:artifact,filename:metadata.filename,mime_type:metadata.mime_type,byte_size:metadata.byte_size,sha256_hex:metadata.sha256_hex})).status,200);
 const r=await request('/api/workflows/artifacts/'+artifact,'PUT',bytes,{}, {...baseHeaders,'content-type':'application/pdf'});assert.equal(r.status,200);
 const write=calls.find(c=>c.path===storage);assert.equal(write.options.method,'POST');assert.equal(write.options.headers['x-upsert'],'false');
 const complete=calls.find(c=>c.name==='uat_workflow_artifact_complete');assert.deepEqual(complete.body,{target_artifact:artifact,verified_sha256_hex:metadata.sha256_hex,verified_byte_size:bytes.length});assert.equal(complete.options.headers['x-workflow-storage-key'],env.SETUP_WORKER_KEY);
 assert(calls.filter(c=>c.name!=='uat_workflow_artifact_complete').every(c=>c.options.headers['x-workflow-storage-key']===undefined));
});

test('evidence retry verifies retained bytes and mismatch, sealed stage or unsafe metadata cannot be acknowledged',async t=>{
 const metadata=await meta(),storage='/storage/v1/object/uat-workflow-artifacts/'+metadata.path,storageRead='/storage/v1/object/authenticated/uat-workflow-artifacts/'+metadata.path;
 const replies={uat_workflow_artifact_read:metadata,uat_workflow_artifact_complete:{...metadata,uploaded:true},[storage]:new Response(JSON.stringify({statusCode:'409'}),{status:409}),[storageRead]:storedFile()},calls=mock(t,replies);
 const put=()=>request('/api/workflows/artifacts/'+artifact,'PUT',bytes,{}, {...baseHeaders,'content-type':'application/pdf'});
 assert.equal((await put()).status,200,'lost acknowledgement can retry exact retained bytes');
 const completed=calls.filter(c=>c.name==='uat_workflow_artifact_complete').length;
 replies[storageRead]=storedFile('other bytes');assert.equal((await put()).status,409);assert.equal(calls.filter(c=>c.name==='uat_workflow_artifact_complete').length,completed);
 replies.uat_workflow_artifact_read={...metadata,can_upload:false};assert.equal((await put()).status,403);
 replies.uat_workflow_artifact_read={...metadata,path:'../../other-private-bucket'};assert.equal((await put()).status,502);
});

test('retained evidence with the same bytes and a different media type cannot be attested or downloaded', async t => {
 const metadata = await meta();
 const upload = '/storage/v1/object/uat-workflow-artifacts/' + metadata.path;
 const read = '/storage/v1/object/authenticated/uat-workflow-artifacts/' + metadata.path;
 const replies = {
  uat_workflow_artifact_read: metadata,
  uat_workflow_artifact_complete: { ...metadata, uploaded: true },
  [upload]: new Response(null, { status: 409 }),
  [read]: storedFile(bytes, 'image/png')
 };
 const calls = mock(t, replies);
 const path = '/api/workflows/artifacts/' + artifact;
 const put = () => request(path, 'PUT', bytes, {}, { ...baseHeaders, 'content-type': 'application/pdf' });
 const failed = await put();
 assert.equal(failed.status, 409);
 assert.equal((await failed.json()).error, 'workflow_artifact_mismatch');
 assert.equal(calls.some(c => c.name === 'uat_workflow_artifact_complete'), false);
 replies.uat_workflow_artifact_read = { ...metadata, uploaded: true, can_upload: false };
 assert.equal((await request(path)).status, 409);
 replies.uat_workflow_artifact_read = metadata;
 replies[read] = storedFile(bytes, 'Application/PDF; charset=UTF-8');
 assert.equal((await put()).status, 200);
 assert.equal(calls.filter(c => c.name === 'uat_workflow_artifact_complete').length, 1);
});

test('evidence downloads require scoped metadata and exact private revision bytes, no public sharing',async t=>{
 const metadata=await meta({uploaded:true,can_upload:false}),path='/storage/v1/object/authenticated/uat-workflow-artifacts/'+metadata.path;
 const replies={uat_workflow_artifact_read:metadata,[path]:storedFile()},calls=mock(t,replies);
 let r=await request('/api/workflows/artifacts/'+artifact);assert.equal(r.status,200);assert.deepEqual(new Uint8Array(await r.arrayBuffer()),bytes);assert.match(r.headers.get('content-disposition'),/attachment/);assert.equal(r.headers.get('x-content-type-options'),'nosniff');assert.equal(r.headers.get('cache-control'),'no-store');
 const before=calls.length;replies.uat_workflow_artifact_read=new Response(JSON.stringify({code:'42501',message:'workflow_forbidden'}),{status:403});assert.equal((await request('/api/workflows/artifacts/'+artifact)).status,403);assert.equal(calls.length,before+1);
 replies.uat_workflow_artifact_read=metadata;replies[path]=storedFile('tampered bytes');r=await request('/api/workflows/artifacts/'+artifact);assert.equal(r.status,409);assert.doesNotMatch(await r.text(),/tampered bytes/);
});

test('upload requests reject oversized, wrong type, wrong digest and missing broker credential before completion',async t=>{
 const metadata=await meta();const calls=mock(t,{uat_workflow_artifact_read:metadata});
 assert.equal((await request('/api/workflows/artifacts/'+artifact,'PUT',bytes,{}, {...baseHeaders,'content-type':'text/html'})).status,400);
 assert.equal((await request('/api/workflows/artifacts/'+artifact,'PUT',bytes,{}, {...baseHeaders,'content-type':'application/pdf','content-length':String(21*1024*1024)})).status,413);
 assert.equal((await request('/api/workflows/artifacts/'+artifact,'PUT',new TextEncoder().encode('different'),{}, {...baseHeaders,'content-type':'application/pdf'})).status,400);
 assert.equal((await request('/api/workflows/artifacts/'+artifact,'PUT',bytes,{SETUP_WORKER_KEY:''},{...baseHeaders,'content-type':'application/pdf'})).status,503);
 assert(calls.every(c=>c.name==='uat_workflow_artifact_read'));
});

test('a mutation acknowledgement must identify the project and advance its version', async t => {
 const replies = { uat_workflow_command: null, uat_workflow_settings_save: null };
 mock(t, replies);
 for (const acknowledgement of [null, {}, { id: stage, version: 3 }, { id: project, version: 2 },
  { id: project, version: '3' }, { id: project, version: Number.MAX_SAFE_INTEGER + 1 }]) {
  replies.uat_workflow_command = acknowledgement;
  const response = await request('/api/workflows/' + project + '/commands', 'POST', command);
  assert.equal(response.status, 502);
  assert.equal((await response.json()).error, 'workflow_invalid_response');
 }
 for (const acknowledgement of [null, {}, { version: 1 }, { version: '2' }]) {
  replies.uat_workflow_settings_save = acknowledgement;
  assert.equal((await request('/api/workflows/settings', 'PUT', { version: 1, config: {}, request_id: key })).status, 502);
 }
});

test('legacy duplicate uploads need exact readback and authoritative completion acknowledgement', async t => {
 const metadata = await meta();
 const storage = '/storage/v1/object/uat-workflow-artifacts/' + metadata.path;
 const storageRead = '/storage/v1/object/authenticated/uat-workflow-artifacts/' + metadata.path;
 const replies = {
  uat_workflow_artifact_read: metadata,
  uat_workflow_artifact_complete: { ...metadata, uploaded: true },
  [storage]: Response.json({ statusCode: '409', error: 'Duplicate', message: 'The resource already exists' }, { status: 400 }),
  [storageRead]: storedFile()
 };
 const calls = mock(t, replies);
 const put = () => request('/api/workflows/artifacts/' + artifact, 'PUT', bytes, {}, { ...baseHeaders, 'content-type': 'application/pdf' });
 assert.equal((await put()).status, 200);
 replies.uat_workflow_artifact_complete = { ...metadata, uploaded: false };
 assert.equal((await put()).status, 502);
 const before = calls.length;
 replies[storage] = Response.json({ message: 'Unexpected Storage failure' }, { status: 400 });
 assert.equal((await put()).status, 502);
 assert.deepEqual(calls.slice(before).map(c => c.path), ['/rest/v1/rpc/uat_workflow_artifact_read', storage]);
});

test('report renders each retained revision as text and preserves links, dates and history', async t => {
 const opened = '2026-11-10T18:30:00Z';
 const later = '2026-11-11T18:40:00+00:00';
 const previous = '2026-11-08';
 const current = '2026-11-09';
 const detail = {
  id: project, title: 'Synthetic dates', status: 'closed', config: { timezone: 'Asia/Bangkok' },
  plan: { stages: [{ id: stage, title: 'Plot', work_due: current }] },
  baseline: { stages: [{ id: stage, work_due: previous }] },
  delivered_at: opened, closed_at: later,
  runtime: { stages: [{
   id: stage, approved_revision_id: key, submissions: [{
    id: '10000000-0000-4000-8000-000000000005', revision: 1, baseline_due_on: previous, due_on: previous,
    submitted_at: '2026-11-06T01:00:00Z', body: 'Plot v1 <first>\n2026-11-01T18:30:00Z'
   }, {
    id: key, revision: 2, baseline_due_on: previous, due_on: current, submitted_at: opened,
    body: 'Plot v2 <script>alert(1)</script> & revised',
    artifact_ids: [artifact, '<script>'], link: 'https://external.example/latest'
   }]
  }], extensions: [{ stage_id: stage, requested_at: '2026-11-10T18:31:00Z', decided_at: '2026-11-10T18:32:00Z' }] },
  history: [
   { seq: 20, type: 'extension_approved', created_at: opened, detail: { old_delivery_on: previous, new_delivery_on: current } },
   { seq: 19, type: 'blocker', actor_name: 'Synthetic owner', created_at: opened, detail: {
    reason: 'Documented & visible', stage_event: { available_at: '2026-11-10T18:33:00+00:00' }
   } }
  ],
  metrics: { extension_approved: 1, extension_rejected: 2, approved_date_changes: 3, stages: [{
   stage_id: stage, available_at: '2026-11-10T18:34:00Z', submitted_at: '2026-11-10T18:35:00Z', handoff_at: '2026-11-10T18:36:00Z'
  }] }
 };
 mock(t, { uat_workflow_detail: detail });
 const result = await request('/api/workflows/' + project + '/report');
 const html = await result.text();
 assert.equal(result.status, 200);
 assert.match(html, /ส่งมอบจริง<\/dt><dd>11 พ\.ย\. 2569 01:30<\/dd>/);
 assert.match(html, /ปิดโครงการ<\/dt><dd>12 พ\.ย\. 2569 01:40<\/dd>/);
 assert.match(html, /<td>19<\/td><td>11 พ\.ย\. 2569 01:30<\/td>/);
 for (const minute of ['31','32','33','34','35','36']) assert(html.includes('11 พ.ย. 2569 01:' + minute));
 assert.doesNotMatch(html, /2026-11-1[01]T18:/);
 assert.match(html, /วันส่งมอบ<\/td><td>2026-11-08<\/td><td>2026-11-09<\/td>/);
 assert.match(html, /Documented &amp; visible/);
 const firstBody = 'Plot v1 &lt;first&gt;\n2026-11-01T18:30:00Z';
 const secondBody = 'Plot v2 &lt;script&gt;alert(1)&lt;/script&gt; &amp; revised';
 assert(html.includes(firstBody));
 assert(html.includes(secondBody));
 assert(html.indexOf(firstBody) < html.indexOf(secondBody));
 assert(html.indexOf('<td>blocker</td>') < html.indexOf('<td>extension_approved</td>'));
 assert(html.includes('href="' + origin + '/workflows.html?project=' + project + '&amp;artifact=' + artifact + '"'));
 assert.doesNotMatch(html, /href="https:\/\/external.example|<script>/);
});

test('closeout evidence links send LAN video to its exact authorized Review and retain document links', async t => {
 const video='10000000-0000-4000-8000-000000000006';
 const unrelated='10000000-0000-4000-8000-000000000007';
 const detail={
  id:project,title:'Report <unsafe>',status:'closed',config:{timezone:'Asia/Bangkok'},
  plan:{stages:[{id:stage,title:'Video <script>'}]},
  runtime:{stages:[{id:stage,approved_revision_id:key,submissions:[
   {id:key,revision:1,artifact_ids:[artifact,video],review_artifact_id:video}
  ]}]},
  history:[
   {seq:1,type:'submitted',detail:{stage_id:stage,revision_id:key,artifact_ids:[artifact,video]}},
   {seq:2,type:'submitted',detail:{stage_id:stage,revision_id:unrelated,artifact_ids:[unrelated,video]}}
  ],
 };
 const route='/api/workflows/'+project+'/report';
 const handlers={uat_workflow_detail:detail};
 const calls=mock(t,handlers);
 const response=await request(route);
 assert.equal(response.status,200);
 const html=await response.text();
 const reviewLink=origin+'/review.html?project='+project+'&amp;stage='+stage+'&amp;submission='+key+'&amp;artifact='+video;
 assert.equal(html.split('href="'+reviewLink+'">เปิด Review วิดีโอ').length-1,2);
 assert(html.includes('href="'+origin+'/workflows.html?project='+project+'&amp;artifact='+artifact+'"'));
 assert(!html.includes('/workflows.html?project='+project+'&amp;artifact='+video));
 assert(!html.includes('&amp;artifact='+unrelated));
 assert.match(html,/Report &lt;unsafe&gt;/);
 assert.doesNotMatch(html,/<script>/);
 assert.equal((await request(route,'GET',undefined,{},{})).status,401);
 handlers.uat_workflow_detail=new Response(JSON.stringify({code:'42501',message:'workflow_forbidden'}),{status:403});
 assert.equal((await request(route)).status,403);
 handlers.uat_review_resolve=new Response(JSON.stringify({code:'42501',message:'review_forbidden'}),{status:403});
 const reviewRoute='/api/review/resolve?project='+project+'&stage='+stage+'&submission='+key+'&artifact='+video;
 assert.equal((await request(reviewRoute,'GET',undefined,{},{})).status,401);
 assert.equal((await request(reviewRoute)).status,403);
 assert.deepEqual(calls.map(call=>call.name),['uat_workflow_detail','uat_workflow_detail','uat_review_resolve']);
});

test('a stalled database acknowledgement hits a deadline and returns a retryable failure', async t => {
 const deadlines = [];
 const timeout = AbortSignal.timeout.bind(AbortSignal);
 t.mock.method(AbortSignal, 'timeout', milliseconds => {
  deadlines.push(milliseconds);
  return timeout(5);
 });
 mock(t, {
  uat_workflow_command: async (_body, options) => {
   assert.ok(options.signal instanceof AbortSignal);
   return new Promise((resolve, reject) => {
    if (options.signal.aborted) reject(options.signal.reason);
    else {
     const keepAlive = setTimeout(() => reject(new Error('Test deadline did not abort')), 1000);
     options.signal.addEventListener('abort', () => {
      clearTimeout(keepAlive);
      reject(options.signal.reason);
     }, { once: true });
    }
   });
  }
 });
 const response = await request('/api/workflows/' + project + '/commands', 'POST', command);
 assert.equal(response.status, 502);
 assert.equal((await response.json()).error, 'workflow_unavailable');
 assert.deepEqual(deadlines, [20000]);
});

test('oversized database responses fail safely even without a supplied length', async t => {
 mock(t, {
  uat_workflow_detail: () => Response.json({ id: project, data: 'x'.repeat(8 * 1024 * 1024) })
 });
 const response = await request('/api/workflows/' + project);
 assert.equal(response.status, 502);
 assert.equal((await response.json()).error, 'workflow_invalid_response');
});
