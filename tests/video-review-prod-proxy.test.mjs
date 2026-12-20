import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {signMediaTicket} from '../review-media-protocol.mjs';
import {productionMedia} from '../review-prod-proxy.mjs';

const origin='https://hhc-production-line.hhc-admin.workers.dev';
const id=crypto.randomUUID(), sha='1'.repeat(64);
const env={APP_ENV:'PROD',SUPABASE_URL:'https://db.invalid',SUPABASE_PUBLISHABLE_KEY:'publishable',
 REVIEW_MEDIA_TICKET_KEY:'T'.repeat(64),PL_MEDIA_COMMIT_KEY:'K'.repeat(64),HUB_SSO_ENABLED:'true',REVIEW_ENABLED:'true',
 PL_WIF_PRIVATE:generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'der'}).toString('base64')};
const signed=async action=>signMediaTicket(env,{artifact_id:id,project_id:crypto.randomUUID(),stage_id:crypto.randomUUID(),
 scope_id:action==='upload'?null:crypto.randomUUID(),submission_id:action==='upload'?null:crypto.randomUUID(),
 round_id:action==='upload'?null:crypto.randomUUID(),revision_number:action==='upload'?null:1,
 nonce:crypto.randomUUID(),max_bytes:4,sha256:action==='upload'?null:sha,action,exp:Math.floor(Date.now()/1000)+120});
const send=(path,method,token,cookie='one',actor='employee',extra={})=>productionMedia(new Request(new URL(path,origin),
 {method,headers:{origin,cookie:'__Host-pl_sso='+cookie,authorization:'Bearer '+token,...extra},
 ...(method==='PUT'?{body:'test'}:{})}),env,actor);
const url='/v1/media/'+id;
test('media requires Hub, correct origin and signed action',async()=>{
 const token=await signed('stream');
 assert.equal((await send(url+'/session','POST',token,'one',null)).status,401);
 assert.equal((await send(url+'/session','POST',token,'one','x',{origin:'https://outside.invalid'})).status,403);
 assert.equal((await send(url+'/session','POST',await signed('upload'))).status,403);
 assert.equal((await send(url+'/session','POST','invalid')).status,403);
});
test('review playback bound to Hub session, permission rechecked on range and upload',async t=>{
 let allowed=true,commit=false,cloud=0;
 t.mock.method(globalThis,'fetch',async (raw,o)=>{
 const u=new URL(raw),h=new Headers(o.headers);
 assert.equal(o.redirect,'manual');
 if(u.hostname==='db.invalid'){
   assert.equal(h.get('authorization'),'Bearer employee');
   if(u.pathname.endsWith('can_upload'))return Response.json(allowed);
   if(u.pathname.endsWith('media_commit')){
     assert.equal(h.get('x-review-media-key'),env.PL_MEDIA_COMMIT_KEY);
     commit=true;return Response.json({id,media_state:'committed',sha256_hex:sha});
   }
   return Response.json({capabilities:{download:allowed},scope:{artifact_id:id,media:{sha256_hex:sha,uploaded:true,media_state:'committed'}}});
 }
 assert.equal(h.get('cookie'),null);assert.equal(h.get('x-review-media-key'),null);
 if(u.host==='sts.googleapis.com')return Response.json({access_token:'mock'});
 if(u.host==='iamcredentials.googleapis.com')return Response.json({token:'private'});
 assert.equal(h.get('authorization'),'Bearer private');
 cloud++;
 if(o.method==='PUT')return Response.json({sha,size:4,probe:{},commit_id:crypto.randomUUID()});
 assert.equal(h.get('range'),'bytes=0-1');assert.equal(h.get('x-source-sha'),sha);
 return new Response('ab',{status:206,headers:{'content-range':'bytes 0-1/4','set-cookie':'never'}});
 });
 const stream=await signed('stream'),upload=await signed('upload');
 const session=await send(url+'/session','POST',stream);
 assert.equal(session.status,201);
 const {url:link}=await session.json();assert.ok(!link.includes(stream));
 const get=c=>send(link,'GET','',''+c,'employee',{range:'bytes=0-1'});
 assert.equal((await get('two')).status,403);
 const r=await get('one');assert.equal(r.status,206);assert.equal(r.headers.has('set-cookie'),false);
 assert.equal(await r.text(),'ab');
 allowed=false;
 assert.equal((await get('one')).status,403);
 const put=()=>send(url,'PUT',upload,'one','employee',{'content-length':'4','content-type':'video/mp4'});
 assert.equal((await put()).status,403);
 assert.equal(cloud,1);allowed=true;
 assert.equal((await put()).status,201);assert.equal(commit,true);assert.equal(cloud,2);
});