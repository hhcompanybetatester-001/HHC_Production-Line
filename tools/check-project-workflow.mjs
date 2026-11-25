import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {randomUUID,createHash} from 'node:crypto';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve,extname,sep} from 'node:path';
import {createRequire} from 'node:module';
import {mock} from 'node:test';
import {createWorkflowFixture,users,configuration,setupKey} from '../tests/helpers/project-workflow-fixture.mjs';
import worker from '../worker.mjs';

const evidence=resolve('.wrangler/project-workflow');await mkdir(evidence,{recursive:true});
const fixture=await createWorkflowFixture();
const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const report={mode:'Local real Worker/UI with synthetic PGlite RPCs and private Storage adapter',checks:[],errors:[],httpErrors:[],limitations:['Synthetic session cookies replace GoTrue sign-in in this local fixture; actual account login is tested separately on UAT.','Storage bytes are retained by an in-memory adapter whose insert/read authorization uses the actual SQL Storage policies. Real Supabase Storage is tested separately on UAT.','Time is advanced in controlled Node/browser clocks, not a two-hour wall-clock wait.','PGlite serializes transactions; hosted independent-backend contention is tested separately on UAT.']};
const nativeFetch=globalThis.fetch;
const store=new Map(),contexts=[];
let browser,origin;
const bucket='uat-workflow-artifacts';
const token=user=>'fixture-'+user;
const actor=options=>Object.values(users).find(user=>options.headers?.authorization==='Bearer '+token(user));
function sqlFailure(error){const status=['PT409','40001','23505'].includes(error.code)?409:error.code==='42501'?403:error.code==='PT401'?401:error.code==='PT404'?404:400;return Response.json({code:error.code,message:error.message,details:error.detail},{status});}
globalThis.fetch=async(input,options={})=>{
 const url=new URL(input);
 if(url.hostname!=='workflow-db.test')return nativeFetch(input,options);
 const user=actor(options);if(!user)return Response.json({code:'PT401',message:'sign_in_required'},{status:401});
 try{
  if(url.pathname.startsWith('/rest/v1/rpc/')){
   const name=url.pathname.split('/').at(-1),body=JSON.parse(options.body||'{}');
   assert(/^uat_[a-z_]+$/.test(name));assert(Object.keys(body).every(k=>/^[a-z_][a-z0-9_]*$/.test(k)));
   const value=await fixture.as(user,async tx=>{
    await tx.query("select set_config('request.headers',$1,true)",[JSON.stringify(options.headers)]);
    const keys=Object.keys(body),values=Object.values(body);
    return (await tx.query('select public.'+name+'('+keys.map((k,i)=>k+'=> $'+(i+1)).join(',')+') as value',values)).rows[0].value;
   });return Response.json(value);
  }
  const read='/storage/v1/object/authenticated/'+bucket+'/',write='/storage/v1/object/'+bucket+'/';
  const key=url.pathname.startsWith(read)?url.pathname.slice(read.length):url.pathname.startsWith(write)?url.pathname.slice(write.length):null;
  if(key===null)return Response.json({code:'PT404'},{status:404});
  if(options.method==='POST'){
   if(store.has(key))return Response.json({statusCode:'409'},{status:409});
   await fixture.as(user,tx=>tx.query('insert into storage.objects(bucket_id,name) values($1,$2)',[bucket,key]));
   const bytes=options.body instanceof Uint8Array?options.body:new Uint8Array(await new Response(options.body).arrayBuffer());
   store.set(key,{bytes:bytes.slice(),type:options.headers['content-type']});return Response.json({Key:bucket+'/'+key});
  }
  const rows=await fixture.as(user,tx=>tx.query('select name from storage.objects where bucket_id=$1 and name=$2',[bucket,key]));
  if(!rows.rows.length||!store.has(key))return Response.json({code:'42501'},{status:403});
  const item=store.get(key);return new Response(item.bytes,{headers:{'content-type':item.type}});
 }catch(error){report.httpErrors.push({path:url.pathname,code:error.code,message:error.message,details:error.detail});return sqlFailure(error);}
};
const publicRoot=resolve('public');
const env={APP_ENV:'UAT',APP_MODULES:'planner',SUPABASE_URL:'http://workflow-db.test',SUPABASE_PUBLISHABLE_KEY:'synthetic-publishable',SETUP_WORKER_KEY:setupKey,
 ASSETS:{fetch:async request=>{
  const path=new URL(request.url).pathname==='/'?'/index.html':new URL(request.url).pathname;
  const file=resolve(publicRoot,'.'+path);if(!file.startsWith(publicRoot+sep))return new Response(null,{status:404});
  try{return new Response(await readFile(file),{headers:{'content-type':({'.html':'text/html; charset=utf-8','.js':'application/javascript','.css':'text/css','.ico':'image/x-icon','.png':'image/png'})[extname(file)]||'application/octet-stream'}});}catch{return new Response(null,{status:404});}
 }} };
const server=createServer(async(req,res)=>{
 try{const parts=[];for await(const chunk of req)parts.push(chunk);const init={method:req.method,headers:req.headers};if(!['GET','HEAD'].includes(req.method))init.body=Buffer.concat(parts);
  const response=await worker.fetch(new Request(origin+req.url,init),env);res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));
 }catch(error){report.errors.push('bridge '+error.message);res.writeHead(500);res.end('bridge failure');}
});
await new Promise(ok=>server.listen(0,'127.0.0.1',ok));origin='http://127.0.0.1:'+server.address().port;
const startClock=Date.parse('2026-11-24T10:00:00+07:00');mock.timers.enable({apis:['Date'],now:startClock});
const snapshots={};
const ctxFor=async name=>{const ctx=await browser.newContext({baseURL:origin,viewport:{width:1440,height:1000},timezoneId:'Asia/Bangkok',extraHTTPHeaders:{origin}});ctx.setDefaultTimeout(15000);ctx.setDefaultNavigationTimeout(20000);await ctx.addCookies([{name:'hamhang_dev_session',value:token(users[name]),url:origin,httpOnly:true,sameSite:'Strict'}]);contexts.push(ctx);return ctx;};
const call=async(ctx,path,method='GET',data,expected=200)=>{const response=await ctx.request.fetch(origin+path,{method,...(data===undefined?{}:{data})});const result=await response.json();assert.equal(response.status(),expected,path+' '+JSON.stringify(result));return result;};
const command=(ctx,p,action,payload={},request_id=randomUUID(),expected=200)=>call(ctx,'/api/workflows/'+p.id+'/commands','POST',{version:p.version,action,payload,request_id},expected);
const detail=(ctx,p)=>call(ctx,'/api/workflows/'+p.id);
const active=p=>p.runtime.stages[p.runtime.current_index];
const vote=(p,index,decision='approve',reason='')=>{const s=active(p),r=s.rounds.at(-1);return {stage_id:s.id,round_id:r.id,slot_id:r.slots[index].id,decision,reason};};
const check=async(name,fn)=>{const values=await fn();report.checks.push({name,pass:true,...values});console.log('PASS '+name);};
const projectPage=async(ctx,p)=>{const page=await ctx.newPage();page.on('pageerror',e=>report.errors.push(e.message));await page.clock.install({time:new Date(startClock)});await page.goto(origin+'/workflows.html?project='+p.id);await page.locator('#wf-heading').waitFor();await page.locator('#wf-content:not([aria-busy="true"])').waitFor();return page;};
const dialogSave=async page=>{await page.locator('#wf-dialog-save').click();await page.locator('#wf-dialog').waitFor({state:'hidden'});};
try{
 browser=await chromium.launch({headless:true,channel:process.env.PLAYWRIGHT_CHANNEL || undefined});
 const planner=await ctxFor('planner'),author=await ctxFor('author'),reviewA=await ctxFor('reviewA'),reviewB=await ctxFor('reviewB'),backup=await ctxFor('backup'),successor=await ctxFor('successor'),outsider=await ctxFor('outsider'),admin=await ctxFor('admin');
 let p;const config=configuration();config.title='QA local workflow complete';config.starts_on='2026-11-24';config.delivery_on='2026-12-04';config.stages[0].submission_kind='text';config.stages[1].submission_kind='file';config.stages[2].assignee_id=users.editor ?? users.author;
 await check('No-code templates: Admin authors and publishes; scoped Planner binds roles, opens, saves and starts a copy',async()=>{
  const rootPage=await admin.newPage();rootPage.on('pageerror',e=>report.errors.push(e.message));
  await rootPage.goto(origin+'/planner.html?tab=w');
  await rootPage.locator('#wft-planner-entry').click();
  await rootPage.locator('[data-wft="new"]').click();
  const set = (path, value)=>rootPage.locator('[data-path="'+path+'"]').fill(value);
  await set('name','Synthetic reusable workflow');
  await set('job_type','Synthetic Hero');
  await set('stages.0.title','Plot');
  await set('stages.0.brief','Create draft');
  await set('stages.0.deliverable','Approved Plot');
  await rootPage.locator('[data-mode="stages.0.assignee"]').selectOption('role');
  await set('stages.0.assignee.role','Author');
  await rootPage.locator('[data-mode="stages.0.reviewers.0.reviewer"]').selectOption('role');
  await set('stages.0.reviewers.0.reviewer.role','Lead');
  await rootPage.locator('[data-wft="add"]').click();
  await set('stages.1.title','Edit');
  await set('stages.1.brief','Edit the reviewed Plot');
  await set('stages.1.deliverable','Draft cut');
  await rootPage.locator('[data-mode="stages.1.assignee"]').selectOption('person');
  await rootPage.locator('[data-path="stages.1.assignee.person_id"]').selectOption(users.successor);
  await rootPage.locator('[data-mode="stages.1.reviewers.0.reviewer"]').selectOption('role');
  await set('stages.1.reviewers.0.reviewer.role','Lead');
  await rootPage.locator('#wft-edit button[type="submit"]').click();
  await rootPage.locator('[data-wft="publish"]').click();
  await rootPage.locator('[data-wft="pick"]').waitFor();
  const page=await planner.newPage(); page.on('pageerror',e=>report.errors.push(e.message));
  await page.goto(origin+'/workflows.html');
  await page.locator('a[href="/workflows-templates.html"]').click();
  await page.locator('[data-wft="pick"]').click();
  assert.equal(await page.locator('[data-wft="new"]').count(),0);
  await page.setViewportSize({width:390,height:844});
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2));
  await page.locator('[name="Author"]').selectOption(users.author);
  await page.locator('[name="Lead"]').selectOption(users.reviewA);
  await page.locator('#wft-apply button[type="submit"]').click();
  await page.waitForURL(/templateCopy=/);
  const form=page.locator('#wf-draft');
  await form.waitFor();
  assert.equal(await form.locator('[data-path="title"]').inputValue(),'Synthetic reusable workflow');
  assert.equal(await form.locator('[data-path="stages.0.assignee_id"]').inputValue(),users.author);
  await form.locator('[data-path="brief"]').fill('Synthetic template smoke');
  await form.locator('[data-path="starts_on"]').fill('2026-11-24');
  await form.locator('[data-path="delivery_on"]').fill('2026-12-04');
  await form.locator('button[type="submit"]').click();
  await page.waitForURL(/project=/);
  await page.locator('#wf-start').click();
  await dialogSave(page);
  const id=new URL(page.url()).searchParams.get('project');
  const started=await detail(planner,{id});
  assert.equal(started.status,'active');
  assert.equal(started.config.template_source.release,1);
  assert.equal((await call(author,'/api/workflows')).tasks.filter(t=>t.project_id===id).length,1);
  await call(author,'/api/workflows/templates','GET',undefined,403);
  return {templateRelease:1,firstWorkCount:1,viewport:390};
 });
 await check('No-code dependency wiring and parallel My Tasks open the right approved Plot',async()=>{
  const cfg=configuration();cfg.title='Synthetic graphic and filming';cfg.starts_on='2026-11-24';cfg.delivery_on='2026-12-18';
  const [plot,shoot,edit]=cfg.stages;
  const graphic={...shoot,title:'Graphic',assignee_id:users.backup,id:randomUUID(),reviewers:[{...shoot.reviewers[0],id:randomUUID()}]};
  cfg.stages=[plot,shoot,graphic,edit];cfg.stages[1].title='Shoot';cfg.stages[3].title='Editor';cfg.stages[3].assignee_id=users.author;
  const id=randomUUID();
  let p2=await call(planner,'/api/workflows/'+id+'/commands','POST',{version:0,action:'create',payload:{config:cfg},request_id:randomUUID()});
  const draftPage=await projectPage(planner,p2);
  await draftPage.locator('#wf-graph-mode').check();
  const change=(dest,dep)=>draftPage.locator('input[data-graph-stage="'+dest.id+'"][data-graph-prior="'+dep.id+'"]');
  await change(graphic,shoot).uncheck();await change(graphic,plot).check();
  await change(edit,graphic).uncheck();await change(edit,shoot).check();
  const stored=draftPage.waitForResponse(r=>r.url().endsWith('/commands')&&r.request().method()==='POST');
  await draftPage.locator('#wf-draft button[type="submit"]').click();assert.equal((await stored).status(),200);
  p2=await detail(planner,p2);assert.deepEqual(p2.config.stages[2].depends_on,[plot.id]);
  p2=await command(planner,p2,'start');
  p2=await command(author,p2,'submit',{stage_id:plot.id,body:'QA reviewed Plot for two teams',artifact_ids:[]});
  p2=await command(reviewA,p2,'decide',vote(p2,0));p2=await command(reviewB,p2,'decide',vote(p2,1));
  for (const [context,stage] of [[successor,shoot],[backup,graphic]]) {
    const home=await context.newPage();await home.goto(origin+'/');
    await home.locator('button[data-inline-project="'+id+'"][data-inline-stage="'+stage.id+'"]').click();
    const panel=home.locator('section[aria-label="ทำงานจาก My Tasks"]');
    await panel.getByText('QA reviewed Plot for two teams',{exact:true}).waitFor();
    await home.screenshot({path:resolve(evidence,'single-line-parallel-'+stage.title+'.png'),fullPage:true});
  }
  assert.equal(p2.history.filter(x=>x.type==='handoff').length,2);
  return {assignedParallel:2};
 });
 await check('Real scoped RPCs, unchanged legacy data and Admin-only scheduling defaults',async()=>{
  snapshots.legacy=(await fixture.db.query('select version,state from public.uat_planner')).rows;
  const context=await call(planner,'/api/workflows/context');assert.equal(context.can_create,true);assert.equal(context.can_settings,false);assert.equal(context.defaults.cutoff,'23:59');
  const denied=await call(author,'/api/workflows/'+randomUUID()+'/commands','POST',{version:0,action:'create',payload:{config},request_id:randomUUID()},403);assert(denied.error);
  const id=randomUUID();p=await call(planner,'/api/workflows/'+id+'/commands','POST',{version:0,action:'create',payload:{config},request_id:randomUUID()});
  await call(outsider,'/api/workflows/'+p.id,'GET',undefined,403);
  return {version:p.version};
 });
 await check('Planner editor preview, manual override validation and immutable activation',async()=>{
  const page=await projectPage(planner,p);snapshots.plannerPage=page;
  await page.locator('[data-wf="preview"]').click();await page.locator('#wf-preview').getByText(/26|27/).first().waitFor();
  const brief=page.locator('[data-path="stages.0.brief"]');await brief.fill('Plot brief preserved across invalid plan');
  await page.locator('[data-path="stages.0.work_due"]').fill('2026-11-23');await page.locator('[data-wf="preview"]').click();
  assert.equal(await brief.inputValue(),'Plot brief preserved across invalid plan');
  await page.locator('[data-wf="reset-date"]').first().click();await page.locator('[data-wf="preview"]').click();
  const saved=page.waitForResponse(r=>r.url().endsWith('/commands')&&r.request().method()==='POST');await page.locator('#wf-draft button[type="submit"]').click();assert.equal((await saved).status(),200);
  p=await detail(planner,p);assert.equal(p.status,'draft');
  await page.locator('#wf-start').click();await dialogSave(page);p=await detail(planner,p);assert.equal(p.status,'active');
  assert.equal(await page.locator('#wf-draft').count(),0);assert.equal((await call(author,'/api/workflows')).tasks.filter(t=>t.project_id===p.id).length,1);
 });
 const fileV1=new TextEncoder().encode('Immutable Plot snapshot v1');const fileV2=new TextEncoder().encode('Immutable Plot snapshot v2 approved');
 const upload=async(ctx,data,name)=>{const id=randomUUID(),sha256_hex=createHash('sha256').update(data).digest('hex');const m=await call(ctx,'/api/workflows/artifacts','POST',{project_id:p.id,stage_id:active(p).id,id,filename:name,mime_type:'text/plain',byte_size:data.length,sha256_hex});
  const r=await ctx.request.put(origin+'/api/workflows/artifacts/'+id,{data:Buffer.from(data),headers:{origin,'content-type':'text/plain'}});assert.equal(r.status(),200,await r.text());return m;};
 let v1,v2;
 await check('Contributor uploads verified immutable evidence and submits from My Task',async()=>{
  const home=await author.newPage();await home.goto(origin+'/');await home.locator('#workflow-inbox-items a[href*="'+p.id+'"]').first().waitFor();
  await home.locator('button[data-inline-project="'+p.id+'"]').first().click();
    const inline=home.locator('section[aria-label="ทำงานจาก My Tasks"]');
    await inline.locator('textarea').fill('Plot revision one');
    await inline.getByRole('button',{name:'บันทึกร่าง Plot'}).click();
    await inline.getByText(/บันทึกร่างแล้ว/).waitFor();
    await home.reload();
    await home.locator('button[data-inline-project="'+p.id+'"]').first().click();
    assert.equal(await inline.locator('textarea').inputValue(),'Plot revision one');
    assert.equal(await inline.locator('input[type=url]').inputValue(),'');
    await inline.locator('input[type=file]').setInputFiles({name:'plot-v1.txt',mimeType:'text/plain',buffer:Buffer.from(fileV1)});
    await inline.locator('button[type=submit]').click();
    await inline.getByText('ส่งงานแล้ว',{exact:true}).waitFor();
    assert.equal(new URL(home.url()).pathname,'/');
    await home.screenshot({path:resolve(evidence,'single-line-plot-submit.png'),fullPage:true});
    p=await detail(planner,p);assert.equal(active(p).status,'review');v1=active(p).submissions.at(-1);assert.equal(v1.artifact_ids.length,1);
  assert.equal((await call(successor,'/api/workflows')).tasks.filter(t=>t.project_id===p.id).length,0);
 });
 await check('Joint review waits, pending reviewer replacement revokes stale action, rejection returns one same task',async()=>{
  const page=await projectPage(reviewA,p);await page.locator('[data-wf="open-approve"]').first().click();await dialogSave(page);p=await detail(planner,p);assert.equal(active(p).status,'review');
  const stale=vote(p,1);const owner=snapshots.plannerPage;await owner.reload();await owner.locator('[data-wf="open-replace"]').first().click();await owner.locator('[name="substitute"]').selectOption(users.backup);await owner.locator('[name="reason"]').fill('Pending reviewer unavailable');await dialogSave(owner);p=await detail(planner,p);
  await command(reviewB,p,'decide',stale,randomUUID(),403);
  const current=await projectPage(backup,p);await current.locator('[data-wf="open-return"]').first().click();await current.locator('[name="reason"]').fill('Add a stronger opening');await dialogSave(current);p=await detail(planner,p);assert.equal(active(p).status,'assigned');
  assert.equal((await call(author,'/api/workflows')).tasks.filter(t=>t.project_id===p.id).length,1);assert.equal((await call(successor,'/api/workflows')).tasks.filter(t=>t.project_id===p.id).length,0);
 });
 await check('Resubmission uses a fresh round and exact retained v2, last approval hands off once',async()=>{
  const metadata=await upload(author,fileV2,'plot-v2.txt');v2=metadata;
  p=await command(author,p,'submit',{stage_id:active(p).id,body:'Plot revision two',link:'https://example.test/source-v2',artifact_ids:[metadata.id]});
  await command(reviewA,p,'decide',{stage_id:active(p).id,round_id:active(p).rounds[0].id,slot_id:active(p).rounds[0].slots[0].id,decision:'approve'},randomUUID(),409);
  p=await command(reviewA,p,'decide',vote(p,0));p=await command(planner,p,'replace_reviewer',{stage_id:active(p).id,round_id:active(p).rounds.at(-1).id,slot_id:active(p).rounds.at(-1).slots[1].id,substitute_id:users.backup,reason:'Reviewer still unavailable'});
  const before=p,key=randomUUID();p=await command(backup,before,'decide',vote(before,1),key);
  const count=p.history.length;await command(backup,before,'decide',vote(before,1),key);p=await detail(planner,p);assert.equal(p.history.length,count);assert.equal(p.runtime.current_index,1);
  assert.equal((await call(successor,'/api/workflows')).tasks.filter(t=>t.project_id===p.id).length,1);
  for(const [id,bytes]of [[v1.artifact_ids[0],fileV1],[v2.id,fileV2]]){const r=await successor.request.get(origin+'/api/workflows/artifacts/'+id);assert.equal(r.status(),200);assert.deepEqual(await r.body(),Buffer.from(bytes));}
  await call(outsider,'/api/workflows/artifacts/'+v2.id,'GET',undefined,403);
 });
 await check('Non-Plot extension requests retain dates; reject, conflict and explicit downstream/final approval have distinct history',async()=>{
  const stage=active(p).id,old=p.plan.stages[1].work_due;
  p=await command(successor,p,'blocker',{stage_id:stage,reason:'External location unavailable'});
  p=await command(successor,p,'request_extension',{stage_id:stage,proposed_due_on:'2026-12-02',reason:'Location access moved'});assert.equal(p.plan.stages[1].work_due,old);
  p=await command(planner,p,'decide_extension',{extension_id:p.runtime.extensions.at(-1).id,decision:'reject',reason:'Original location still available',expected_schedule_version:p.schedule_version,changes:[]});assert.equal(p.plan.stages[1].work_due,old);
  p=await command(successor,p,'request_extension',{stage_id:stage,proposed_due_on:'2026-12-02',reason:'Confirmed revised availability'});
  const request={extension_id:p.runtime.extensions.at(-1).id,decision:'approve',reason:'Reviewed explicit downstream dates',expected_schedule_version:p.schedule_version,changes:[{stage_id:stage,work_due:'2026-12-02',review_due:'2026-12-03'},{stage_id:p.plan.stages[2].id,work_due:'2026-12-04',review_due:'2026-12-05'}]};
  await command(planner,p,'decide_extension',request,randomUUID(),400);
  p=await command(planner,p,'decide_extension',{...request,delivery_on:'2026-12-05',confirm_final_change:true});assert.equal(p.baseline.delivery_on,'2026-12-04');assert.equal(p.plan.delivery_on,'2026-12-05');
  assert.equal(p.metrics.extension_approved,1);assert.equal(p.metrics.extension_rejected,1);assert.equal(p.metrics.approved_date_changes,4);
 });
 await check('Reload, fresh context and controlled two-hour wait preserve state and current assignment',async()=>{
  const snapshot=structuredClone(p),page=await projectPage(successor,p);await page.clock.fastForward(7200000);mock.timers.tick(7200000);await page.reload();await page.locator('#wf-content:not([aria-busy="true"])').waitFor();
  assert.equal((await detail(successor,p)).version,p.version);assert.deepEqual((await detail(successor,p)).runtime,snapshot.runtime);
  const fresh=await ctxFor('successor');assert.deepEqual((await detail(fresh,p)).runtime,snapshot.runtime);
  await page.setViewportSize({width:390,height:844});assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2));
  await page.screenshot({path:resolve(evidence,'local-contributor-mobile.png'),fullPage:true});
 });
 await check('Current approved dates reach successor and final accepted revision closes exactly once',async()=>{
  const editorUser = users.editor ? await ctxFor('editor') : author;
  const home=await successor.newPage();home.on('pageerror',e=>report.errors.push(e.message));
  await home.goto(origin+'/'); await home.locator('button[data-inline-project="'+p.id+'"]').first().click();
  const inline=home.locator('section[aria-label="ทำงานจาก My Tasks"]');
  await inline.getByText('Plot revision two',{exact:true}).waitFor();
  const clip1=process.env.SL_QA_CLIP_A?await readFile(process.env.SL_QA_CLIP_A):Buffer.alloc(192*1024,11);
  const clip2=process.env.SL_QA_CLIP_B?await readFile(process.env.SL_QA_CLIP_B):Buffer.alloc(8*1024*1024,29);
  let puts=0;
  await home.route('**/api/workflows/artifacts/*',async route=>{
    if(route.request().method()==='PUT' && ++puts===2){await route.abort('connectionreset');return;}
    await route.continue();
  });
  await inline.locator('input[type=file]').setInputFiles([{name:'clip-a.mp4',mimeType:'video/mp4',buffer:clip1},
    {name:'clip-b.mp4',mimeType:'video/mp4',buffer:clip2}]);
  await inline.locator('button[type=submit]').click();
  await inline.getByText('clip-b.mp4 · อัปโหลดไม่สำเร็จ',{exact:true}).waitFor();
  await inline.getByText('clip-a.mp4 · ไฟล์พร้อมส่ง',{exact:true}).waitFor();
  assert.equal((await call(editorUser,'/api/workflows')).tasks.filter(t=>t.project_id===p.id).length,0);
  assert.equal(active(await detail(planner,p)).status,'assigned');
  await home.screenshot({path:resolve(evidence,'single-line-footage-retry.png'),fullPage:true});
  await inline.locator('button[type=submit]').click();
  await inline.getByText('ส่งงานแล้ว',{exact:true}).waitFor();
  assert.equal(puts,3);p=await detail(planner,p);assert.equal(active(p).status,'review');
  assert.equal((await call(editorUser,'/api/workflows')).tasks.filter(t=>t.project_id===p.id).length,0);
  const review=await reviewA.newPage();await review.goto(origin+'/');
  await review.locator('button[data-inline-project="'+p.id+'"]').first().click();
  const reviewInline=review.locator('section[aria-label="ทำงานจาก My Tasks"]');
  await reviewInline.getByRole('button',{name:'อนุมัติฉบับนี้'}).click();
  await reviewInline.getByText('บันทึกผลตรวจแล้ว',{exact:true}).waitFor();
  p=await detail(planner,p);assert.equal(active(p).status,'assigned');
  const editorPage=await editorUser.newPage();await editorPage.goto(origin+'/');
  await editorPage.locator('button[data-inline-project="'+p.id+'"]').first().click();
  const editorInline=editorPage.locator('section[aria-label="ทำงานจาก My Tasks"]');
  await editorInline.getByText('Plot revision two',{exact:true}).waitFor();
  const ids=p.runtime.stages[1].submissions.at(-1).artifact_ids;
  for(const [id,blob] of [[ids[0],clip1],[ids[1],clip2]]){
    await editorInline.locator('a[href="/api/workflows/artifacts/'+id+'"]').waitFor();
    const res=await editorUser.request.get(origin+'/api/workflows/artifacts/'+id);assert.equal(res.status(),200);assert.deepEqual(await res.body(),blob);
    await call(outsider,'/api/workflows/artifacts/'+id,'GET',undefined,403);
  }
  await editorPage.screenshot({path:resolve(evidence,'single-line-editor-inputs.png'),fullPage:true});
  report.singleLineFootage={sizes_bytes:[clip1.length,clip2.length],sha256:[clip1,clip2].map(x=>createHash('sha256').update(x).digest('hex')),video_fixtures:!!(process.env.SL_QA_CLIP_A&&process.env.SL_QA_CLIP_B),upload_attempts:puts,scope:'Synthetic local UAT only',replacement_retry:true};
  assert.equal(p.runtime.current_index,2);assert.equal((await call(editorUser,'/api/workflows')).tasks.find(t=>t.project_id===p.id).due_on,'2026-12-04');
  p=await command(editorUser,p,'submit',{stage_id:active(p).id,body:'Final edit v1',artifact_ids:[]});p=await command(reviewA,p,'decide',vote(p,0,'return','Fix final caption'));
  p=await command(editorUser,p,'submit',{stage_id:active(p).id,body:'Final edit v2 corrected',artifact_ids:[]});const submitted=active(p).submissions.at(-1).submitted_at;mock.timers.tick(3600000);
  const previous=p,key=randomUUID();p=await command(reviewA,p,'decide',vote(p,0),key);
  assert.equal(p.status,'closed');assert.equal(p.delivered_at,submitted);assert.notEqual(p.closed_at,p.delivered_at);assert.equal((await call(successor,'/api/workflows')).tasks.filter(t=>t.project_id===p.id).length,0);
  const history=p.history.length;await command(reviewA,previous,'decide',vote(previous,0),key);p=await detail(planner,p);assert.equal(p.history.length,history);
 });
 await check('Owner history/export matches stored timeline and repeat export leaves all data unchanged',async()=>{
  const page=snapshots.plannerPage;await page.reload();await page.locator('#wf-history').waitFor();await page.screenshot({path:resolve(evidence,'local-owner-closeout.png'),fullPage:true});
  const first=await planner.request.get(origin+'/api/workflows/'+p.id+'/report'),second=await planner.request.get(origin+'/api/workflows/'+p.id+'/report');assert.equal(first.status(),200);assert.equal(await first.text(),await second.text());
  const html=await first.text();for(const reason of ['Location access moved','Original location still available','Reviewed explicit downstream dates','Fix final caption'])assert(html.includes(reason));
  const reportFile=resolve(evidence,'local-closeout-report.html');await writeFile(reportFile,html);assert.deepEqual((await detail(planner,p)).history,p.history);
  const savedReport=await successor.newPage();await savedReport.goto(new URL('file:///'+reportFile.replaceAll('\\','/')).href);
  const landing=await savedReport.locator('a[href*="artifact='+v2.id+'"]').first().getAttribute('href');await savedReport.goto(landing);const selectedFile=savedReport.getByRole('link',{name:'ดาวน์โหลดหลักฐานรุ่นที่เลือก',exact:true});await selectedFile.waitFor();
  assert((await selectedFile.getAttribute('href')).endsWith('/api/workflows/artifacts/'+v2.id));
  const downloading=savedReport.waitForEvent('download');await selectedFile.click();const download=await downloading;const downloadFile=resolve(evidence,'local-report-evidence-v2.txt');await download.saveAs(downloadFile);assert.deepEqual(await readFile(downloadFile),Buffer.from(fileV2));
  await call(outsider,'/api/workflows/'+p.id+'/report','GET',undefined,403);
  assert.deepEqual((await fixture.db.query('select version,state from public.uat_planner')).rows,snapshots.legacy);
  assert.deepEqual(report.errors,[]);return {events:p.history.length,metrics:p.metrics};
 });
 report.pass=true;
}catch(error){report.pass=false;report.failure=error.stack;console.error(error.stack);process.exitCode=1;report.pages=[];for(const context of contexts)for(const page of context.pages()){report.pages.push({url:page.url(),...await page.evaluate(()=>({feedback:document.getElementById('wf-feedback')?.textContent||'',dialog:document.getElementById('wf-dialog-feedback')?.textContent||''})).catch(()=>({})),image:'failure-'+randomUUID()+'.png'});await page.screenshot({path:resolve(evidence,report.pages.at(-1).image),fullPage:true}).catch(()=>{});}console.error(JSON.stringify({httpErrors:report.httpErrors,pages:report.pages}));}
finally{await writeFile(resolve(evidence,'local-browser-results.json'),JSON.stringify(report,null,2));for(const ctx of contexts)await ctx.close();await browser?.close();await new Promise(ok=>server.close(ok));globalThis.fetch=nativeFetch;mock.timers.reset();await fixture.db.close();}
