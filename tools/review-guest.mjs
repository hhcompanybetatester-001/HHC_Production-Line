// No public entry point in UAT. A deployment gate and an admin switch must both be on.
import {randomBytes,createHash,randomUUID} from 'node:crypto';
const digest=raw=>createHash('sha256').update(raw).digest('hex');
export async function guestRouter({path,method,body,admin,ready,state,persist,records,drive,token,now=Date.now()}){
 const reject=()=>Response.json({error:'unavailable'},{status:404});
 const event=(type,id)=>{state.events.push({type,id,at:now});state.events=state.events.slice(-500)};
 const find=id=>records.find(r=>r.artifact_id===id&&r.drivePreview);
 if(path==='/uat/guest'){
   if(!admin||method!=='POST')return reject();
   const view=()=>({enabled:ready&&state.enabled,ready,version:state.version,
    available:records.map(r=>r.artifact_id),shares:state.shares.map(({hash,...s})=>s),feedback:state.feedback,events:state.events.slice(-20)});
   if(!body.action)return Response.json(view());
   if(!ready||state.version!==body.version)return reject();
   let link;
   if(body.action==='toggle'&&typeof body.enabled==='boolean'){
     state.enabled=body.enabled;
     if(!body.enabled)for(const s of state.shares)s.revoked=true;
     event(body.enabled?'enable':'disable',null);
   }else if(body.action==='revoke'){
     const share=state.shares.find(s=>s.id===body.id);if(!share)return reject();
     share.revoked=true;event('revoke',share.id);
   }else if(state.enabled&&body.action==='create'&&find(body.artifact)&&[1,24,72].includes(body.hours)){
     const raw=randomBytes(32).toString('base64url'),id=randomUUID();
     state.shares.push({id,artifact:body.artifact,hash:digest(raw),expires:now+body.hours*3600000,revoked:false});
     event('create',id);link='/guest.html#'+raw;
   }else return reject();
   state.version++;await persist();return Response.json({...view(),link});
 }
 if(!ready||!state.enabled||!token||!/^[\w-]{43}$/.test(token))return reject();
 const share=state.shares.find(s=>s.hash===digest(token)&&!s.revoked&&s.expires>now);
 if(!share)return reject();
 const record=find(share.artifact);
 if(!record)return reject();
 const id=share.id;
 if(path==='/guest/video'&&method==='GET'){
   const preview=record.drivePreview;
   if(state.events.filter(e=>e.id===id&&e.type==='view'&&now-e.at<60000).length>=10)return reject();
   event('view',id);await persist();
   return new Response(await drive.read(preview,0,preview.size-1),{headers:{'content-type':'video/mp4','cache-control':'private,no-store'}});
 }
 if(path==='/guest/comment'&&method==='POST'&&typeof body?.text==='string'&&body.text.trim()&&body.text.length<=1000&&
    Number.isSafeInteger(body.ms)&&body.ms>=0&&body.ms<=record.probe.duration_ms&&
    state.feedback.filter(f=>f.id===id).length<100&&state.feedback.filter(f=>f.id===id&&now-f.at<60000).length<10){
   state.feedback.push({id,text:body.text.trim(),ms:body.ms,at:now,artifact:share.artifact});
   event('comment',id);await persist();return Response.json({ok:true});
 }
 return reject();
}
