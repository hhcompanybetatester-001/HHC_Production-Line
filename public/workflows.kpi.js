import { csvText, workbookBytes } from './workflows.kpi-format.js';

const form=document.querySelector('#kpi-form'), status=document.querySelector('#kpi-status');
const csv=document.querySelector('#kpi-csv'), xlsx=document.querySelector('#kpi-xlsx'), stage=document.querySelector('#kpi-stage');
const today=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Bangkok'}).format(new Date());
form.elements.start.value=today.slice(0,7)+'-01'; form.elements.end.value=today;
let report=null, loading=false, pendingExcel, projectsLoaded=false;
function availability() { csv.disabled=xlsx.disabled=!report||loading; }
async function get(path) {
  const res=await fetch(path,{credentials:'same-origin',cache:'no-store'});
  if (!res.ok) throw new Error(({401:'กรุณาเข้าสู่ระบบก่อน',403:'บัญชีนี้ไม่มีสิทธิ์ส่งออก KPI',400:'ช่วงเวลาหรือตัวกรองไม่ถูกต้อง หรือผลเกินขนาดที่รองรับ กรุณาลดช่วงเวลา'})[res.status]??'โหลดข้อมูลไม่สำเร็จ กรุณาลองใหม่');
  return res.json();
}
function addOptions(select, pairs) {
  const ids=new Set([...select.options].map(o=>o.value));
  for (const [id,label] of pairs) if (id&&!ids.has(id)) { ids.add(id); select.add(new Option(label,id)); }
}
async function projectOptions() {
  if(projectsLoaded) return;
  const pairs=[];
  const ctx=await get('/api/workflows/context');
  if (ctx.can_create!==true) return;
  let after='';
  // The picker labels come from the existing actor-scoped list; titles never go into exports.
  do {
    const page=await get('/api/workflows?limit=50'+(after?'&after='+encodeURIComponent(after):''));
    pairs.push(...page.projects.filter(p=>ctx.can_settings===true||p.planner_id===ctx.profile?.user_id).map(p=>[p.id,p.title]));
    const next=page.has_more?page.next_cursor:'';
    if(next===after||pairs.length>=2000) break;
    after=next;
  } while(after);
  addOptions(form.elements.project,pairs);
  projectsLoaded=true;
}
const stageKey=r=>r.project_id+':'+r.stage_id;
const selection=()=>({...report,rows:stage.value?report.rows.filter(r=>stageKey(r)===stage.value):report.rows});
function showCount() { if(report) status.textContent='พบ '+selection().rows.length.toLocaleString('th-TH')+' กิจกรรม'; }
form.addEventListener('change',event=>{
  if(event.target===stage){showCount();return;}
  report=null;stage.value='';availability();
});
form.addEventListener('submit',async e=>{
  e.preventDefault(); if(loading) return;
  report=null; loading=true; availability(); status.textContent='กำลังโหลด…';
  const params=new URLSearchParams(new FormData(form));
  for(const [k,v] of [...params]) if(!v) params.delete(k);
  const controls=[...form.elements]; const enabled=controls.filter(c=>!c.disabled);
  enabled.forEach(c=>c.disabled=true);
  try {
    report=await get('/api/workflows/kpi?'+params);
    addOptions(form.elements.actor,report.rows.map(r=>[r.actor_id,r.actor_name||r.actor_id]));
    stage.options.length=1;
    const labels=new Map([...form.elements.project.options].map(o=>[o.value,o.text]));
    addOptions(stage,report.rows.filter(r=>r.stage_id).map(r=>[
      stageKey(r),(labels.get(r.project_id)||r.project_id.slice(0,8))+' / ขั้น '+(r.stage_number??r.stage_id.slice(0,8))
    ]));
    showCount();
    // An unavailable label list does not invalidate a successful scoped report.
    try { await projectOptions(); } catch {}
  } catch(e) { status.textContent=e.message; }
  finally { enabled.forEach(c=>c.disabled=false);loading=false;availability(); }
});
function download(snapshot,bytes,format,type) {
  const url=URL.createObjectURL(new Blob([bytes],{type}));
  const a=document.createElement('a'); a.href=url;a.download='hamhang-kpi-'+snapshot.starts_on+'_'+snapshot.ends_on+'.'+format;
  document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
csv.addEventListener('click',()=>{if(report) {const selected=selection();download(selected,csvText(selected),'csv','text/csv;charset=utf-8');}});
function getExcel() {
  if(window.ExcelJS) return Promise.resolve(window.ExcelJS);
  if(!pendingExcel) pendingExcel=new Promise((resolve,reject)=>{
    const s=document.createElement('script'); s.src='/vendor/exceljs-4.4.0.min.js';
    const failed=()=>{s.remove();pendingExcel=null;reject(new Error('โหลดเครื่องมือ Excel ไม่สำเร็จ'));};
    s.onload=()=>window.ExcelJS?resolve(window.ExcelJS):failed();s.onerror=failed;document.head.append(s);
  });
  return pendingExcel;
}
xlsx.addEventListener('click',async ()=>{
  if(!report||loading) return;
  const source=report, snapshot=selection(), stageValue=stage.value; loading=true;availability();
  try { const bytes=await workbookBytes(await getExcel(),snapshot);
    if(report===source&&stage.value===stageValue) download(snapshot,bytes,'xlsx','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  } catch(e) {status.textContent=e.message;}
  finally {loading=false;availability();}
});
projectOptions().catch(()=>{});
