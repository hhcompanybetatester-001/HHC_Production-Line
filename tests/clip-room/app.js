'use strict';
const el=id=>document.getElementById(id);
const roles={calendar:'ผู้ดูแลปฏิทิน',planner:'ผู้วางแผน',pod:'ทีมถ่ายทำ',editor:'ผู้ตัดต่อ',lead:'หัวหน้าทีม'};
const stages={video_pod:'ร่างบท',footage:'ภาพถ่ายทำ',editor:'คลิปตัดต่อ'};
const verbs={save:'บันทึกวันลงคลิป',assign:'มอบหมายงาน',submit:'ส่ง',return:'ขอแก้ไข',approve:'อนุมัติ'};
const dateLabel=(day,options)=>new Date(day+'T12:00:00+07:00').toLocaleDateString('th-TH',
  {...options,timeZone:'Asia/Bangkok',calendar:'buddhist'});
const longDate=day=>dateLabel(day,{day:'numeric',month:'long',year:'numeric'});
const text=(id,s)=>{el(id).textContent=s;};
let view, selection, busy=false;
for(const [key,name] of Object.entries(roles)) el('role').add(new Option(name,key));

function make(tag,value) {
  const node=document.createElement(tag);
  node.textContent=value;
  return node;
}
function button(id,label,fn,primary=false) {
  const b=make('button',label);
  b.id=id;
  if(primary) b.className='primary';
  b.addEventListener('click',fn);
  el('buttons').append(b);
}
function describe({stage,revision,action}) {
  if(!stage) return verbs[action];
  if(stage==='footage') return 'ส่งภาพให้ผู้ตัดต่อ';
  return verbs[action]+stages[stage]+' ฉบับ '+revision;
}
function paint(moveFocus=false) {
  const step=view.next;
  const role=el('role').value;
  const editable=!view.day && role==='calendar';
  const day=view.day||selection;
  el('studio').hidden=false;
  el('role').disabled=el('end').disabled=false;
  text('calendar',view.day?'กำหนดลงคลิป':'เลือกวันลงคลิป');
  text('range',longDate(view.days[0])+' ถึง '+longDate(view.days.at(-1)));
  el('days').replaceChildren();
  for(const [i,d] of view.days.entries()) {
    const b=make('button',dateLabel(d,{weekday:'short'}));
    b.id='day'+i;
    b.append(make('b',Number(d.slice(-2))),make('span',dateLabel(d,{month:'short'})));
    b.setAttribute('aria-label',longDate(d));
    b.setAttribute('aria-pressed',String(d===day));
    b.disabled=!editable;
    b.onclick=()=>{selection=d;paint();el('day'+i).focus({preventScroll:true});};
    el('days').append(b);
  }
  text('date',longDate(day)+' · เวลาไทย');
  text('title',view.title);
  text('clipState',view.approved?'อนุมัติแล้ว · ยังไม่โพสต์':!view.day?'เลือกแล้ว รอบันทึก':view.version===1?'รอมอบหมาย':'กำลังผลิต');
  el('history').replaceChildren();
  for(const event of view.trail.slice().reverse()) {
    const li=make('li','');
    li.append(make('strong',describe(event)),make('span',roles[event.role]));
    el('history').append(li);
  }
  if(!view.trail.length) el('history').append(make('li','ยังไม่มีรายการ บันทึกวันลงคลิปเพื่อเริ่มงาน'));
  el('buttons').replaceChildren();
  const current=step.role===role;
  text('count',current?'1 งาน':'0 งาน');
  if(view.approved) {
    text('phase','เสร็จสิ้นการผลิต');
    text('goal','อนุมัติคลิปฉบับ '+view.approved+' แล้ว');
    text('hint','คงวันลงคลิป '+longDate(day)+' ในปฏิทินจำลอง ยังไม่ได้เผยแพร่คลิป');
    button('finish','จบการซ้อมและล้างตัวอย่าง',closeRoom,true);
  } else if(!current) {
    text('phase','ไม่มีงานที่ต้องทำในบทบาทนี้');
    text('goal','ขั้นต่อไปเป็นงานของ'+roles[step.role]);
    text('hint','สลับบทบาทเพื่อทำขั้นต่อไปในคลิปเดิม');
    button('switch','สลับเป็น'+roles[step.role],()=>{el('role').value=step.role;paint(true);},true);
  } else {
    text('phase',step.stage?'งานผลิต · '+stages[step.stage]:'เตรียมงาน');
    const feedback=step.feedback?'หัวหน้าทีมขอให้'+step.feedback+' ตัวอย่างนี้ปรับแล้ว':null;
    const [heading,help]={
      calendar:['ลงแผนวิดีโอสั้น','เลือกวันในปฏิทิน แล้วบันทึกเพื่อส่งแผนให้ผู้วางแผน'],
      planner:['มอบหมายคลิปจากปฏิทิน','ให้ทีมถ่ายทำส่งบทและภาพ ผู้ตัดต่อส่งคลิป และหัวหน้าทีมตรวจงาน'],
      pod:step.stage==='footage'?['ส่งภาพให้ผู้ตัดต่อ','ร่างบทผ่านแล้ว ยืนยันว่าภาพตัวอย่างพร้อมสำหรับตัดต่อ']:
        ['ส่งร่างบทฉบับ '+step.revision,feedback||'ร่างตัวอย่างพาชมการเตรียมฉากและการถ่ายทำภายในสตูดิโอ'],
      editor:['ส่งคลิปฉบับ '+step.revision,feedback||'ใช้ข้อความตัวอย่างแทนคลิปตัดต่อเพื่อส่งให้หัวหน้าทีมตรวจ'],
      lead:['ตรวจ'+stages[step.stage]+' ฉบับ '+step.revision,
        (step.revision>1?'ฉบับนี้ย่อช่วงเปิดเรื่องแล้ว ':'')+'เลือกขอแก้ไขเพื่อให้ย่อช่วงเปิดเรื่อง หรืออนุมัติฉบับนี้']
    }[role];
    text('goal',heading);
    text('hint',help);
    for(const action of step.actions) {
      const label=action==='save'?'บันทึก '+longDate(day):action==='submit'?
        (step.stage==='footage'?'ยืนยันส่งภาพ':step.feedback?'ส่งฉบับแก้ไข':'ส่งให้ตรวจ'):verbs[action];
      button(action,label,()=>change(action),action!=='return');
    }
  }
  if(moveFocus) el('buttons').firstElementChild?.focus();
}
function lock() {
  busy=true;
  document.querySelectorAll('header button,main button,main select').forEach(b=>{b.disabled=true;});
}
async function request(path,body) {
  const response=await fetch(path,body?{method:'POST',headers:{'Content-Type':'application/json','X-Trial':'clip'},
    body:JSON.stringify(body)}:{cache:'no-store'});
  if(!response.ok) throw Object.assign(new Error(),{status:response.status});
  return response.json();
}
function ended(message) {
  el('studio').hidden=true;
  el('end').disabled=true;
  text('notice',message);
}
async function change(action) {
  if(busy) return;
  lock();
  text('notice','');
  try {
    const input=action?{role:el('role').value,session:view.session,version:view.version,action}:null;
    if(action==='save') input.day=selection;
    view=await request(action?'/act':'/state',input);
    selection=view.day||view.days[0];
    paint(Boolean(action));
  } catch(e) {
    if([400,403,409].includes(e.status)) {
      text('notice','รายการเปลี่ยนไปหรือบทบาทนี้ทำรายการไม่ได้ กำลังอ่านสถานะล่าสุด');
      try {
        view=await request('/state');
        selection=view.day||view.days[0];
        text('notice','แสดงข้อมูลล่าสุดแล้ว ตรวจรายการก่อนทำต่อ');
        paint();
      } catch { ended('อ่านข้อมูลไม่ได้ กรุณาเปิดห้องซ้อมใหม่'); }
    } else ended('ติดต่อห้องซ้อมไม่ได้ เปิด Preview-PL.cmd ใหม่เมื่อห้องเดิมปิดแล้ว');
  } finally {busy=false;}
}
function closeRoom() { if(!busy) el('confirm').showModal(); }
el('cancel').onclick=()=>el('confirm').close();
el('clear').onclick=async()=>{
  el('confirm').close();
  if(busy) return;
  lock();
  try {
    await request('/close',{session:view.session});
    ended('จบการซ้อมและล้างข้อมูลตัวอย่างแล้ว เปิด Preview-PL.cmd เพื่อเริ่มใหม่');
  } catch { ended('ยืนยันการปิดไม่ได้ ตรวจสถานะในหน้าต่างห้องซ้อม'); }
};
el('end').onclick=closeRoom;
el('role').onchange=()=>paint();
window.addEventListener('pageshow',e=>{if(e.persisted) change();});
change();
