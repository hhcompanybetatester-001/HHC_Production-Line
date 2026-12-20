import {reviewerPanel,guestPanel} from './admin-panel.js';
const el=id=>document.getElementById(id), projects=el('projects'),msg=el('status');
const add=(tag,text,parent=projects)=>{const n=document.createElement(tag);n.textContent=text;parent.append(n);return n};
async function api(path,body){
 const r=await fetch('/api/'+path,{method:body?'POST':'GET',headers:{'content-type':'application/json'},body:body&&JSON.stringify(body)});
 if(!r.ok)throw Error('โหลดข้อมูลไม่ได้ กรุณาตรวจสิทธิ์และโหลดใหม่');
 return r.json();
}
async function run(fn){
 projects.inert=true;msg.textContent='กำลังบันทึก…';
 try{await fn();location.reload()}catch(e){msg.textContent=e.message;projects.inert=false}
}
const command=(id,version,action,payload)=>api('workflows/'+id+'/commands',{version,action,payload,request_id:crypto.randomUUID()});
async function boot(){
 const me=await api('workflows/context');
 el('account').textContent=me.profile.full_name+' · ใช้เฉพาะคลิปจำลอง';
 if(me.profile.username==='admin'){
   reviewerPanel(el('settings'),async body=>{
     const r=await fetch('/api/reviewers',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({change_set:body})});
     return r.json();
   });
   guestPanel(el('settings'));return;
 }
 add('h2','โครงการตรวจวิดีโอ');
 if(me.can_create){
   const pick=(text)=>{const l=add('label',text+' '),s=add('select','',l);s.add(new Option('เลือกผู้รับผิดชอบ',''));for(const p of me.people)s.add(new Option(p.full_name,p.user_id));return s};
   const author=pick('ผู้ส่งงาน'),review=pick('ผู้ตรวจหลัก');
   add('button','สร้างโครงการร่าง').onclick=()=>run(async()=>{
    if(!author.value||!review.value||author.value===review.value)throw Error('เลือกผู้ส่งงานและผู้ตรวจคนละคน');
    const id=crypto.randomUUID(),day=n=>new Date(Date.now()+n*86400000).toISOString().slice(0,10);
    const config={title:'ตรวจ Draft '+id.slice(0,6),brief:'คลิปทดสอบ',starts_on:day(1),delivery_on:day(12),timezone:'Asia/Bangkok',cutoff:'23:59',day_policy:{mode:'calendar',weekdays:[1,2,3,4,5],holidays:[]},
    stages:[{id:crypto.randomUUID(),title:'ตรวจคลิป',brief:'ตรวจฉบับที่ส่ง',deliverable:'MP4',submission_kind:'file',review_video:true,assignee_id:author.value,work_weight:1,review_weight:1,min_work_days:1,min_review_days:1,manual_work_due:false,manual_review_due:false,work_due:null,review_due:null,reviewers:[{id:crypto.randomUUID(),reviewer_id:review.value,backup_id:null}]}]};
    await command(id,0,'create',{config});
   });
 }
 const data=await api('workflows'),list=data.projects||data.items||[];
 if(!list.length)add('p','ไม่มีงานที่ได้รับมอบหมาย');
 for(const entry of list){
  const id=entry.id,p=await api('workflows/'+id);
  add('h3',entry.title);
  if(p.status==='draft'&&me.can_create)add('button','เริ่มโครงการ').onclick=()=>run(()=>command(id,p.version,'start',{}));
  for(const s of p.runtime?.stages||[]){
   const stage=p.plan?.stages?.find(x=>x.id===s.id);
   if(stage?.review_video&&stage.assignee_id===me.profile.user_id&&['assigned','returned'].includes(s.status)){
    const file=add('input','');file.type='file';file.accept='video/mp4';
    add('button','ส่ง Draft').onclick=()=>run(async()=>{
     const f=file.files[0],aid=crypto.randomUUID();
     if(!f||!f.size||f.size>268435456)throw Error('เลือก MP4 ขนาดไม่เกิน 256 MiB');
     const result=await api('review/media/reservations',{id:aid,project_id:id,stage_id:s.id,filename:f.name,byte_size:f.size});
     const up=await fetch('/v1/media/'+aid,{method:'PUT',headers:{authorization:'Bearer '+result.ticket,'content-type':'video/mp4'},body:f});
     if(up.status!==201)throw Error('ยังบันทึกวิดีโอไม่สำเร็จ กรุณาตรวจสถานะก่อนส่งซ้ำ');
     await command(id,p.version,'submit',{stage_id:s.id,artifact_ids:[aid],review_artifact_id:aid});
    });
   }
   for(const sub of s.submissions||[])if(sub.review_artifact_id){
    const link=add('a','เปิดตรวจฉบับที่ '+sub.revision);link.href='/review.html?'+new URLSearchParams({project:id,submission:sub.id,stage:s.id,artifact:sub.review_artifact_id});add('br','');
   }
  }
 }
}
boot().catch(e=>msg.textContent=e.message);
