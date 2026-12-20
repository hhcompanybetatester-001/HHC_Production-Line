// Private integration environment. IAM invokers are QA operators, never staff or guests.
// No Prod app, personal records, persistent sign-in keys or public invoker allowed.
import {createServer} from 'node:http2';
import {readFile,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID,randomBytes} from 'node:crypto';
import {Readable} from 'node:stream';
import {PGlite} from '@electric-sql/pglite';
import {pgcrypto} from '@electric-sql/pglite/contrib/pgcrypto';
import worker from '../worker.mjs';
import {createWorkflowFixture,configuration,users,setupKey} from '../tests/helpers/project-workflow-fixture.mjs';
import {createMediaAgent,pipeAgentResponse} from './review-media-agent.mjs';
import {cloudMedia} from './review-cloud-client.mjs';
import {guestRouter} from './review-guest.mjs';

const origin='https://review-portal-uat-502294112869.asia-southeast1.run.app';
const media='https://review-media-uat-502294112869.asia-southeast1.run.app';
const bucket='hhc-video-review-uat-state-502294112869';
const object='workflow-v1.json';
const net=globalThis.fetch;
const random=()=>randomBytes(48).toString('hex');
const env={APP_ENV:'UAT',APP_MODULES:'planner',SUPABASE_URL:'https://db.example.test',SUPABASE_PUBLISHABLE_KEY:'fixture',
 SETUP_WORKER_KEY:setupKey,REVIEW_MEDIA_AGENT_ORIGIN:origin,REVIEW_MEDIA_TICKET_KEY:random(),REVIEW_AGENT_MESSAGE_KEY:random()};
const keys=new Map(Object.values(users).map(id=>[id,randomUUID()+'.fixture.jwt']));
const session=new Map([...keys].map(([id,value])=>['Bearer '+value,id]));
const drive=cloudMedia(media,()=>metadata('identity?audience='+encodeURIComponent(media)));
async function metadata(path){
 const r=await net('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/'+path,
   {headers:{'Metadata-Flavor':'Google'},redirect:'error',signal:AbortSignal.timeout(5000)});
 if(!r.ok||r.headers.get('metadata-flavor')!=='Google')throw Error('metadata');
 return path==='token'?(await r.json()).access_token:await r.text();
}
async function storage(generation,body){
 const writing=body!==undefined;
 const r=await net('https://storage.googleapis.com/'+(writing?'upload/':'')+'storage/v1/b/'+bucket+'/o'+
   (writing?'?uploadType=media&name='+object+'&ifGenerationMatch='+generation:'/'+object+'?alt=media'),
   {method:writing?'POST':'GET',headers:{authorization:'Bearer '+await metadata('token'),'content-type':'application/json'},
    body,redirect:'error',signal:AbortSignal.timeout(30000)});
 if(!writing&&r.status===404)return {generation:'0'};
 if(!r.ok)throw Error('state_'+r.status);
 const data=await r.json();
 const gen=writing?data.generation:r.headers.get('x-goog-generation');
 if(!/^[1-9][0-9]+$/.test(gen))throw Error('generation');
 return {generation:gen,data};
}
let db,agent,dir,generation,project,links,guests;
const as=(actor,fn)=>db.transaction(async tx=>{
 await tx.exec(actor?'set local role authenticated':'set local role anon');
 if(actor) await tx.query("select set_config('request.jwt.claim.sub',$1,true)",[actor]);
 return fn(tx);
});
globalThis.fetch=async(url,opts)=>{
 const u=new URL(url),name=u.pathname.split('/').at(-1);
 if(u.origin!==env.SUPABASE_URL||!/^uat_(review|workflow)_\w+$/.test(name))throw Error('unexpected_rpc');
 const h=new Headers(opts.headers),actor=session.get(h.get('authorization')),args=JSON.parse(opts.body);
 const names=Object.keys(args);
 if(!names.every(k=>/^\w+$/.test(k)))throw Error('rpc_name');
 try{return Response.json(await as(actor,async tx=>{
   await tx.query("select set_config('request.headers',$1,true)",[JSON.stringify({'x-review-media-key':h.get('x-review-media-key')})]);
   const expr=names.map((k,i)=>k+'=> $'+(i+1)).join(',');
   return (await tx.query('select public.'+name+'('+expr+') as v',Object.values(args))).rows[0].v;
 }))}
 catch(e){return Response.json({code:e.code,message:e.message,details:e.detail},{status:e.code==='42501'?403:400})}
};
const serve=(actor,path,method='GET',body)=>worker.fetch(new Request(origin+path,{method,headers:{origin,
 cookie:'__Host-hamhang_session='+keys.get(actor),'content-type':'application/json'},body:body&&JSON.stringify(body)}),env,{waitUntil(){}});
async function initialise(){
 const snapshot=await storage();
 generation=snapshot.generation;
 const saved=snapshot.data;
 if(saved){
   db=new PGlite({extensions:{pgcrypto},loadDataDir:new Blob([Buffer.from(saved.sql,'base64')])});
   await db.waitReady;
   project=saved.project;links=saved.links;guests=saved.guests;
 }else{
   db=(await createWorkflowFixture()).db;
   await db.exec(await readFile('tools/review-uat-schema.sql','utf8'));
   await db.exec(await readFile('tools/admin.sql','utf8'));
   links=[];guests={enabled:false,version:0,shares:[],events:[],feedback:[]};
   await freshProject();
 }
 dir=await mkdtemp(join(tmpdir(),'portal-'));
 agent=await createMediaAgent({bindHost:'127.0.0.1',workerOrigin:origin,advertisedOrigin:origin,dataDirectory:dir,
 ticketSecret:env.REVIEW_MEDIA_TICKET_KEY,agentMessageSecret:env.REVIEW_AGENT_MESSAGE_KEY,drive,driveReadThrough:true,
 fastPreview:true,fetch:(url,opts)=>worker.fetch(new Request(url,opts),env,{waitUntil(){}})});
 for(const record of saved?.registry??[])await agent.store.create(record);
 if(!saved)await persist();
}
async function freshProject(){
 const config=configuration();project=randomUUID();config.title='UAT • Draft '+project.slice(0,6);
 Object.assign(config.stages[0],{submission_kind:'file',review_video:true,title:'ตรวจวิดีโอ',reviewers:config.stages[0].reviewers.slice(0,1)});
 const r=await serve(users.planner,'/api/workflows/'+project+'/commands','POST',{action:'create',version:0,payload:{config},request_id:randomUUID()});
 if(!r.ok)throw Error('new_project_'+r.status);
}
async function persist(){
 const registry=(await agent.store.list()).filter(r=>r.state==='committed').map(({acknowledgement,commit_envelope,...r})=>r);
 if(registry.some(r=>!r.driveSource))throw Error('drive_not_saved');
 const sql=Buffer.from(await (await db.dumpDataDir('gzip')).arrayBuffer()).toString('base64');
 generation=(await storage(generation,JSON.stringify({sql,project,links,guests,registry}))).generation;
}
async function invalidate(){
 await agent?.close();await db?.close();
 if(dir)await rm(dir,{recursive:true,force:true});
 agent=db=dir=undefined;
}
const json=(x,s=200)=>Response.json(x,{status:s});
const deny=()=>json({error:'denied'},403);
const actorNames=['reviewA','reviewB','backup','successor','author','admin','planner','noWork','outsider'];
const files=/^\/(?:review\.html|(?:review|auto-refresh|api|review-annotations|review-model|admin-panel|portal|guest)\.js|(?:tokens|review|admin)\.css|guest\.html|portal\.html)$/;
async function route(req){
 const url=new URL(req.url,origin),path=url.pathname,method=req.method;
 if(url.origin!==origin||req.headers.origin&&req.headers.origin!==origin)return deny();
 if(path.startsWith('/guest')){
   if(process.env.GUEST_READY!=='true')return json({},404);
   if(!agent)await initialise();
   if(!guests.enabled)return json({},404);
 }
 if(method==='GET'&&/^\/assets\/fonts\/[a-z0-9A-Z_-]+\.woff2$/.test(path)){
   const bytes=await readFile('public'+path).catch(()=>null);
   return bytes?new Response(bytes,{headers:{'content-type':'font/woff2'}}):json({},404);
 }
 if(method==='GET' && (path==='/'||path==='/workflows.html'||files.test(path))){
   const file=files.test(path)?path:'/portal.html';
   const type=file.endsWith('js')?'text/javascript':file.endsWith('css')?'text/css':'text/html';
   return new Response(await readFile('public'+file),{headers:{'content-type':type+'; charset=utf-8'}});
 }
 if(!['GET','POST','PUT','HEAD'].includes(method)||req.headers['x-pl-uat']!=='1')return deny();
 if(method==='POST'&&req.headers['content-type']?.split(';')[0]!=='application/json'&&!path.startsWith('/v1/'))return deny();
 if(!agent)await initialise();
 const who=req.headers['x-qa-role']||'reviewA';
 if(!actorNames.includes(who))return deny();
 const actor=users[who];
 if(path==='/uat/state' && method==='GET'){
   const r=await serve(users.planner,'/api/workflows/'+project);
   if(!r.ok)return r;
   const p=await r.json();
   return json({project,links,version:p.version,status:p.status,stage:p.config?.stages[0]?.id??p.plan?.stages[0]?.id,
    revision:process.env.K_REVISION,instance:instanceId,guestReady:process.env.GUEST_READY==='true',guestEnabled:guests.enabled});
 }
 if(path.startsWith('/v1/')){
   const upload=method==='PUT';
   if(!/^\/v1\/(playback\/[a-zA-Z0-9_-]+|media\/[a-f0-9-]+(?:\/session)?|artifacts\/[a-f0-9-]+\/poster)$/.test(path) ||
     upload&&(who!=='author'||!/^\/v1\/media\/[a-f0-9-]+$/.test(path)||Number(req.headers['content-length'])>268435456)
     ||method==='DELETE')return deny();
   const headers={origin};
   for(const key of ['range','content-length','if-range','content-type'])if(req.headers[key])headers[key]=req.headers[key];
   if(req.headers['x-ticket'])headers.authorization=req.headers['x-ticket'];
   const r=await agent.handle(new Request(url,{method,headers,body:upload?Readable.toWeb(req):undefined,duplex:'half'}));
   if(upload&&r.ok){
     await agent.driveReady();
     const record=await agent.store.get(path.split('/').at(-1));
     if(!record?.driveSource||record.state!=='committed')throw Error('incomplete_commit');
     await persist();await agent.store.removeBytes(record.artifact_id);
   }
   return r;
 }
 let body;
 if(method==='POST'){
   let raw='';req.setEncoding('utf8');for await(const chunk of req){raw+=chunk;if(raw.length>65536)return json({},413)}
   body=JSON.parse(raw||'{}');
 }else if(method!=='GET')return deny();
 if(path==='/uat/reviewers'&&method==='POST'){
   try{
     const data=await as(actor,async tx=>(await tx.query('select public.hhc_pl_reviewers_v1($1) as data',[body])).rows[0].data);
     if(Object.keys(body).length)await persist();
     return json({data});
   }catch(e){if(!['22023','42501','40001'].includes(e.code))throw e;return json({error:{code:e.code}},e.code==='42501'?403:409)}
 }
 if(path==='/uat/new'&&method==='POST'&&who==='planner'){
   if((await db.query('select status from uat_private.workflow_project where id=$1',[project])).rows[0].status==='draft')return json({},409);
   await freshProject();await persist();return json({project});
 }
 if(path.startsWith('/guest/')||path==='/uat/guest'){
   const entries=(await db.query("select artifact_id from uat_private.review_scope where status='pending'")).rows;
   return guestRouter({path,body,method,admin:who==='admin',state:guests,ready:process.env.GUEST_READY==='true',persist,
    records:(await agent.store.list()).filter(r=>r.drivePreview&&entries.some(e=>e.artifact_id===r.artifact_id)),drive,token:req.headers['x-guest-link']});
 }
 if(!path.startsWith('/api/review/') && !path.startsWith('/api/workflows/'))return deny();
 if(path.includes('/attachments'))return deny();
 if(path.endsWith('/commands')&&!['start','submit'].includes(body?.action))return deny();
 if(path.endsWith('/reservations')&&body?.byte_size>268435456)return json({},413);
 const r=await serve(actor,url.pathname+url.search,method,body);
 if(r.ok&&method==='POST'&&!/\/(media-ticket|hydrate)$/.test(path)){
   if(path.endsWith('/commands')&&body.action==='submit'){
     const p=await r.clone().json(),s=p.runtime.stages.find(x=>x.id===body.payload.stage_id);
     const sub=s.submissions.at(-1);
     if(sub.review_artifact_id && !links.some(l=>l.submission===sub.id))links.push({project,submission:sub.id,stage:s.id,artifact:sub.review_artifact_id});
   }
   await persist();
 }
 return r;
}
const instanceId=randomUUID();
if(process.env.APP_ENV!=='UAT'||process.env.K_SERVICE!=='review-portal-uat')throw Error('private_uat_only');
let tail=Promise.resolve();
createServer((req,res)=>{
 // FIFO state writes, optimistic generation check across Cloud Run revisions.
 const next=tail.then(()=>route(req)).catch(async e=>{
   console.error('UAT',/^[a-z_0-9]+$/.test(e.message)?e.message:'route_failed',e.code||'',e.stack?.split('\n').slice(1,3).map(s=>s.match(/:[0-9]+:[0-9]+/)?.[0]));
   await invalidate().catch(()=>{});return json({error:'unavailable'},503)
 });
 tail=next.then(()=>{});
 next.then(r=>{
   res.setHeader('cache-control','no-store');res.setHeader('x-content-type-options','nosniff');
   res.setHeader('content-security-policy',"default-src 'self'; frame-ancestors 'none'; base-uri 'none'; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:");
   return pipeAgentResponse(res,r);
 }).catch(()=>res.destroy());
}).listen(Number(process.env.PORT),'0.0.0.0');
