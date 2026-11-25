import { uploadArtifact, retryingMutation } from './workflows.js';
const uuid = value => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value ?? '');
const LIMIT = 20 * 1024 * 1024;
const TYPES = ['text/plain','application/pdf','image/jpeg','image/png','image/webp','audio/mpeg','audio/wav','video/mp4','video/webm','application/vnd.openxmlformats-officedocument.wordprocessingml.document','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'];
export function taskModel(detail, task, user) {
  const graph=detail.plan?.stage_flow==='dependencies';
  const i=graph ? detail.plan.stages.findIndex(s=>s.id===task.stage_id) : detail.runtime?.current_index;
  const caps=graph ? detail.stage_capabilities?.[task.stage_id] : detail.capabilities;
  const stage = detail.plan?.stages?.[i];
  const live = detail.runtime?.stages?.[i];
  if (detail.status !== 'active' || !stage || stage.id !== task.stage_id || live?.id !== stage.id) return null;
  const round = live.rounds?.findLast(r => r.status === 'pending');
  const slot = round?.slots?.find(s => s.reviewer_id === user && s.status === 'pending');
  const mode = task.kind === 'work' && live.status === 'assigned' && caps?.submit ? 'submit'
    : task.kind === 'review' && live.status === 'review' && caps?.review && slot ? 'review' : null;
  if (!mode) return null;
  const upstream=new Set();
  const visit=id=>{
    if(upstream.has(id)) return;
    upstream.add(id);
    for (const next of detail.plan.stages.find(x=>x.id===id)?.depends_on ?? []) visit(next);
  };
  if(graph) for(const dep of stage.depends_on ?? []) visit(dep);
  const inputs = detail.runtime.stages.slice(0,i).flatMap((s,index) => {
    if(graph&&!upstream.has(s.id)) return [];
    const revision = s.submissions?.find(r=>r.id === s.approved_revision_id);
    return revision ? [{title:detail.plan.stages[index]?.title,revision}] : [];
  });
  const pending = mode === 'review' ? live.submissions?.find(r=>r.id===round.revision_id) : null;
  if (mode === 'review' && !pending) return null;
  const previous = live.submissions?.at(-1);
  const returned = live.rounds?.at(-1)?.slots?.find(s=>s.status==='rejected');
  return {mode,stage,round,slot,inputs,pending,previous,returned};
}
export async function sendFiles(files, receipts, upload, report) {
  const ids = [];
  for (const file of files) {
    if (receipts.has(file)) { ids.push(receipts.get(file)); continue; }
    report(file,'uploading');
    try {
      const id = await upload(file);
      receipts.set(file,id); ids.push(id); report(file,'ready');
    } catch (err) { report(file,'error'); throw err; }
  }
  return ids;
}
function el(name, text, parent) {
  const node = document.createElement(name);
  if (text) node.textContent = text;
  parent?.append(node);
  return node;
}
function showRevision(parent, title, rev) {
  const box = el('section',null,parent); box.className='wf-revision wf-stack';
  el('h4', title + ' · ฉบับ ' + rev.revision,box);
  if (rev.body) el('p',rev.body,box).className='wf-text';
  if (/^https?:\/\//i.test(rev.link ?? '')) {
    const link=el('a','เปิดลิงก์แนบ',box); link.href=rev.link; link.target='_blank'; link.rel='noopener noreferrer';
  }
  for (const [index,id] of (rev.artifact_ids ?? []).entries()) {
    if(!uuid(id)) continue;
    const link=el('a','ดาวน์โหลดไฟล์ต้นฉบับ ' + (index+1),box);
    link.href='/api/workflows/artifacts/'+encodeURIComponent(id); link.download='';
  }
}
function putFile(path, file, onProgress) {
  return new Promise((resolve,reject)=>{
    const xhr = new XMLHttpRequest();
    xhr.open('PUT','/api'+path);
    xhr.responseType='json'; xhr.timeout=180000;
    xhr.setRequestHeader('content-type',file.type);
    xhr.upload.onprogress = e => {if(e.lengthComputable)onProgress(Math.round(100*e.loaded/e.total));};
    xhr.onload = () => {
      if (xhr.status>=200 && xhr.status<300) resolve(xhr.response);
      else reject(Object.assign(Error('อัปโหลดไม่สำเร็จ (HTTP '+xhr.status+')'),{status:xhr.status}));
    };
    xhr.onerror=xhr.onabort=xhr.ontimeout=()=>reject(Error('อัปโหลดขาดช่วง กดลองอีกครั้ง'));
    xhr.send(file);
  });
}
export async function mountTask(panel, task, profile, {onChanged, isCurrent = () => true} = {}) {
  const project = '/workflows/' + encodeURIComponent(task.project_id);
  const req = (...args)=>window.uatRequest(...args);
  const mutate = retryingMutation(req);
  const detail = await req(project);
  if (!panel.isConnected || !isCurrent()) return;
  const model = taskModel(detail,task,profile.user_id);
  panel.replaceChildren();
  if (!model) {el('p','งานนี้ไม่อยู่ในคิวของคุณแล้ว โปรดโหลดรายการล่าสุด',panel);return;}
  const {stage,mode,round,slot}=model;
  const draftPath = mode==='submit' && stage.submission_kind==='text'
    ? project+'/stage-draft?stage='+encodeURIComponent(stage.id) : null;
  let draft, draftUnavailable;
  if(draftPath) {
    try {draft=await req(draftPath);}
    catch {draftUnavailable=true;}
    if(!panel.isConnected || !isCurrent()) return;
  }
  for(const input of model.inputs) showRevision(panel,'ฉบับอนุมัติ: '+input.title,input.revision);
  if (model.pending) showRevision(panel,'ฉบับที่กำลังตรวจ',model.pending);
  if (model.returned?.reason) el('p','เหตุผลที่ส่งกลับ: '+model.returned.reason,panel);
  const form=el('form',null,panel); form.className='wf-stack';
  let body,link,picker,list,reason;
  const label=(name, control)=>{
    const l=el('label',name,form); const c=el(control,null,l); return c;
  };
  let selected=[]; const receipts=new Map(), reservations=new Map();
  const statuses=new Map();
  if(mode==='submit') {
    body=label(stage.submission_kind==='text'?'เขียน Plot / เนื้อหางาน':'หมายเหตุถึงผู้ตรวจ','textarea');
    body.rows=7; body.required=stage.submission_kind==='text'; body.value=draft?.version ? draft.body : (model.previous?.body ?? '');
    link=label('ลิงก์ประกอบ (ถ้าต้องใช้)','input'); link.type='url'; link.required=stage.submission_kind==='link';
    body.defaultValue=body.value; link.value=model.previous?.link ?? ''; link.defaultValue=link.value; link.maxLength=4096;
    picker=label('แนบไฟล์ต้นฉบับ','input'); picker.type='file'; picker.multiple=true; picker.accept=TYPES.join(',');
    el('small','UAT ปัจจุบัน: สูงสุด 20 MiB ต่อไฟล์ · เลือกได้หลายไฟล์',form);
    list=el('ul',null,form);
    picker.addEventListener('change',()=>{
      selected=[...picker.files]; list.replaceChildren(); statuses.clear();
      for(const f of selected){const li=el('li',f.name+' · ยังไม่ส่ง',list);statuses.set(f,li);}
    });
  } else {
    reason=label('เหตุผลเมื่อส่งกลับแก้','textarea'); reason.rows=3;
  }
  const actions=el('div',null,form); actions.className='row';
  const send=el('button',mode==='submit'?'ส่งงาน':'อนุมัติฉบับนี้',actions);
  send.type='submit'; send.value='approve';send.className='primary';
  if(mode==='review'){const ret=el('button','ส่งกลับแก้ไข',actions); ret.type='submit';ret.value='return';}
  const status=el('p',null,form); status.setAttribute('role','status');
  let busy=false;
  if(draftPath){
    const save=el('button','บันทึกร่าง Plot',actions);save.type='button';
    if(draftUnavailable){save.disabled=true;status.textContent='โหลดร่างเดิมไม่ได้ ยังเขียนและส่งงานได้';}
    save.addEventListener('click',async()=>{
      if(busy||!isCurrent()) return;
      if(new TextEncoder().encode(body.value).length>48000){status.textContent='ข้อความร่างยาวเกินกำหนด';return;}
      busy=true;form.setAttribute('aria-busy','true');const value=body.value;
      const fields=[...form.elements].filter(x=>!x.disabled);fields.forEach(x=>x.disabled=true);
      try {
        draft=await req(draftPath,'POST',{version:draft?.version ?? 0,body:value});
        body.defaultValue=value;status.textContent='บันทึกร่างแล้ว เปิดงานนี้ใหม่เพื่อทำต่อได้';
      } catch(err){
        status.textContent=err.status===409?'มีร่างใหม่จากอีกหน้าจอ คัดลอกข้อความนี้ไว้ก่อน แล้วเปิดงานใหม่เพื่อเทียบร่าง':err.message;
      } finally{busy=false;form.removeAttribute('aria-busy');fields.forEach(x=>x.disabled=false);}
    });
  }
  form.addEventListener('submit',async e=>{
    e.preventDefault();
    if (busy || !isCurrent()) return;
    const failure=(message)=>{status.textContent=message;};
    let payload,action;
    if(mode==='submit') {
      if(body.required && !body.value.trim()) return failure('กรุณาเขียนข้อความก่อนส่ง');
      if((link.value || link.required) && !/^https?:\/\//i.test(link.value)) return failure('ลิงก์ต้องขึ้นต้นด้วย http:// หรือ https://');
      if (stage.submission_kind!=='text'&&!selected.length) return failure('เลือกไฟล์ก่อนส่ง');
      if(selected.length>20 || selected.some(f=>!f.size || f.size>LIMIT || !TYPES.includes(f.type))) return failure('ตรวจประเภทไฟล์ จำนวน และขนาดสูงสุด 20 MiB ต่อไฟล์');
      action='submit';
      payload={stage_id:stage.id,body:body.value.trim(),link:link.value.trim(),artifact_ids:[]};
    } else {
      const decision=e.submitter?.value ?? 'approve';
      if(decision==='return'&&!reason.value.trim()) return failure('กรุณากรอกเหตุผลก่อนส่งกลับ');
      action='decide'; payload={stage_id:stage.id,round_id:round.id,slot_id:slot.id,decision,reason:reason.value.trim()};
    }
    const fields=[...form.elements]; fields.forEach(x=>x.disabled=true);busy=true;form.setAttribute('aria-busy','true');
    status.textContent='กำลังส่ง…';
    try {
      if(mode==='submit') payload.artifact_ids=await sendFiles(selected,receipts,f=>
        uploadArtifact((path,method,data)=>method==='PUT'
          ? putFile(path,data,pct=>{statuses.get(f).textContent=f.name+' · '+pct+'%';})
          : req(path,method,data),reservations,task.project_id,stage.id,f),
        (f,s)=>{statuses.get(f).textContent=f.name+' · '+({uploading:'กำลังอัปโหลด',ready:'ไฟล์พร้อมส่ง',error:'อัปโหลดไม่สำเร็จ'}[s]);});
      if(!panel.isConnected || !isCurrent()) return;
      await mutate(project+'/commands','POST',{version:detail.version,action,payload});
      status.textContent=mode==='submit'?'ส่งงานแล้ว':'บันทึกผลตรวจแล้ว';
      onChanged?.(status.textContent);
    } catch(err) {
      failure(err.status===409?'สถานะอาจเปลี่ยนแล้ว เปิดรายการล่าสุดเพื่อตรวจสอบก่อนส่งซ้ำ':err.message);
      fields.forEach(x=>x.disabled=false);
    } finally {busy=false;form.removeAttribute('aria-busy');}
  });
}
