export function templateRoleKeys(config) {
  const keys = new Set();
  for (const s of config?.stages ?? []) {
    for (const target of [s.assignee, ...s.reviewers.flatMap(slot => [slot.reviewer, slot.backup])]) {
      if (target?.role) keys.add(target.role);
    }
  }
  return [...keys].sort();
}

export function publishedTemplates(rows) {
  return rows.filter(t => t.release > 0 && t.config && !t.archived);
}

export function videoPhaseOneTemplateDraft(){
  const role=name=>({role:name});
  return {name:'Video Production Phase 1',job_type:'video',workflow_kind:'video_phase1',required_window_days:7,stages:[
    {stage_key:'video-pod',stage_type:'video_pod',completion_mode:'review',title:'Video Pod',
      brief:'เตรียมองค์ประกอบและแพ็กเกจคลิป',deliverable:'แพ็กเกจที่ Lead อนุมัติก่อนถ่ายทำ',submission_kind:'text',
      work_weight:1,review_weight:1,min_work_days:1,min_review_days:1,
      assignee:role('Pod'),reviewers:[{reviewer:role('Lead'),backup:null}]},
    {stage_key:'footage-ready',stage_type:'footage',completion_mode:'submit',title:'Footage ready',
      brief:'ยืนยันว่า Footage พร้อมส่งตรงให้ Editor',deliverable:'หลักฐานการส่งต่อ Footage',submission_kind:'text',
      work_weight:1,review_weight:0,min_work_days:1,min_review_days:0,
      assignee:role('Pod'),reviewers:[]},
    {stage_key:'editor-final',stage_type:'editor',completion_mode:'review',title:'Editor',
      brief:'ตัดต่อคลิปและส่งให้ Lead ตรวจ',deliverable:'คลิปฉบับสุดท้ายที่ Lead อนุมัติ',submission_kind:'text',
      work_weight:1,review_weight:1,min_work_days:1,min_review_days:1,
      assignee:role('Editor'),reviewers:[{reviewer:role('Lead'),backup:null}]}
  ]};
}

const safe = value => String(value ?? '').replace(/[&<>"']/g, x => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[x]));
const newSlot = () => ({ reviewer: null, backup: null });
const newStage = () => ({title:'',brief:'',deliverable:'',submission_kind:'text',work_weight:2,
  review_weight:1,min_work_days:1,min_review_days:1,assignee:null,reviewers:[newSlot()]});
const empty = () => ({name:'',job_type:'',stages:[newStage()]});
const btn = (label, command, stage, slot) => '<button type="button" data-wft="'+command+'"'
  + (stage === undefined ? '' : ' data-stage="'+stage+'"')
  + (slot === undefined ? '' : ' data-slot="'+slot+'"') + '>'+label+'</button>';
const opt = (id, label, selected) => '<option value="'+safe(id)+'"'+(id === selected ? ' selected' : '')+'>'+safe(label)+'</option>';
const clean = value => {
  const c = structuredClone(value);
  const target = t => t?.role ? {role:t.role.trim()} : t?.person_id ? {person_id:t.person_id} : null;
  c.name = c.name.trim(); c.job_type = c.job_type.trim();
  for (const s of c.stages) {
    s.assignee = target(s.assignee);
    s.reviewers = s.reviewers.map(slot => ({reviewer:target(slot.reviewer),backup:target(slot.backup)}));
  }
  return c;
};

function mount() {
  const root = document.getElementById('wft-content'), feedback = document.getElementById('wft-feedback');
  const request = window.uatRequest;
  if (!root || !request) return;
  let ctx, rows = [], edit = null, applying = null, busy = false, retry = null;
  const message = (s, isError=false) => { feedback.textContent=s; feedback.dataset.error=String(isError); };
  const errorText = e => [e?.message ?? 'ไม่สามารถดำเนินการได้', ...(e?.details ?? []).map(d => d.field + ': ' + d.message)].join(' · ');
  const isDirty = () => edit && JSON.stringify(edit.config) !== edit.saved;
  const human = (id) => ctx.people.find(p=>p.user_id===id);
  const personLabel = id => human(id)?.full_name || human(id)?.username || 'ผู้ใช้เดิมไม่พร้อมใช้งาน';
  const targetLabel = t => t?.role ? 'บทบาท ' + t.role : t?.person_id ? personLabel(t.person_id) : 'ไม่ระบุ';
  const peopleOptions = selected => opt('','เลือกผู้ใช้',selected)
    + (selected && !human(selected) ? opt(selected,personLabel(selected),selected) : '')
    + ctx.people.map(p=>opt(p.user_id,(p.full_name || p.username)+(p.full_name && p.username ? ' ('+p.username+')' : ''),selected)).join('');
  function pathSet(path,value) {
    const keys = path.split('.'), key = keys.pop();
    keys.reduce((p,k)=>p[k],edit.config)[key] = value;
  }
  const noDiscard = () => isDirty() && !window.confirm('ละทิ้งการแก้ไขแม่แบบที่ยังไม่ได้บันทึกหรือไม่?');

  function targetInput(label, path, t) {
    const typ=t && Object.hasOwn(t,'role') ? 'role' : t && Object.hasOwn(t,'person_id') ? 'person' : '';
    return '<label>'+label+'<select data-mode="'+path+'">'
      + opt('','ไม่ระบุ',typ)+opt('role','บทบาทที่เลือกคนภายหลัง',typ)+opt('person','ระบุชื่อผู้ใช้',typ)+'</select></label>'
      + (typ==='role' ? '<label>รหัสบทบาท<input data-path="'+path+'.role" value="'+safe(t.role)+'" maxlength="32" placeholder="CreativeLead" autocomplete="off"></label>' : '')
      + (typ==='person' ? '<label>ผู้ใช้<select data-path="'+path+'.person_id">'+peopleOptions(t.person_id)+'</select></label>' : '');
  }

  function editor() {
    const c = edit.config;
    const fixedVideo=c.workflow_kind==='video_phase1';
    return '<section class="wf-panel wf-stack"><h2>แก้ไขแม่แบบร่าง</h2>'
      +'<p>เผยแพร่เป็นเวอร์ชันใหม่หลังบันทึกร่าง การแก้ไขไม่เปลี่ยนเวอร์ชันที่เผยแพร่ก่อนหน้า</p>'
      +'<form id="wft-edit" class="wf-stack"><fieldset '+(busy?'disabled':'')+'>'
      +'<div class="wf-grid"><label>ชื่อแม่แบบ<input data-path="name" maxlength="100" value="'+safe(c.name)+'"></label>'
      +'<label>ประเภทงาน / เส้นทาง<input data-path="job_type" maxlength="100" value="'+safe(c.job_type)+'"></label></div>'
      + c.stages.map((s,i)=> {
        const p='stages.'+i, nums=[['work_weight','น้ำหนักทำงาน'],['review_weight','น้ำหนักตรวจ'],['min_work_days','วันทำงานขั้นต่ำ'],['min_review_days','วันตรวจขั้นต่ำ']];
        return '<section class="wf-panel wf-stack"><h3>ขั้นตอน '+(i+1)+'</h3>'
          +(fixedVideo?'<p class="muted">ลำดับ Pattern คงที่ · '+safe(s.stage_type)+' · '+safe(s.completion_mode)+'</p>'
            :'<div class="row">'+(i ? btn('ขึ้น','up',i) : '')+(i<c.stages.length-1?btn('ลง','down',i):'')+(c.stages.length>1?btn('ลบขั้นตอน','remove',i):'')+'</div>')
          +'<label>ชื่อขั้นตอน<input data-path="'+p+'.title" maxlength="100" value="'+safe(s.title)+'" '+(fixedVideo?'readonly':'')+'></label>'
          +'<label>รายละเอียด<textarea data-path="'+p+'.brief" maxlength="2000" '+(fixedVideo?'readonly':'')+'>'+safe(s.brief)+'</textarea></label>'
          +'<label>สิ่งที่ต้องส่ง<input data-path="'+p+'.deliverable" maxlength="2000" value="'+safe(s.deliverable)+'" '+(fixedVideo?'readonly':'')+'></label>'
          +(fixedVideo?'<p>หลักฐาน · '+safe(s.submission_kind)+'</p>'
            :'<label>หลักฐาน<select data-path="'+p+'.submission_kind">'+opt('text','ข้อความ',s.submission_kind)+opt('file','ไฟล์ที่เก็บไว้',s.submission_kind)+opt('link','ลิงก์พร้อมไฟล์สำเนา',s.submission_kind)+'</select></label>')
          +'<div class="wf-grid">'+nums.map(([key,label])=>'<label>'+label+'<input data-path="'+p+'.'+key+'" type="number" min="'+(key.startsWith('review_')&&s.completion_mode==='submit'?0:1)+'" max="999" required value="'+safe(s[key])+'" '+(fixedVideo?'readonly':'')+'></label>').join('')+'</div>'
          +'<div class="wf-grid">'+targetInput('ผู้ทำงาน',p+'.assignee',s.assignee)+'</div>'
          +'<p>ผู้ตรวจที่ระบุทุกคนต้องอนุมัติ ผู้ตรวจสำรองจะไม่ทำงานจนกว่าจะถูกแทนที่</p>'
          + (s.reviewers.length?s.reviewers.map((slot,j)=> {
            const path=p+'.reviewers.'+j;
            return '<fieldset><legend>ผู้ตรวจ '+(j+1)+'</legend><div class="wf-grid">'
              +targetInput('ผู้ตรวจหลัก',path+'.reviewer',slot.reviewer)+targetInput('ผู้ตรวจสำรอง (ไม่บังคับ)',path+'.backup',slot.backup)+'</div>'
              +(s.reviewers.length>1?btn('ลบผู้ตรวจ','remove-reviewer',i,j):'')+'</fieldset>';
          }).join('')+(s.reviewers.length<8?btn('เพิ่มผู้ตรวจ','add-reviewer',i):''):'<p class="muted">Footage ส่งตรงให้ Editor โดยไม่สร้างรอบตรวจ</p>')+'</section>';
      }).join('')
      +'<div class="row">'+(!fixedVideo&&c.stages.length<20?btn('เพิ่มขั้นตอน','add'):'')
      +'<button type="submit" class="primary">บันทึกร่างแม่แบบ</button>'
      +(edit.version ? btn(edit.archived?'เผยแพร่ใหม่และเปิดใช้':'เผยแพร่เวอร์ชันใหม่','publish') : '')
      +(edit.release && !edit.archived ? btn('หยุดให้เลือกสำหรับงานใหม่','archive') : '')
      +btn('ปิดตัวแก้ไข','close')+'</div></fieldset></form></section>';
  }

  function application(row) {
    if (!row) return '';
    const c=row.config, keys=templateRoleKeys(c);
    return '<section class="wf-panel wf-stack"><h2>ใช้ '+safe(c.name)+' · v'+row.release+'</h2>'
      +'<ol>'+c.stages.map(s=>'<li>'+safe(s.title)+' · '+safe(targetLabel(s.assignee))+' → '
      +safe(s.reviewers.map(slot=>targetLabel(slot.reviewer)).join(', '))+'</li>').join('')+'</ol>'
      +'<form id="wft-apply" class="wf-stack"><fieldset '+(busy?'disabled':'')+'>'
      +(keys.length ? keys.map(key=>'<label>'+safe(key)+'<select name="'+safe(key)+'" required>'+peopleOptions(applying.bindings[key]??'')+'</select></label>').join('')
        : '<p>แม่แบบนี้ใช้ผู้รับผิดชอบที่ระบุชื่อไว้แล้ว</p>')
      +'<div class="row"><button type="submit" class="primary">เปิดเป็นโครงการร่างใหม่</button>'+btn('ปิด','close-apply')+'</div></fieldset></form></section>';
  }

  function render() {
    const shown=publishedTemplates(rows);
    if (!ctx?.can_create) {
      root.innerHTML='<p>หน้านี้สำหรับผู้มีสิทธิ์วางแผนโครงการ</p>';
      return;
    }
    root.innerHTML='<section class="wf-panel wf-stack"><h2>แม่แบบที่เผยแพร่แล้ว</h2>'
      +(shown.map(t=>'<div class="row"><span>'+safe(t.config.job_type)+' · '+safe(t.config.name)+' · v'+t.release+'</span> '
      +'<button type="button" data-wft="pick" data-id="'+safe(t.id)+'">เลือกแม่แบบ</button></div>').join('') || '<p>ยังไม่มีแม่แบบที่เปิดใช้</p>')
      +'</section>'+application(applying?.row)
      +(ctx.can_settings?'<section class="wf-panel wf-stack"><h2>จัดการแม่แบบ (Admin)</h2><div class="row">'+btn('สร้างแม่แบบ','new')+btn('สร้าง Pattern วิดีโอ 7 วัน','new-video')+btn('โหลดรายการล่าสุด','reload')+'</div>'
        +rows.map(t=>'<div class="row"><span>'+safe(t.draft.name || '(ยังไม่ตั้งชื่อ)')+' · '
        +(t.archived?'หยุดใช้งาน':t.release?'เผยแพร่ v'+t.release:'ร่าง')+'</span> <button type="button" data-wft="edit" data-id="'+safe(t.id)+'">แก้ร่าง</button>'
        +'<button type="button" data-wft="clone" data-id="'+safe(t.id)+'">คัดลอกเป็นแม่แบบอื่น</button></div>').join('')+'</section>'
        +(edit?editor():''):'');
  }

  async function load() {
    ctx=await request('/workflows/context');
    rows=ctx.can_create ? (await request('/workflows/templates')).templates : [];
    if (!Array.isArray(rows)) throw Error('ไม่สามารถอ่านรายการแม่แบบได้');
    root.setAttribute('aria-busy','false'); render();
  }

  async function write(command) {
    if (busy || !edit) return;
    if (command !== 'save' && isDirty()) { message('กรุณาบันทึกร่างก่อนเผยแพร่หรือหยุดใช้งาน',true); return; }
    const id=edit.id, version=edit.version, config=command==='save'?clean(edit.config):{};
    const data={version,action:command,config};
    const key=JSON.stringify([id,data]);
    if (retry?.key!==key) retry={key,requestId:crypto.randomUUID()};
    busy=true; render(); message('กำลังบันทึก…');
    try {
      const updated=await request('/workflows/templates/'+id,'PUT',{...data,request_id:retry.requestId});
      if (updated?.id!==id || updated.version!==version+1) throw Error('ยังยืนยันผลไม่ได้ กรุณากดซ้ำหรือโหลดรายการล่าสุด');
      retry=null;
      edit={...updated,config:structuredClone(updated.config),saved:JSON.stringify(updated.config)};
      rows=(await request('/workflows/templates')).templates;
      if (applying) {
        const row=publishedTemplates(rows).find(t=>t.id===applying.row.id && t.release===applying.row.release);
        if (!row) applying=null;
      }
      message(command==='save'?'บันทึกร่างแล้ว':command==='archive'?'หยุดให้เลือกสำหรับงานใหม่แล้ว':'เผยแพร่ v'+updated.release+' แล้ว');
    } catch (e) { message(errorText(e),true); }
    finally { busy=false; render(); }
  }

  root.addEventListener('input',e=>{
    const t=e.target;
    if (edit && t.dataset.path) {
      pathSet(t.dataset.path,t.type==='number' ? Number(t.value) : t.value);
    } else if (applying && t.form?.id === 'wft-apply' && t.name) {
      applying.bindings[t.name]=t.value;
    }
  });
  root.addEventListener('change',e=>{
    const t=e.target;
    if (!edit || !t.dataset.mode || busy) return;
    pathSet(t.dataset.mode,t.value==='role'?{role:''}:t.value==='person'?{person_id:''}:null);
    render();
    root.querySelector('[data-mode="'+t.dataset.mode+'"]')?.focus();
  });
  root.addEventListener('click',e=>{
    const t=e.target.closest('button[data-wft]');
    if (!t || busy) return;
    const cmd=t.dataset.wft, i=Number(t.dataset.stage), j=Number(t.dataset.slot);
    if (cmd==='pick') {
      const row=publishedTemplates(rows).find(r=>r.id===t.dataset.id);
      if (row) { applying={row,bindings:Object.create(null)}; render(); document.querySelector('#wft-apply select,#wft-apply .primary')?.focus(); }
      return;
    }
    if (cmd==='close-apply') { applying=null; render(); return; }
    if (cmd==='reload') { if (!noDiscard()) { edit=null; applying=null; load().catch(e=>message(errorText(e),true)); } return; }
    if (['edit','clone','new','new-video','close'].includes(cmd)) {
      if (noDiscard()) return;
      if (cmd==='close') edit=null;
      else if (cmd==='new') edit={id:crypto.randomUUID(),version:0,release:0,config:empty(),saved:JSON.stringify(empty())};
      else if (cmd==='new-video') edit={id:crypto.randomUUID(),version:0,release:0,
        config:videoPhaseOneTemplateDraft(),saved:JSON.stringify(empty())};
      else {
        const row=rows.find(r=>r.id===t.dataset.id);
        if (!row?.draft) return;
        if (cmd==='clone') {
          const config=structuredClone(row.config ?? row.draft);
          config.name=('สำเนา '+config.name).slice(0,100);
          edit={id:crypto.randomUUID(),version:0,release:0,config,saved:JSON.stringify(empty())};
        } else edit={...row,config:structuredClone(row.draft),saved:JSON.stringify(row.draft)};
      }
      render(); return;
    }
    if (!edit) return;
    if (['publish','archive'].includes(cmd)) { void write(cmd); return; }
    const a=edit.config.stages;
    if (cmd==='add' && a.length<20) a.push(newStage());
    else if (a[i]) {
      if (cmd==='up' && i>0) [a[i-1],a[i]]=[a[i],a[i-1]];
      if (cmd==='down' && i<a.length-1) [a[i+1],a[i]]=[a[i],a[i+1]];
      if (cmd==='remove' && a.length>1) a.splice(i,1);
      if (cmd==='add-reviewer' && a[i].reviewers.length<8) a[i].reviewers.push(newSlot());
      if (cmd==='remove-reviewer' && a[i].reviewers.length>1) a[i].reviewers.splice(j,1);
    }
    render();
  });
  root.addEventListener('submit',async e=>{
    e.preventDefault();
    if (busy) return;
    if (e.target.id==='wft-edit') { await write('save'); return; }
    if (e.target.id!=='wft-apply' || !applying || noDiscard()) return;
    const {row}=applying, bindings=Object.fromEntries(new FormData(e.target).entries());
    busy=true; render(); message('กำลังจัดทำโครงการร่าง…');
    try {
      const result=await request('/workflows/templates/'+row.id+'/apply','POST',{release:row.release,bindings});
      if (result?.template?.id!==row.id || result.template.release!==row.release || !Array.isArray(result.stages) || !result.stages.length)
        throw Error('ไม่สามารถยืนยันข้อมูลจากแม่แบบได้');
      const token=crypto.randomUUID();
      window.sessionStorage.setItem('wf-template:'+token,JSON.stringify(result));
      location.assign('/workflows.html?new=1&templateCopy='+token);
    } catch (e) { message(errorText(e),true); }
    finally { busy=false; render(); }
  });

  load().catch(e=>{ root.setAttribute('aria-busy','false'); root.textContent='เปิดหน้าแม่แบบไม่ได้'; message(errorText(e),true); });
}

if (typeof document !== 'undefined') mount();
