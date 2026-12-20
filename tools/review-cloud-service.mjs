// Private IAM-only, service-to-service UAT origin. Never expose this directly to the browser.
import {createServer} from 'node:http2';
import {createWriteStream} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {pipeline} from 'node:stream/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {reviewDrive} from './review-drive.mjs';
import {cloudDriveToken,processPreview} from './review-cloud-job.mjs';
import {parseRange,ffprobe,validateMediaProbe} from './review-media-agent.mjs';
const folder='1iKmyupTpT_DW4c9RYidmnwFw_XLyYOv-';
const max=256*1024*1024;
export function service(drive){
  return createServer(async(req,res)=>{
    const end=(code,body={})=>{res.writeHead(code,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(body))};
    try{
      if(req.method==='GET' && req.url==='/healthz')return end(200,{environment:'UAT'});
      const match=/^\/v1\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\/(source|preview)$/.exec(req.url);
      if(!match)return end(404);
      const [,artifact,kind]=match;
      const sha=req.headers['x-review-sha256'],size=Number(req.headers['x-review-size']);
      if(!/^[a-f0-9]{64}$/.test(sha??'') || !Number.isSafeInteger(size)||size<1||size>max)return end(400);
      if(req.method==='GET'){
        const ref={id:req.headers['x-review-id'],tag:artifact+'-'+kind+'-'+sha.slice(0,16),sha,size};
        if(!/^[A-Za-z0-9_-]{8,200}$/.test(ref.id??''))return end(400);
        const range=parseRange(req.headers.range,size);
        if(range===false)return end(416);
        const {start,end:last}=range??{start:0,end:size-1};
        const body=await drive.read(ref,start,last);
        res.writeHead(range?206:200,{'content-type':'video/mp4','accept-ranges':'bytes','content-length':last-start+1,
          'cache-control':'private, no-store',...(range?{'content-range':'bytes '+start+'-'+last+'/'+size}:{})});
        return await pipeline(body,res);
      }
      if(req.method!=='PUT'||kind!=='source'||req.headers['content-type']!=='video/mp4')return end(405);
      const dir=await mkdtemp(join(tmpdir(),'ingest-'));
      try{
        const input=join(dir,'upload.mp4'),hash=createHash('sha256');
        let count=0;
        await pipeline(req,async function*(parts){
          for await(const part of parts){
            if((count+=part.length)>size)throw Error('oversize');
            hash.update(part);yield part;
          }
        },createWriteStream(input,{flags:'wx',mode:0o600}));
        if(count!==size||hash.digest('hex')!==sha)return end(422);
        let info;
        try{info=validateMediaProbe(await ffprobe(input))}catch{return end(422)}
        if(info.duration_ms>600000||Math.max(info.width,info.height)>1920||Math.min(info.width,info.height)>1080||
          info.fps_num>60*info.fps_den)return end(422);
        const source=await drive.save({artifact,kind,path:input,size,sha});
        const result=await processPreview({artifact,ref:source},drive);
        end(201,{source,...result});
      }finally{await rm(dir,{recursive:true,force:true})}
    }catch{if(res.headersSent)res.destroy();else end(502)}
  });
}
if(import.meta.url===pathToFileURL(process.argv[1]??'').href){
  if(process.env.APP_ENV!=='UAT'||process.env.K_SERVICE!=='review-media-uat')throw Error('uat_only');
  service(reviewDrive(folder,cloudDriveToken())).listen(Number(process.env.PORT),'0.0.0.0');
}
