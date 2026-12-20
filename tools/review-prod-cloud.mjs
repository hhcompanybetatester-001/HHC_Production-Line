// Private Cloud Run origin. Only IAM invokers may call this service.
import {createServer} from 'node:http2';
import {mkdtemp,readFile,rm,stat} from 'node:fs/promises';
import {createWriteStream} from 'node:fs';
import {pipeline} from 'node:stream/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {cloudDriveToken} from './review-cloud-job.mjs';
import {reviewDrive} from './review-drive.mjs';
import {encodePreview} from './review-preview.mjs';
import {validateMediaProbe,ffprobe,makePoster,parseRange} from './review-media-agent.mjs';

if(process.env.APP_ENV!=='PROD'||process.env.K_SERVICE!=='review-media-prod') throw Error('production only');
const bucket='storage/v1/b/hhc-video-review-prod-state-923894571802/o';
const drive=reviewDrive('1WDX6cJrZf1gQF5qO98CAcox7YKXtD1p-',cloudDriveToken());
const chunkSize=16*1024*1024;
let processing=false;

async function metadata(path){
 const r=await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/'+path,
 {headers:{'Metadata-Flavor':'Google'},redirect:'error',signal:AbortSignal.timeout(5000)});
 if(!r.ok||r.headers.get('metadata-flavor')!=='Google')throw Error('metadata');
 return path==='token'?(await r.json()).access_token:await r.text();
}

async function object(key,body){
 const path=body?'upload/'+bucket+'?uploadType=media&name='+key+'&ifGenerationMatch=0':bucket+'/'+key+'?alt=media';
 const r=await fetch('https://storage.googleapis.com/'+path,{method:body?'POST':'GET',body,redirect:'error',
 headers:{authorization:'Bearer '+await metadata('token'),'content-type':'application/octet-stream'},signal:AbortSignal.timeout(90000)});
 if(r.status===404&&!body)return null;
 if(r.status===412&&body)return false;
 if(!r.ok)throw Error('storage_'+r.status);
 return r;
}
const sha=b=>createHash('sha256').update(b).digest('hex');
function receipt({source,probe,commit_id}){return {sha:source.sha,size:source.size,probe,commit_id}}
async function ingest(id,size,key,registry){
 const path=await mkdtemp(join(tmpdir(),'pl-'));
 const input=join(path,'source.mp4'),output=join(path,'preview.mp4'),picture=join(path,'poster.jpg');
 try{
   const hash=createHash('sha256');
   await pipeline((async function*(){
     for(let offset=0;offset<size;offset+=chunkSize){
       const r=await object(key+offset);
       if(!r)throw Error('missing_chunk');
       const bytes=Buffer.from(await r.arrayBuffer());
       if(bytes.length!==Math.min(chunkSize,size-offset))throw Error('bad_size');
       hash.update(bytes);yield bytes;
     }
   })(),createWriteStream(input,{flags:'wx',mode:0o600}));
   const digest=hash.digest('hex');
   if(registry){
     if(registry.source.sha!==digest)throw Error('conflict');
     return receipt(registry);
   }
   const probe=validateMediaProbe(await ffprobe(input));
   await makePoster(input,picture);
   const poster=(await readFile(picture)).toString('base64');
   if(poster.length>1048576)throw Error('poster_size');
   const source=await drive.save({artifact:id,kind:'source',path:input,size,sha:digest});
   let preview=null;
   if(probe.duration_ms<=600000 && Math.max(probe.width,probe.height)<=1920 && probe.fps_num<=60*probe.fps_den){
     try{
       await encodePreview(input,output,probe);
       const p=validateMediaProbe(await ffprobe(output)),n=(await stat(output)).size;
       if(n<size&&p.audio_codec===probe.audio_codec&&p.fps_num*probe.fps_den===probe.fps_num*p.fps_den&&
          Math.abs(p.duration_ms-probe.duration_ms)<=Math.max(2,500*probe.fps_den/probe.fps_num)&&
          Math.abs(probe.width*p.height/(probe.height*p.width)-1)<0.01)
         preview=await drive.save({artifact:id,kind:'preview',path:output,size:n});
     }catch{console.warn('original_only')}
   }
   const record={source,preview,poster,probe,commit_id:randomUUID()};
   if(!await object('record-'+id,JSON.stringify(record)))throw Error('conflict');
   return receipt(record);
 }finally{await rm(path,{recursive:true,force:true})}
}
async function handle(req,res){
 const end=(status,data)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(data??{}))};
 res.setHeader('cache-control','no-store');
 const m=/^\/media\/([0-9a-f-]{36})\/(part|source|preview|poster)$/.exec(req.url);
 if(!m)return end(404);
 const [,id,kind]=m;
 if(req.method==='PUT'&&kind==='part'){
   const size=Number(req.headers['x-total']),offset=Number(req.headers['x-offset']);
   if(!Number.isSafeInteger(size)||size<1||size>2147483648||!Number.isSafeInteger(offset)||offset%chunkSize||offset<0||offset>=size)return end(400);
   const key='transient-'+id+'-',count=Math.min(size-offset,chunkSize);
   const parts=[];let len=0;
   for await(const chunk of req){len+=chunk.length;if(len>count)return end(413);parts.push(chunk)}
   if(len!==count)return end(400);
   const part=Buffer.concat(parts);
   if(!await object(key+offset,part)){
     const prior=await object(key+offset);
     if(!prior||sha(Buffer.from(await prior.arrayBuffer()))!==sha(part))return end(409);
   }
   if(offset+len<size)return end(202,{state:'partial'});
   if(processing)return end(429);
   processing=true;
   res.writeHead(200,{'content-type':'application/json'});res.write(' ');
   const beat=setInterval(()=>res.write(' '),10000);
   try{
     const prior=await object('record-'+id);
     res.end(JSON.stringify(await ingest(id,size,key,prior?await prior.json():null)));
   }catch(e){
     console.error(/^(storage_\d+|drive_\w+|missing_chunk|conflict|bad_size|media_\w+|identity_denied)$/.test(e.message)?e.message:'media_failed');
     res.end('{"error":"invalid_media"}');
   }finally{processing=false;clearInterval(beat)}
   return;
 }
 if(!['GET','HEAD'].includes(req.method)||kind==='part')return end(405);
 const row=await object('record-'+id);
 if(!row)return end(404);
 const data=await row.json();
 if(req.headers['x-source-sha']!==data.source.sha)return end(403);
 if(kind==='poster'){res.writeHead(200,{'content-type':'image/jpeg'});return res.end(Buffer.from(data.poster,'base64'))}
 const ref=kind==='preview'&&data.preview?data.preview:data.source;
 const range=parseRange(req.headers.range,ref.size);
 if(range===false){res.setHeader('content-range','bytes */'+ref.size);return end(416)}
 const {start,end:last}=range||{start:0,end:ref.size-1};
 const headers={'content-type':'video/mp4','accept-ranges':'bytes','content-length':String(last-start+1)};
 if(range)headers['content-range']='bytes '+start+'-'+last+'/'+ref.size;
 const body=req.method==='GET'?await drive.read(ref,start,last):null;
 res.writeHead(range?206:200,headers);
 if(body)await pipeline(body,res);else res.end();
}
createServer((req,res)=>handle(req,res).catch(()=>{if(res.headersSent)res.destroy();else{res.writeHead(502);res.end()}})).listen(Number(process.env.PORT||8080));
