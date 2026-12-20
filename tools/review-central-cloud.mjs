// Private Google Cloud integration. Auth is verified by Supabase for each operation.
// Only named QA sessions admitted. No local fixture DB, guest route or role header.
import {createServer} from 'node:http2';
import {mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {createHash,randomUUID} from 'node:crypto';
import {reviewApi} from '../review-api.mjs';
import {workflowApi} from '../workflow-api.mjs';
import {verifyMediaTicket} from '../review-media-protocol.mjs';
import {createMediaAgent,pipeAgentResponse} from './review-media-agent.mjs';
import {cloudMedia} from './review-cloud-client.mjs';
if(process.env.APP_ENV!=='UAT'||process.env.K_SERVICE!=='review-central-uat'||process.env.GUEST_READY!=='false')throw Error('private UAT only');
const origin='https://review-central-uat-502294112869.asia-southeast1.run.app';
const media='https://review-media-uat-502294112869.asia-southeast1.run.app';
const bucket='storage/v1/b/hhc-video-review-uat-state-502294112869/o';
const env={APP_ENV:'UAT',APP_MODULES:'planner',PL_CENTRAL_REVIEW:true,SUPABASE_URL:'https://ayflfeipizrfsulerrwc.supabase.co',REVIEW_MEDIA_AGENT_ORIGIN:origin};
const deny=(status=403)=>Response.json({error:'access_denied'},{status});
const hash=text=>createHash('sha256').update(text).digest('hex');
const scopes=new Map(),sessions=new Map(),pending=new Map();
let agent,init;
async function metadata(path){
 const r=await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/'+path,
 {headers:{'Metadata-Flavor':'Google'},redirect:'error',signal:AbortSignal.timeout(5000)});
 if(!r.ok||r.headers.get('metadata-flavor')!=='Google')throw Error('metadata');
 return path==='token'?(await r.json()).access_token:await r.text();
}
async function storage(key,body){
 const path=body?'upload/'+bucket+'?uploadType=media&name='+key+'&ifGenerationMatch=0':bucket+'/'+key+'?alt=media';
 const r=await fetch('https://storage.googleapis.com/'+path,{method:body?'POST':'GET',body:body&&JSON.stringify(body),redirect:'error',
 headers:{authorization:'Bearer '+await metadata('token'),'content-type':'application/json'},signal:AbortSignal.timeout(20000)});
 if(!r.ok)throw Error('storage_'+r.status);
 return r.json();
}
const drive=cloudMedia(media,()=>metadata('identity?audience='+encodeURIComponent(media)));
async function setup(){
 const cfg=await storage('portal-config-v1.json');
 Object.assign(env,{SUPABASE_PUBLISHABLE_KEY:cfg.pk,SETUP_WORKER_KEY:cfg.commit,REVIEW_AGENT_MESSAGE_KEY:cfg.message,REVIEW_MEDIA_TICKET_KEY:cfg.ticket});
 agent=await createMediaAgent({dataDirectory:await mkdtemp(join(tmpdir(),'media-')),bindHost:'127.0.0.1',workerOrigin:origin,advertisedOrigin:origin,
  ticketSecret:cfg.ticket,agentMessageSecret:cfg.message,drive,fastPreview:true,driveReadThrough:true,
  fetch:async (url,opts)=>{
    if(url.href!==origin+'/api/internal/review-media/commit')return deny();
    const id=JSON.parse(opts.body).body.artifact_id,rec=await agent.store.get(id);
    if(rec?.state!=='commit_pending')return deny();
    // Persist video and its immutable reference before acknowledging it to the workflow.
    if(!rec.driveSource){
      const saved=await drive.save({artifact:id,kind:'source',sha:rec.sha256,size:rec.byte_size,path:agent.store.mediaPath(id)});
      const fields={driveSource:saved.source,drivePreview:saved.preview??null,previewSkipped:!saved.preview,
        preview:saved.preview?{size:saved.preview.size,width:saved.width,height:saved.height,version:randomUUID()}:null};
      const {acknowledgement,commit_envelope,...record}=rec;
      await storage('central-'+id+'.json',{...record,...fields,state:'committed'});
      await agent.store.update(id,fields);
    }
    return reviewApi(new Request(url,opts),env,url,null);
  }});
}
async function rpc(token,name,args){
 const r=await fetch(env.SUPABASE_URL+'/rest/v1/rpc/hhc_pl_lab_'+name,{method:'POST',headers:{apikey:env.SUPABASE_PUBLISHABLE_KEY,authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(args),redirect:'error',signal:AbortSignal.timeout(20000)});
 if(!r.ok)return null;
 return r.json();
}
const canRead=async(token,id)=>{
 const data=await rpc(token,'uat_review_snapshot',{target_scope:id,root_after:0,root_limit:1,reply_limit:0});
 return data?.scope?.id===id&&data.capabilities?.download===true?data.scope:null;
};
async function restore(id){
 if(await agent.store.get(id))return;
 if(!pending.has(id))pending.set(id,storage('central-'+id+'.json').then(record=>{
  if(record.artifact_id!==id||!record.driveSource)throw Error('bad_ref');
  return agent.store.create(record);
 }).finally(()=>pending.delete(id)));
 await pending.get(id);
}
async function transfer(req,url,token){
 const path=url.pathname,method=req.method;
 if(!/^\/v1\/(playback\/[a-zA-Z0-9_-]{43}|media\/[a-f0-9-]{36}(?:\/session)?|artifacts\/[a-f0-9-]{36}\/poster)$/.test(path))return deny();
 const headers={origin};
 for(const k of ['range','content-length','if-range','content-type'])if(req.headers[k])headers[k]=req.headers[k];
 const binding=hash(token);
 for(const [k,v] of sessions)if(Date.now()>=v.exp)sessions.delete(k);
 if(path.startsWith('/v1/playback/')){
   const v=sessions.get(path);
   if(!v||binding!==v.binding||!await canRead(token,v.scope))return deny();
 }else{
   const id=path.split('/')[3];
   headers.authorization=req.headers['x-ticket']||'';
   const c=await verifyMediaTicket(env,headers.authorization.slice(7),{artifact_id:id}).catch(()=>null);
   if(!c)return deny();
   if(method==='PUT'){
    if(c.action!=='upload'||c.max_bytes>268435456||Number(headers['content-length'])!==c.max_bytes||!await rpc(token,'upload_allowed',{artifact:id}))return deny();
   }else{
    const scope=await canRead(token,c.scope_id);
    if(!scope||scope.artifact_id!==id)return deny();
    await restore(id);
    if(c.action==='poster'&&path.endsWith('/poster')){
      const item=await agent.store.get(id);
      const file=agent.store.mediaPath(id);
      if(!item.posterCached){
       const ref=item.drivePreview||item.driveSource;
       await writeFile(file,Readable.fromWeb(await drive.read(ref,0,ref.size-1)),{flag:'wx'}).catch(e=>{if(e.code!=='EEXIST')throw e});
       await agent.store.update(id,{posterCached:true});
      }
    }
    if(method==='POST'&&path.endsWith('/session')){
      const r=await agent.handle(new Request(url,{method,headers}));
      if(r.ok){const x=await r.clone().json();sessions.set(new URL(x.url).pathname,{binding,scope:c.scope_id,exp:c.exp*1000})}
      return r;
    }
   }
 }
 const r=await agent.handle(new Request(url,{method,headers,body:method==='PUT'?Readable.toWeb(req):undefined,duplex:'half'}));
 if(method==='PUT'&&r.status===201){await agent.driveReady();await agent.store.removeBytes(path.split('/')[3])}
 return r;
}
async function handle(req,res){
 const u=new URL(req.url,origin),path=u.pathname,method=req.method;
 if(u.origin!==origin||req.headers.origin!==origin||req.headers['x-qa-role']||!['GET','HEAD','PUT','POST'].includes(method))return deny();
 if(path.startsWith('/guest')||path.startsWith('/uat/'))return deny(404);
 if(method==='GET'&&(/^\/(?:review\.html|(?:review|auto-refresh|api|review-annotations|review-model|admin-panel|portal)\.js|(?:tokens|review|admin)\.css|assets\/fonts\/[a-z0-9A-Z_-]+\.woff2)$/.test(path)||['/','/workflows.html'].includes(path))){
  const file=['/','/workflows.html'].includes(path)?'/portal.html':path;
  const data=await readFile('public'+file).catch(()=>null);
  const type=file.endsWith('js')?'text/javascript':file.endsWith('css')?'text/css':file.endsWith('woff2')?'font/woff2':'text/html';
  return data?new Response(data,{headers:{'content-type':type+'; charset=utf-8'}}):deny(404);
 }
 const token=req.headers['x-pl-session'];
 if(!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token||'')||token.length>8192)return deny(401);
 await (init??=setup().catch(e=>{init=null;throw e}));
 if(path.startsWith('/v1/'))return transfer(req,u,token);
 if(path==='/api/sync'&&method==='GET'){
   const id=u.searchParams.get('scope');
   if(!/^[a-f0-9-]{36}$/.test(id)||!await canRead(token,id))return deny();
   res.writeHead(200,{'content-type':'application/x-ndjson','cache-control':'no-store'});res.write('{"type":"ready"}\n');
   if(!scopes.has(id))scopes.set(id,new Set());const set=scopes.get(id);set.add(res);
   const timer=setTimeout(()=>res.end(),60000);
   res.once('close',()=>{clearTimeout(timer);set.delete(res);if(!set.size)scopes.delete(id)});
   return;
 }
 let raw='';
 if(method==='POST'){
  req.setEncoding('utf8');for await(const chunk of req){raw+=chunk;if(raw.length>65536)return deny(413)}
  if(!/^application\/json\b/.test(req.headers['content-type']||''))return deny(415);
 }else if(method!=='GET')return deny();
 if(path==='/api/reviewers'&&method==='POST'){
  const r=await fetch(env.SUPABASE_URL+'/rest/v1/rpc/hhc_pl_lab_hhc_pl_reviewers_v1',{method,headers:{apikey:env.SUPABASE_PUBLISHABLE_KEY,authorization:'Bearer '+token,'content-type':'application/json'},body:raw,redirect:'error'});
  const x=await r.json();return Response.json(r.ok?{data:x}:{error:{code:x.code}}, {status:r.status});
 }
 if(!(/^\/api\/workflows(?:\/(?:context|preview|[0-9a-f-]{36}(?:\/commands)?))?$/.test(path)||path.startsWith('/api/review/'))||path.includes('/attachments'))return deny(404);
 if(path.endsWith('/reservations')&&JSON.parse(raw).byte_size>268435456)return deny(413);
 const request=new Request(u,{method,headers:{origin,'content-type':'application/json'},body:raw||undefined});
 const out=await (path.startsWith('/api/review/')?reviewApi:workflowApi)(request,env,u,token);
 const match=path.match(/^\/api\/review\/scopes\/([a-f0-9-]{36})\/(mutations|decision|fields)$/);
 if(match&&method==='POST'&&out.ok){
  const id=match[1],x=await out.clone().json();
  const note=JSON.stringify({type:'invalidate',area:'review',scope_id:id,cursor:x.event_cursor||0,version:x.scope_version||0})+'\n';
  for(const peer of scopes.get(id)||[])if(!peer.destroyed)peer.write(note);
 }
 return out;
}
createServer(async(req,res)=>{
 try{
 const r=await handle(req,res);if(!r)return;
 res.setHeader('x-content-type-options','nosniff');res.setHeader('cache-control','no-store');
 res.setHeader('content-security-policy',"default-src 'self'; frame-ancestors 'none'; base-uri 'none'; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:");
 await pipeAgentResponse(res,r);
 }catch(e){console.error('Central UAT',e.name,e.stack?.split('\n')[1]?.match(/:[0-9]+:[0-9]+/)?.[0]);if(!res.headersSent)res.writeHead(503);res.end()}
}).listen(Number(process.env.PORT),'0.0.0.0');
