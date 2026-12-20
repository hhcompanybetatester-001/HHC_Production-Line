import {verifyMediaTicket} from './review-media-protocol.mjs';
const service='https://review-media-prod-923894571802.asia-southeast1.run.app';
const origin='https://hhc-production-line.hhc-admin.workers.dev';
const audience='//iam.googleapis.com/projects/923894571802/locations/global/workloadIdentityPools/review-edge-prod/providers/pl-worker';
const bytes=s=>new TextEncoder().encode(s);
const decode=s=>Uint8Array.from(atob(s.replaceAll('-','+').replaceAll('_','/')),v=>v.charCodeAt(0));
const encode=b=>btoa(String.fromCharCode(...new Uint8Array(b))).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
const part=o=>encode(bytes(JSON.stringify(o)));
let cached;
async function exchange(url,body,auth){
 const r=await fetch(url,{method:'POST',redirect:'manual',headers:{'content-type':'application/json',...auth},body:JSON.stringify(body),signal:AbortSignal.timeout(12000)});
 if(!r.ok)throw Error((auth?'identity':'exchange')+' '+r.status);
 return r.json();
}
async function identity(env){
 if(cached && cached.until>Date.now())return cached.token;
 const alg='RSASSA-PKCS1-v1_5';
 const key=await crypto.subtle.importKey('pkcs8',decode(env.PL_WIF_PRIVATE),{name:alg,hash:'SHA-256'},false,['sign']);
 const now=Math.floor(Date.now()/1000);
 const head=part({alg:'RS256',kid:'pl1',typ:'JWT'})+'.'+part({iss:origin,aud:'https:'+audience,sub:'hhc-production-line',iat:now-5,exp:now+270});
 const subjectToken=head+'.'+encode(await crypto.subtle.sign(alg,key,bytes(head)));
 const sts=await exchange('https://sts.googleapis.com/v1/token',{audience,subjectToken,
  grantType:'urn:ietf:params:oauth:grant-type:token-exchange',requestedTokenType:'urn:ietf:params:oauth:token-type:access_token',
  scope:'https://www.googleapis.com/auth/cloud-platform',subjectTokenType:'urn:ietf:params:oauth:token-type:jwt'});
 const {token}=await exchange('https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/review-invoke-prod@hhc-video-review-prod.iam.gserviceaccount.com:generateIdToken',
  {audience:service,includeEmail:true},{authorization:'Bearer '+sts.access_token});
 if(!token)throw Error('identity');
 cached={token,until:Date.now()+2700000};return token;
}

const privacy={'cache-control':'private, no-store','x-content-type-options':'nosniff','cross-origin-resource-policy':'same-origin','referrer-policy':'no-referrer'};
const reply=(status,data={error:'media_unavailable'})=>Response.json(data,{status,headers:privacy});
const block=16*1024*1024;

async function sealed(env,session,text,open=false){
 const hash=await crypto.subtle.digest('SHA-256',bytes('pl-playback/v1:'+env.REVIEW_MEDIA_TICKET_KEY));
 const key=await crypto.subtle.importKey('raw',hash,'AES-GCM',false,['encrypt','decrypt']);
 const raw=open?decode(text):null;
 const iv=open?raw.slice(0,12):crypto.getRandomValues(new Uint8Array(12));
 const params={name:'AES-GCM',iv,additionalData:bytes(session)};
 if(open)return new TextDecoder().decode(await crypto.subtle.decrypt(params,key,raw.slice(12)));
 const cipher=await crypto.subtle.encrypt(params,key,bytes(text));
 return encode([...iv,...new Uint8Array(cipher)]);
}
async function media(request,env,actor){
 const url=new URL(request.url),method=request.method,h=request.headers;
 if(!actor||env.APP_ENV!=='PROD'||env.REVIEW_ENABLED!=='true'||env.HUB_SSO_ENABLED!=='true'||url.origin!==origin)return reply(401);
 const sid=/(?:^|;\s*)__Host-pl_sso=([^;]+)/.exec(h.get('cookie')||'')?.[1];
 if(!sid||!env.PL_MEDIA_COMMIT_KEY||!env.PL_WIF_PRIVATE||!env.REVIEW_MEDIA_TICKET_KEY)return reply(401);
 if((h.has('origin')&&h.get('origin')!==origin)||(['POST','PUT'].includes(method)&&h.get('origin')!==origin)||
   (h.has('sec-fetch-site')&&!['same-origin','none'].includes(h.get('sec-fetch-site'))))return reply(403);
 const rpc=async(name,body,extra={})=>{
   const r=await fetch(new URL('/rest/v1/rpc/'+name,env.SUPABASE_URL),{method:'POST',redirect:'manual',
    headers:{'content-type':'application/json',apikey:env.SUPABASE_PUBLISHABLE_KEY,authorization:'Bearer '+actor,...extra},
    body:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
   if(!r.ok)return null;
   return r.json();
 };
 const play=/^\/v1\/playback\/([\w-]{64,2400})$/.exec(url.pathname);
 const route=/^\/v1\/(media|artifacts)\/([a-f0-9-]{36})(\/poster|\/session)?$/.exec(url.pathname);
 if(!route&&!play)return reply(404);
 let ticket=h.get('authorization')?.match(/^Bearer ([\w.-]+)$/)?.[1],claims;
 try{
   if(play)ticket=await sealed(env,sid,play[1],true);
   claims=await verifyMediaTicket(env,ticket,{artifact_id:route?.[2]});
 }catch{return reply(403)}
 const {action,artifact_id:id,max_bytes:size}=claims;
 const base=service+'/media/'+id+'/';
 if(action==='upload'){
   if(!route||route[1]!=='media'||route[3]||method!=='PUT'||h.get('content-type')!=='video/mp4')return reply(403);
   const offset=Number(h.get('x-pl-offset')||0);
   if(!Number.isSafeInteger(offset)||offset%block||offset<0||offset>=size||Number(h.get('content-length'))!==Math.min(block,size-offset))return reply(400);
   if(await rpc('hhc_pl_media_can_upload',{target_artifact:id,expected_size:size})!==true)return reply(403);
   const r=await fetch(base+'part',{method:'PUT',redirect:'manual',headers:{authorization:'Bearer '+await identity(env),
    'content-type':'video/mp4','x-offset':String(offset),'x-total':String(size)},body:request.body});
   if(!r.ok)return reply([409,429,413].includes(r.status)?r.status:502);
   if(offset+block<size)return r.status===202?reply(202,{state:'partial'}):reply(502);
   const result=await r.json();
   if(result.size!==size||!result.probe||!result.commit_id||!/^[a-f0-9]{64}$/.test(result.sha))return reply(422);
   const saved=await rpc('hhc_pl_media_commit',{target_artifact:id,commit_id:result.commit_id,verified_sha256_hex:result.sha,
    verified_byte_size:size,probe:result.probe},{'x-review-media-key':env.PL_MEDIA_COMMIT_KEY});
   if(saved?.id!==id||saved.media_state!=='committed'||saved.sha256_hex!==result.sha)return reply(409);
   return reply(201,{state:'committed',artifact_id:id,byte_size:size,sha256:result.sha});
 }
 const poster=action==='poster';
 if(poster?(!route||route[1]!=='artifacts'||route[3]!=='/poster'||method!=='GET'):
    (!['stream','download'].includes(action)||(play?!['GET','HEAD'].includes(method):route[1]!=='media'||route[3]!=='/session'||method!=='POST')))return reply(403);
 const snap=await rpc('uat_review_snapshot',{target_scope:claims.scope_id,root_after:0,root_limit:1,reply_limit:0});
 if(snap?.capabilities?.download!==true||snap.scope?.artifact_id!==id||snap.scope?.media?.sha256_hex!==claims.sha256||
    snap.scope.media.uploaded!==true||snap.scope.media.media_state!=='committed')return reply(403);
 if(!play&&!poster)return reply(201,{url:origin+'/v1/playback/'+await sealed(env,sid,ticket),expires_at:claims.exp});
 const headers={authorization:'Bearer '+await identity(env),'x-source-sha':claims.sha256};
 if(!poster&&h.has('range'))headers.range=h.get('range');
 const r=await fetch(base+(poster?'poster':action==='stream'?'preview':'source'),{method,headers,redirect:'manual',cache:'no-store'});
 if(![200,206,416].includes(r.status))return reply(502);
 const out=new Headers(privacy);
 for(const name of ['content-type','content-length','accept-ranges','content-range'])if(r.headers.has(name))out.set(name,r.headers.get(name));
 if(action==='download')out.set('content-disposition','attachment; filename="draft.mp4"');
 return new Response(r.body,{status:r.status,headers:out});
}
export async function productionMedia(request,env,actor){
 try{return await media(request,env,actor)}catch{return reply(503)}
}
