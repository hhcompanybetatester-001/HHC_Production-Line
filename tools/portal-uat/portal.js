import {reviewerPanel,guestPanel} from './admin-panel.js';
const el=id=>document.getElementById(id);
async function api(path,role,body){
 const res=await fetch(path,{method:body?'POST':'GET',headers:{'x-qa-role':role,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
 const value=await res.json();if(!res.ok&&!value.error?.code)throw Error('request failed');return value;
}
const state=()=>api('/uat/state','planner');
const command=(p,role,action,payload)=>api('/api/workflows/'+p.project+'/commands',role,{version:p.version,action,payload,request_id:crypto.randomUUID()});
reviewerPanel(el('settings'),body=>api('/uat/reviewers','admin',body));
guestPanel(el('settings'),body=>api('/uat/guest','admin',body));
const run=async fn=>{
 document.querySelector('main').inert=true;
 try{el('status').textContent='กำลังดำเนินการ…';await fn(await state());location.reload()}
 catch{el('status').textContent='ดำเนินการไม่ได้ ตรวจสถานะงานและโหลดใหม่';document.querySelector('main').inert=false}
};
el('start').onclick=()=>run(p=>command(p,'planner','start',{}));
el('new').onclick=()=>run(()=>api('/uat/new','planner',{}));
el('upload').onclick=()=>run(async p=>{
 const file=el('file').files[0],id=crypto.randomUUID();
 if(!file||!file.size||file.size>268435456)throw Error('file');
 const r=await api('/api/review/media/reservations','author',{project_id:p.project,stage_id:p.stage,id,byte_size:file.size,filename:'UAT-'+id.slice(0,8)+'.mp4'});
 const sent=await fetch('/v1/media/'+id,{method:'PUT',headers:{'x-qa-role':'author',authorization:'Bearer '+r.ticket,'content-type':'video/mp4'},body:file});
 if(!sent.ok||(await sent.json()).state!=='committed')throw Error('upload');
 await command(p,'author','submit',{stage_id:p.stage,artifact_ids:[id],review_artifact_id:id});
});
const p=await state();
el('status').textContent='โครงการ '+p.project.slice(0,6)+' · '+p.status;
el('start').disabled=p.status!=='draft';el('new').disabled=p.status==='draft';el('upload').disabled=p.status!=='active';
for(const l of p.links){
 const a=document.createElement('a');a.href='/review.html?'+new URLSearchParams(l);a.textContent='เปิดตรวจ · '+l.artifact.slice(0,8);
 el('links').append(document.createElement('p'),a)
}
