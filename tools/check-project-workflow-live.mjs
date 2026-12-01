import assert from 'node:assert/strict';
import {randomUUID,randomBytes,createHash} from 'node:crypto';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createRequire} from 'node:module';

const origin='https://hhc-production-line.hhcompanybetatester.workers.dev';
const supabase='https://xxsxfeiifpmcecaibhhz.supabase.co';
const mode=process.argv[2];assert(['--capture','--run'].includes(mode));
assert(process.env.UAT_ADMIN_PASSWORD,'UAT admin password required');
const root=resolve('.wrangler/project-workflow');await mkdir(root,{recursive:true});
const require=createRequire(import.meta.url),{chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const nonce=randomBytes(5).toString('hex'),prefix='QA-WF-'+nonce;
const names=['planner','outsider','author','reviewA','reviewB','backup','successor'];
const identities=new Map(),ownedProjects=new Set(),ownedArtifacts=new Set(),contexts=[];
const report={mode,origin,nonce,checks:[],cleanup:[],http:[],pageErrors:[],limitations:['Hosted checks use genuine QA account sessions and real private Supabase Storage.','No real user password, legacy Work or Production data is changed.','Two-hour persistence and late-review timing use controlled local clocks; hosted tests do not wait two wall-clock hours.','Physical mobile devices, other browser engines, screen readers, concurrent20MiB uploads and near-capacity hosted projects are not stress-tested.']};
const stable=value=>value===null||typeof value!=='object'?JSON.stringify(value):Array.isArray(value)?'['+value.map(stable).join(',')+']':'{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+stable(value[k])).join(',')+'}';
const hash=value=>createHash('sha256').update(typeof value==='string'||Buffer.isBuffer(value)?value:stable(value)).digest('hex');
const pin=()=>{let value;do{value=String(randomBytes(4).readUInt32BE()%1000000).padStart(6,'0');}while(/^(.)\1{5}$/.test(value)||'01234567890123456789'.includes(value)||'98765432109876543210'.includes(value));return value;};
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const jsonFile=(name,data)=>writeFile(resolve(root,name),JSON.stringify(data,null,2));
async function journal(){await jsonFile('live-journal.json',{origin,nonce,prefix,accounts:[...identities].map(([name,item])=>({name,username:item.username,id:item.id})),project_ids:[...ownedProjects],artifact_ids:[...ownedArtifacts]});}
function guard(path,method,data){
 assert(path.startsWith('/api/')&&!path.startsWith('//'));const url=new URL(path,origin);assert.equal(url.origin,origin);
 if(method==='GET')return;
 assert.equal(mode,'--run');
 if(path==='/api/login'){assert.equal(method,'POST');assert(data.identifier==='admin'||[...identities.values()].some(i=>i.username===data.identifier));return;}
 if(path==='/api/login/setup'){assert.equal(method,'POST');assert([...identities.values()].some(i=>i.username===data.identifier));return;}
 if(path==='/api/admin/users'){
  if(method==='POST'){assert([...identities.values()].some(i=>i.username===data.username));assert(data.full_name.startsWith(prefix));assert.equal(data.department,'Workflow QA');return;}
  assert.equal(method,'PUT');assert([...identities.values()].some(i=>i.id===data.target_id));assert(Object.keys(data.changes).every(k=>['status','system_role','planner_role','planner_tabs'].includes(k)));return;
 }
 if(path==='/api/workflows/artifacts'){assert.equal(method,'POST');assert(ownedProjects.has(data.project_id));assert(ownedArtifacts.has(data.id));return;}
 if(path==='/api/workflows/preview'){assert.equal(method,'POST');assert(data.config?.title?.startsWith(prefix));return;}
 const command=/^\/api\/workflows\/([^/]+)\/commands$/.exec(path);
 if(command){assert.equal(method,'POST');assert(ownedProjects.has(command[1]));assert(uuid.test(data.request_id));if(data.action==='create')assert(data.payload.config.title.startsWith(prefix));return;}
 assert.fail('Unexpected hosted mutation '+method+' '+path);
}
async function api(ctx,path,method='GET',data,expected=200){
 guard(path,method,data);const response=await ctx.request.fetch(origin+path,{method,...(data===undefined?{}:{data}),maxRedirects:0,timeout:60000});
 const value=await response.json().catch(()=>null);report.http.push({method,path:new URL(path,origin).pathname,status:response.status()});
 assert.equal(response.status(),expected,path+' '+JSON.stringify(value));return value;
}
const context=async(browser)=>{const ctx=await browser.newContext({baseURL:origin,viewport:{width:1440,height:1000},timezoneId:'Asia/Bangkok',extraHTTPHeaders:{origin}});ctx.setDefaultTimeout(20000);contexts.push(ctx);return ctx;};
async function login(ctx,identifier,password){
 const response=await ctx.request.post(origin+'/api/login',{headers:{origin},data:{identifier,password},timeout:30000});
 assert.equal(response.status(),200,'login '+identifier);assert(!(await response.json()).credential_setup_required);return api(ctx,'/api/me');
}
const work=ctx=>api(ctx,'/api/planner?tab=w&from=2026-01-01&to=2027-10-31');
const detail=(ctx,p)=>api(ctx,'/api/workflows/'+p.id);
const command=(ctx,p,action,payload={},key=randomUUID(),expected=200)=>api(ctx,'/api/workflows/'+p.id+'/commands','POST',{version:p.version,action,payload,request_id:key},expected);
const active=p=>p.runtime.stages[p.runtime.current_index];
const vote=(p,index,decision='approve',reason='')=>{const s=active(p),r=s.rounds.at(-1);return {stage_id:s.id,round_id:r.id,slot_id:r.slots[index].id,decision,reason};};
const day=(date,n)=>{const d=new Date(date+'T00:00:00Z');d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10);};
async function check(name,fn){const data=await fn();report.checks.push({name,pass:true,...data});console.log('PASS '+name);await jsonFile('live-results.json',report);}
let browser,admin,before;
try{
 browser=await chromium.launch({headless:true});admin=await context(browser);const profile=await login(admin,'admin',process.env.UAT_ADMIN_PASSWORD);assert.equal(profile.system_role,'admin');
 const health=await api(admin,'/api/health');assert.equal(health.environment,'UAT');assert.equal(health.configured,true);
 if(mode==='--capture'){
  const previous=await work(admin),accounts=await api(admin,'/api/admin/users');
  const baseline={origin,captured_at:new Date().toISOString(),health,version:previous.version,work_hash:hash(previous.state.w),work_count:previous.state.w.length,accounts:accounts.map(x=>({id:x.user_id,hash:hash(x)})),existing_usernames:accounts.map(x=>x.username)};
  await jsonFile('live-before.json',baseline);report.pass=true;report.checks.push({name:'Read-only UAT baseline captured',pass:true,work_count:baseline.work_count,version:baseline.version});
 }else{
  assert(process.env.UAT_PUBLISHABLE_KEY,'UAT publishable key required for direct negative Storage/RPC checks');
  before=JSON.parse(await readFile(resolve(root,'live-before.json'),'utf8'));assert.equal(before.origin,origin);assert.equal(hash((await work(admin)).state.w),before.work_hash);
  for(const name of names){identities.set(name,{username:'qawf-'+nonce+'-'+name.toLowerCase(),pin:pin()});}await journal();
  await check('Genuine QA Co-Admin/team identities and project permission context',async()=>{
   for(const [name,item]of identities){
    assert(!before.existing_usernames.includes(item.username));
    const created=await api(admin,'/api/admin/users','POST',{username:item.username,full_name:prefix+' '+name,department:'Workflow QA'},201);item.id=created.user_id;assert(uuid.test(item.id));await journal();
    await api(admin,'/api/admin/users','PUT',{target_id:item.id,changes:{planner_role:'team',planner_tabs:['w'],system_role:['planner','outsider'].includes(name)?'co_admin':'user'}});
    item.ctx=await context(browser);await api(item.ctx,'/api/login/setup','POST',{identifier:item.username,activation_code:created.activation_code,new_password:item.pin});item.profile=await login(item.ctx,item.username,item.pin);
    const current=await api(item.ctx,'/api/workflows/context');assert.equal(current.can_create,['planner','outsider'].includes(name));assert.equal(current.can_settings,false);
   }
   return {accounts:identities.size};
  });
  const ctx=name=>identities.get(name).ctx,id=name=>identities.get(name).id;
  const baseContext=await api(ctx('planner'),'/api/workflows/context');const start=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Bangkok',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  const config={title:prefix+' reviewed closeout',brief:'Synthetic UAT approval and extension audit only',starts_on:start,delivery_on:day(start,10),timezone:'Asia/Bangkok',cutoff:baseContext.defaults.cutoff,day_policy:baseContext.defaults.day_policy,
   stages:[[2,1],[3,2],[1,1]].map(([work_weight,review_weight],i)=>({id:randomUUID(),title:['Plot','Footage','Final edit'][i],brief:'QA stage '+i,deliverable:'Retained evidence '+i,submission_kind:i===0?'link':'text',assignee_id:id(i?'successor':'author'),work_weight,review_weight,min_work_days:1,min_review_days:1,manual_work_due:false,manual_review_due:false,work_due:null,review_due:null,reviewers:(i?['reviewA']:['reviewA','reviewB']).map(name=>({id:randomUUID(),reviewer_id:id(name),backup_id:name==='reviewB'?id('backup'):null}))}))};
  let p;const create=async c=>{const project=randomUUID();ownedProjects.add(project);await journal();return api(ctx('planner'),'/api/workflows/'+project+'/commands','POST',{version:0,action:'create',payload:{config:c},request_id:randomUUID()});};
  const artifactUpload=async(data,filename,contentType='text/plain')=>{
   const artifact=randomUUID();ownedArtifacts.add(artifact);await journal();
   const metadata=await api(ctx('author'),'/api/workflows/artifacts','POST',{project_id:p.id,stage_id:active(p).id,id:artifact,filename,mime_type:contentType,byte_size:data.length,sha256_hex:hash(data)});
   assert.equal(metadata.id,artifact);assert.equal(metadata.project_id,p.id);assert.equal(metadata.path,p.id+'/'+artifact);
   const response=await ctx('author').request.put(origin+'/api/workflows/artifacts/'+artifact,{headers:{origin,'content-type':contentType},data:Buffer.from(data),timeout:60000});assert.equal(response.status(),200,await response.text());return metadata;
  };
  await check('Draft validation, one first assignment, direct outsider/team denial and unchanged legacy Work',async()=>{
   const preview=await api(ctx('planner'),'/api/workflows/preview','POST',{config});assert.equal(preview.valid,true);assert.deepEqual(preview.suggestions.flatMap(x=>[x.work_offset,x.review_offset]),[2,3,6,8,9,10]);
   p=await create(config);await api(ctx('outsider'),'/api/workflows/'+p.id,'GET',undefined,403);
   await command(ctx('author'),p,'save_draft',{config},randomUUID(),403);const previous=p,key=randomUUID();p=await command(ctx('planner'),p,'start',{},key);await command(ctx('planner'),previous,'start',{},key);
   assert.equal((await api(ctx('author'),'/api/workflows')).tasks.filter(t=>t.project_id===p.id).length,1);assert.equal((await api(ctx('successor'),'/api/workflows')).tasks.filter(t=>t.project_id===p.id).length,0);
   assert.equal(hash((await work(admin)).state.w),before.work_hash);
  });
  const bytes1=Buffer.from(prefix+' immutable Plot v1'),bytes2=Buffer.from(prefix+' immutable Plot v2');let a1,a2;
  await check('Actual private Storage requires Worker attestation, rejects MIME mismatch and protects unsubmitted evidence',async()=>{
   const artifact=randomUUID();ownedArtifacts.add(artifact);await journal();
   const reservation=await api(ctx('author'),'/api/workflows/artifacts','POST',{project_id:p.id,stage_id:active(p).id,id:artifact,filename:'qa-wrong-mime.txt',mime_type:'text/plain',byte_size:bytes1.length,sha256_hex:hash(bytes1)});
   assert.equal(reservation.path,p.id+'/'+artifact);
   const state=await ctx('author').storageState();const jwt=state.cookies.find(c=>c.name==='__Host-hamhang_session')?.value;assert(jwt);
   const auth={apikey:process.env.UAT_PUBLISHABLE_KEY,authorization:'Bearer '+jwt};
   const inserted=await ctx('author').request.post(supabase+'/storage/v1/object/uat-workflow-artifacts/'+reservation.path,{headers:{...auth,'content-type':'application/pdf','x-upsert':'false'},data:bytes1});assert.equal(inserted.status(),200);
   const complete=await ctx('author').request.post(supabase+'/rest/v1/rpc/uat_workflow_artifact_complete',{headers:auth,data:{target_artifact:artifact,verified_sha256_hex:hash(bytes1),verified_byte_size:bytes1.length}});assert.equal(complete.status(),403);
   const broker=await ctx('author').request.put(origin+'/api/workflows/artifacts/'+artifact,{headers:{origin,'content-type':'text/plain'},data:bytes1});assert.equal(broker.status(),409);
   await command(ctx('author'),p,'submit',{stage_id:active(p).id,body:'unverified',link:'https://example.test/qa',artifact_ids:[artifact]},randomUUID(),400);
   a1=await artifactUpload(bytes1,'qa-plot-v1.txt');
   const outsider=await ctx('outsider').request.get(origin+'/api/workflows/artifacts/'+a1.id);assert.equal(outsider.status(),403);
   return {retained_bad_metadata_artifact:artifact,private_bucket:true};
  });
  await check('Return closes round; resubmit needs fresh votes and replacement preserves exact revision',async()=>{
   p=await command(ctx('author'),p,'submit',{stage_id:active(p).id,body:'QA Plot revision1',link:'https://example.test/qa-v1',artifact_ids:[a1.id]});
   const oldRound=active(p).rounds.at(-1);p=await command(ctx('reviewA'),p,'decide',vote(p,0));assert.equal(active(p).status,'review');
   p=await command(ctx('reviewB'),p,'decide',vote(p,1,'return','QA clarify Plot opening'));assert.equal(active(p).status,'assigned');assert.equal((await api(ctx('author'),'/api/workflows')).tasks.filter(t=>t.project_id===p.id).length,1);
   a2=await artifactUpload(bytes2,'qa-plot-v2.txt');p=await command(ctx('author'),p,'submit',{stage_id:active(p).id,body:'QA Plot revision2 approved',link:'https://example.test/qa-v2',artifact_ids:[a2.id]});
   await command(ctx('reviewA'),p,'decide',{stage_id:active(p).id,round_id:oldRound.id,slot_id:oldRound.slots[0].id,decision:'approve'},randomUUID(),409);
   p=await command(ctx('reviewA'),p,'decide',vote(p,0));const stale=vote(p,1);p=await command(ctx('planner'),p,'replace_reviewer',{stage_id:active(p).id,round_id:active(p).rounds.at(-1).id,slot_id:active(p).rounds.at(-1).slots[1].id,substitute_id:id('backup'),reason:'QA pending reviewer unavailable'});
   await command(ctx('reviewB'),p,'decide',stale,randomUUID(),403);assert.equal((await api(ctx('reviewB'),'/api/workflows')).tasks.filter(t=>t.project_id===p.id).length,0);
   const previous=p,key=randomUUID();p=await command(ctx('backup'),p,'decide',vote(p,1),key);const events=p.history.length;await command(ctx('backup'),previous,'decide',vote(previous,1),key);p=await detail(ctx('planner'),p);assert.equal(p.history.length,events);assert.equal(p.runtime.current_index,1);
   for(const [artifact,bytes]of [[a1.id,bytes1],[a2.id,bytes2]]){const download=await ctx('successor').request.get(origin+'/api/workflows/artifacts/'+artifact);assert.equal(download.status(),200);assert.deepEqual(await download.body(),bytes);}
   const page=await ctx('successor').newPage();page.on('pageerror',e=>report.pageErrors.push(e.message));await page.goto(origin+'/');await page.locator('#workflow-inbox-items a[href*="'+p.id+'"]').first().waitFor();await page.screenshot({path:resolve(root,'uat-successor-inbox.png'),fullPage:true});
   return {handoff_once:true,exact_revision_bytes:true};
  });
  await check('Non-Plot extension pending/reject/conflict/explicit downstream dates preserve baseline and notifications',async()=>{
   const s=active(p).id,original=p.plan.stages[1].work_due;
   p=await command(ctx('successor'),p,'blocker',{stage_id:s,reason:'QA recorded equipment blocker'});
   p=await command(ctx('successor'),p,'request_extension',{stage_id:s,proposed_due_on:day(start,8),reason:'QA request requires additional filming time'});assert.equal(p.plan.stages[1].work_due,original);
   p=await command(ctx('planner'),p,'decide_extension',{extension_id:p.runtime.extensions.at(-1).id,decision:'reject',reason:'QA first request rejected with original dates retained',expected_schedule_version:p.schedule_version,changes:[]});assert.equal(p.plan.stages[1].work_due,original);
   assert((await api(ctx('successor'),'/api/workflows')).notifications.some(n=>n.kind==='extension_rejected'&&n.project_id===p.id));
   p=await command(ctx('successor'),p,'request_extension',{stage_id:s,proposed_due_on:day(start,8),reason:'QA second request with explicit revised plan'});
   const payload={extension_id:p.runtime.extensions.at(-1).id,decision:'approve',reason:'QA reviewed affected milestones',expected_schedule_version:p.schedule_version,changes:[{stage_id:s,work_due:day(start,8),review_due:day(start,9)},{stage_id:p.plan.stages[2].id,work_due:day(start,10),review_due:day(start,11)}]};
   await command(ctx('planner'),p,'decide_extension',payload,randomUUID(),400);p=await command(ctx('planner'),p,'decide_extension',{...payload,delivery_on:day(start,11),confirm_final_change:true});assert.equal(p.baseline.delivery_on,day(start,10));assert.equal(p.plan.delivery_on,day(start,11));assert.equal(p.metrics.approved_date_changes,4);
  });
  await check('Real PostgreSQL competing approvals conflict safely and release one next assignment',async()=>{
   const single={...config,title:prefix+' native concurrency',stages:config.stages.slice(0,1).map(s=>({...s,id:randomUUID(),submission_kind:'text',reviewers:s.reviewers.map(r=>({...r,id:randomUUID()}))}))};let q=await create(single);q=await command(ctx('planner'),q,'start');q=await command(ctx('author'),q,'submit',{stage_id:active(q).id,body:'QA independent-backend vote race',artifact_ids:[]});
   const pending=[['reviewA',vote(q,0)],['reviewB',vote(q,1)]];
   const outcomes=await Promise.all(pending.map(async([name,payload])=>{const response=await ctx(name).request.post(origin+'/api/workflows/'+q.id+'/commands',{headers:{origin},data:{version:q.version,action:'decide',payload,request_id:randomUUID()}});return {name,payload,status:response.status()};}));
   assert.deepEqual(outcomes.map(x=>x.status).sort(),[200,409]);q=await detail(ctx('planner'),q);const retry=outcomes.find(x=>x.status===409);q=await command(ctx(retry.name),q,'decide',retry.payload);assert.equal(q.status,'closed');assert.equal((await api(ctx('author'),'/api/workflows')).tasks.filter(t=>t.project_id===q.id).length,0);
   const raceConfig={...single,title:prefix+' approval replacement race',stages:single.stages.map(s=>({...s,id:randomUUID(),reviewers:s.reviewers.map(r=>({...r,id:randomUUID()}))}))};let r=await create(raceConfig);r=await command(ctx('planner'),r,'start');r=await command(ctx('author'),r,'submit',{stage_id:active(r).id,body:'QA replace approval contention',artifact_ids:[]});r=await command(ctx('reviewA'),r,'decide',vote(r,0));
   const old=vote(r,1),replace={stage_id:active(r).id,round_id:active(r).rounds.at(-1).id,slot_id:active(r).rounds.at(-1).slots[1].id,substitute_id:id('outsider'),reason:'QA approval replacement race'};
   const decisions=await Promise.all([['reviewB','decide',old],['planner','replace_reviewer',replace]].map(async([name,action,payload])=>{const path='/api/workflows/'+r.id+'/commands',data={version:r.version,action,payload,request_id:randomUUID()};guard(path,'POST',data);const response=await ctx(name).request.post(origin+path,{headers:{origin},data});return {action,status:response.status()};}));
   assert.deepEqual(decisions.map(x=>x.status).sort(),[200,409]);r=await detail(ctx('planner'),r);
   if(r.status!=='closed'){await command(ctx('reviewB'),r,'decide',old,randomUUID(),403);assert.equal((await api(ctx('outsider'),'/api/workflows')).tasks.filter(t=>t.project_id===r.id).length,1);r=await command(ctx('outsider'),r,'decide',vote(r,1));}
   assert.equal(r.status,'closed');
   return {approval_statuses:outcomes.map(x=>x.status),replacement_race:decisions};
  });
  await check('Final accepted delivery, fresh real login and repeat closeout export remain consistent',async()=>{
   p=await command(ctx('successor'),p,'submit',{stage_id:active(p).id,body:'QA footage delivered',artifact_ids:[]});p=await command(ctx('reviewA'),p,'decide',vote(p,0));assert.equal((await api(ctx('successor'),'/api/workflows')).tasks.find(t=>t.project_id===p.id).due_on,day(start,10));
   p=await command(ctx('successor'),p,'submit',{stage_id:active(p).id,body:'QA final revision1',artifact_ids:[]});p=await command(ctx('reviewA'),p,'decide',vote(p,0,'return','QA caption correction'));
   p=await command(ctx('successor'),p,'submit',{stage_id:active(p).id,body:'QA final revision2 accepted',artifact_ids:[]});const submitted=active(p).submissions.at(-1).submitted_at;p=await command(ctx('reviewA'),p,'decide',vote(p,0));assert.equal(p.status,'closed');assert.equal(p.delivered_at,submitted);
   const fresh=await context(browser);await login(fresh,identities.get('successor').username,identities.get('successor').pin);assert.deepEqual((await detail(fresh,p)).runtime,p.runtime);
   const first=await ctx('planner').request.get(origin+'/api/workflows/'+p.id+'/report'),second=await ctx('planner').request.get(origin+'/api/workflows/'+p.id+'/report');assert.equal(first.status(),200);const html=await first.text();assert.equal(html,await second.text());
   for(const reason of ['QA recorded equipment blocker','QA first request rejected','QA reviewed affected milestones','QA caption correction'])assert(html.includes(reason));
   assert.equal(p.metrics.extension_rejected,1);assert.equal(p.metrics.extension_approved,1);assert.equal(p.metrics.rework_rounds,2);
   const reportFile=resolve(root,'uat-closeout-report.html');await writeFile(reportFile,html);const page=await fresh.newPage();page.on('pageerror',e=>report.pageErrors.push(e.message));await page.goto(new URL('file:///'+reportFile.replaceAll('\\','/')).href);const href=await page.locator('a[href*="artifact='+a2.id+'"]').first().getAttribute('href');await page.goto(href);const selectedFile=page.getByRole('link',{name:'ดาวน์โหลดหลักฐานรุ่นที่เลือก',exact:true});await selectedFile.waitFor();
   const waiting=page.waitForEvent('download');await selectedFile.click();const download=await waiting;await download.saveAs(resolve(root,'uat-approved-v2.txt'));assert.deepEqual(await readFile(resolve(root,'uat-approved-v2.txt')),bytes2);
   await page.setViewportSize({width:390,height:844});assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2));await page.screenshot({path:resolve(root,'uat-project-mobile.png'),fullPage:true});
   await page.setViewportSize({width:1440,height:1000});await page.screenshot({path:resolve(root,'uat-project-closeout.png'),fullPage:true});
   const anon=await context(browser);await api(anon,'/api/workflows/'+p.id+'/report','GET',undefined,401);await api(ctx('outsider'),'/api/workflows/'+p.id+'/report','GET',undefined,403);assert.deepEqual((await detail(ctx('planner'),p)).history,p.history);
   return {project_id:p.id,history_events:p.history.length,metrics:p.metrics};
  });
  report.pass=true;
 }
}catch(error){report.pass=false;report.failure=error.stack;process.exitCode=1;console.error(error.stack);}
finally{
 if(mode==='--run'&&admin){
  for(const [name,item]of identities)if(item.id){try{await api(admin,'/api/admin/users','PUT',{target_id:item.id,changes:{status:'deleted'}});report.cleanup.push({name,id:item.id,inactive:true});}catch(error){report.cleanup.push({name,id:item.id,error:error.message});report.pass=false;process.exitCode=1;}}
  try{const current=await work(admin);assert.equal(hash(current.state.w),before.work_hash);const users=await api(admin,'/api/admin/users');for(const initial of before.accounts){const item=users.find(x=>x.user_id===initial.id);assert(item);assert.equal(hash(item),initial.hash);}assert([...identities.values()].filter(x=>x.id).every(i=>users.some(x=>x.user_id===i.id&&!x.active&&x.deleted_at)));report.cleanup.push({original_work_unchanged:true,original_accounts_unchanged:true,qa_project_history_retained:true,qa_artifacts_retained:true});}catch(error){report.cleanupFailure=error.message;report.pass=false;process.exitCode=1;}
 }
 report.finished_at=new Date().toISOString();await jsonFile(mode==='--capture'?'live-capture-results.json':'live-results.json',report);for(const ctx of contexts)await ctx.close();await browser?.close();console.log(JSON.stringify({pass:report.pass,checks:report.checks.length,cleanup:report.cleanup.length,project_ids:[...ownedProjects],pageErrors:report.pageErrors}));
}
