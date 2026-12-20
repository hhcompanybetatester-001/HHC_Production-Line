// Use on each network with the temporary private QA launcher running locally.
// Only reads a completed synthetic two-version project. Never print a playback URL.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
const local='http://127.0.0.1:47614';
const get=async(path,options={})=>{
 const r=await fetch(local+path,{...options,redirect:'error',signal:AbortSignal.timeout(30000)});
 assert(r.ok,'QA endpoint '+r.status);
 return r.json();
};
const entry=(await get('/api/workflows')).projects.find(x=>x.status==='closed');
assert(entry,'No completed project');
const project=await get('/api/workflows/'+entry.id);
const stage=project.runtime.stages.find(s=>s.submissions?.length>=2);
assert(stage,'No pair');
async function readClip(sub){
 const params=new URLSearchParams({project:entry.id,stage:stage.id,submission:sub.id,artifact:sub.review_artifact_id});
 const {scope}=await get('/api/review/resolve?'+params);
 const ticket=await get('/api/review/scopes/'+scope.id+'/media-ticket',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'stream'})});
 const {url}=await get('/v1/media/'+ticket.artifact_id+'/session',{method:'POST',headers:{authorization:'Bearer '+ticket.ticket}});
 if(!url.startsWith(local+'/v1/playback/'))throw Error('Invalid media origin');
 const now=performance.now();
 const res=await fetch(url,{headers:{range:'bytes=0-1048575'},redirect:'error',signal:AbortSignal.timeout(30000)});
 assert.equal(res.status,206);
 const reader=res.body.getReader(),digest=createHash('sha256');
 let bytes=0,first;
 for(;;){
   const {done,value}=await reader.read();if(done)break;
   first??=performance.now();bytes+=value.length;digest.update(value);
 }
 assert.equal(bytes,1048576);
 const wrong=new URL(url);wrong.port='47616';
 const blocked=await fetch(wrong,{headers:{range:'bytes=0-0'},redirect:'error'});
 assert.equal(blocked.status,403);
 return {sha:digest.digest('hex'),version:scope.revision_number,first_ms:Math.round(first-now),bytes};
}
const data=await Promise.all(stage.submissions.slice(-2).map(readClip));
assert.notEqual(data[0].sha,data[1].sha);
console.table(data.map(({sha,...info})=>info));
console.log('Two different video streams. Both blocked for a different account.');