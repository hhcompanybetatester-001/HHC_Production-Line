import { uploadArtifact, uploadReviewVideo, reviewLinkForSubmission, retryingMutation } from './workflows.js';
import { t,bindText,unbindText } from './locale.js';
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
  const slot = round?.slots?.find(s => s.reviewer_id === user && s.status === 'pending'
    && (!task.slot_id || s.id === task.slot_id) && (!task.round_id || round.id === task.round_id));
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
    const inputStage=detail.plan.stages[index];
    return revision ? [{title:inputStage?.title,stageId:s.id,completionMode:inputStage?.completion_mode,revision}] : [];
  });
  const pending = mode === 'review' ? live.submissions?.find(r=>r.id===round.revision_id) : null;
  if (mode === 'review' && !pending) return null;
  const previous = live.submissions?.at(-1);
  const returned = live.rounds?.at(-1)?.slots?.find(s=>s.status==='rejected');
  return {mode,stage,round,slot,inputs,pending,previous,returned,submissionCount:live.submissions?.length ?? 0};
}
export function inputRevisionTitle(input) {
  return t(input?.completionMode==='submit'?'directRevision':'approvedRevision')+(input?.title ?? '—');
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
export async function prepareInlineSubmission({ request, projectId, stage, reviewFile, videoUploads, attemptKey,
  onProgress, persistence, body = '', link = '', uploadSupportingFiles }) {
  const reviewArtifactId = stage.review_video
    ? await uploadReviewVideo(request, videoUploads, projectId, stage.id, reviewFile, { attemptKey, onProgress, persistence })
    : null;
  const artifactIds = await uploadSupportingFiles();
  if (reviewArtifactId) artifactIds.unshift(reviewArtifactId);
  return { stage_id: stage.id, body, link, artifact_ids: artifactIds,
    ...(reviewArtifactId ? { review_artifact_id: reviewArtifactId } : {}) };
}
function el(name, text, parent) {
  const node = document.createElement(name);
  if (text) node.textContent = text;
  parent?.append(node);
  return node;
}
const localized=(name,key,parent)=>bindText(el(name,null,parent),key);
function showRevision(parent, titleKey, titleValue, rev, projectId, stageId) {
  const box = el('section',null,parent); box.className='wf-revision wf-stack';
  const heading=el('h4',null,box);localized('span',titleKey,heading);
  if(titleValue) el('span',titleValue,heading);
  el('span',' · ',heading);localized('span','revision',heading);el('span',' '+rev.revision,heading);
  if (rev.body) el('p',rev.body,box).className='wf-text';
  if (/^https?:\/\//i.test(rev.link ?? '')) {
    const link=localized('a','openLink',box); link.href=rev.link; link.target='_blank'; link.rel='noopener noreferrer';
  }
  const reviewHref = reviewLinkForSubmission(projectId, stageId, rev);
  if (reviewHref) localized('a','inlineReviewPage',box).href = reviewHref;
  for (const [index,id] of (rev.artifact_ids ?? []).entries()) {
    if(!uuid(id)) continue;
    if (id === rev.review_artifact_id) continue;
    const link=el('a',null,box);localized('span','download',link);el('span',' '+(index+1),link);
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
  if (!model) {localized('p','taskGone',panel);return;}
  const {stage,mode,round,slot}=model;
  const draftPath = mode==='submit' && stage.submission_kind==='text'
    ? project+'/stage-draft?stage='+encodeURIComponent(stage.id) : null;
  let draft, draftUnavailable;
  if(draftPath) {
    try {draft=await req(draftPath);}
    catch {draftUnavailable=true;}
    if(!panel.isConnected || !isCurrent()) return;
  }
  for(const input of model.inputs) showRevision(panel,input.completionMode==='submit'?'directRevision':'approvedRevision',input.title??'—',input.revision,task.project_id,input.stageId);
  if (model.pending) showRevision(panel,'pendingRevision','',model.pending,task.project_id,stage.id);
  if (model.returned?.reason) {const p=el('p',null,panel);localized('span','returnedReason',p);el('span',model.returned.reason,p);}
  const pendingReviewHref = reviewLinkForSubmission(task.project_id,stage.id,model.pending);
  if (mode === 'review' && (stage.review_video || pendingReviewHref)) {
    if (!pendingReviewHref) localized('p','inlineVideoMissing',panel);
    return;
  }
  const form=el('form',null,panel); form.className='wf-stack';
  let body,link,picker,list,reason,reviewPicker,reviewProgress;
  const label=(key, control)=>{
    const l=el('label',null,form); localized('span',key,l); const c=el(control,null,l); return c;
  };
  let selected=[]; const receipts=new Map(), reservations=new Map(), videoUploads=new Map();
  const statuses=new Map();
  if(mode==='submit') {
    body=label(stage.submission_kind==='text'?'writePlot':'note','textarea');
    body.rows=7; body.required=stage.submission_kind==='text'; body.value=draft?.version ? draft.body : (model.previous?.body ?? '');
    link=label('supportingLink','input'); link.type='url'; link.required=stage.submission_kind==='link';
    body.defaultValue=body.value; link.value=model.previous?.link ?? ''; link.defaultValue=link.value; link.maxLength=4096;
    if (stage.review_video) {
      reviewPicker=label('inlineReviewChoose','input');
      reviewPicker.type='file'; reviewPicker.accept='video/mp4,.mp4'; reviewPicker.required=true;
      reviewProgress=localized('p','inlineReviewLimit',form);
      reviewProgress.setAttribute('aria-live','polite');
    }
    picker=label('attachments','input'); picker.type='file'; picker.multiple=true;
    const allowedTypes=stage.review_video ? TYPES.filter(type=>!type.startsWith('video/')) : TYPES;
    picker.accept=allowedTypes.join(',');
    localized('small','fileLimit',form);
    list=el('ul',null,form);
    picker.addEventListener('change',()=>{
      selected=[...picker.files]; list.replaceChildren(); statuses.clear();
      for(const f of selected){const li=el('li',null,list);el('span',f.name+' · ',li);statuses.set(f,localized('span','inlineFilePending',li));}
    });
  } else {
    reason=label('returnReason','textarea'); reason.rows=3;
  }
  const actions=el('div',null,form); actions.className='row';
  const send=localized('button',mode==='submit'?'submit':'approve',actions);
  send.type='submit'; send.value='approve';send.className='primary';
  if(mode==='review'){const ret=localized('button','return',actions); ret.type='submit';ret.value='return';}
  const status=el('p',null,form); status.setAttribute('role','status');
  let busy=false;
  const setStatus=key=>bindText(status,key);
  if(draftPath){
    const save=localized('button','saveDraft',actions);save.type='button';
    if(draftUnavailable){save.disabled=true;setStatus('inlineDraftUnavailable');}
    save.addEventListener('click',async()=>{
      if(busy||!isCurrent()) return;
      if(new TextEncoder().encode(body.value).length>48000){setStatus('inlineDraftTooLong');return;}
      busy=true;form.setAttribute('aria-busy','true');const value=body.value;
      const fields=[...form.elements].filter(x=>!x.disabled);fields.forEach(x=>x.disabled=true);
      try {
        draft=await req(draftPath,'POST',{version:draft?.version ?? 0,body:value});
        body.defaultValue=value;setStatus('inlineDraftSaved');
      } catch(err){
        setStatus(err.status===409?'inlineDraftConflict':err.status===403?'forbidden':'genericError');
      } finally{busy=false;form.removeAttribute('aria-busy');fields.forEach(x=>x.disabled=false);}
    });
  }
  form.addEventListener('submit',async e=>{
    e.preventDefault();
    if (busy || !isCurrent()) return;
    const failure=key=>setStatus(key);
    let payload,action;
    if(mode==='submit') {
      if(body.required && !body.value.trim()) return failure('bodyRequired');
      if((link.value || link.required) && !/^https?:\/\//i.test(link.value)) return failure('linkInvalid');
      if (stage.review_video && !reviewPicker.files[0]) return failure('inlineVideoRequired');
      if (!stage.review_video && stage.submission_kind!=='text' && !selected.length) return failure('inlineFileRequired');
      if(selected.length>(stage.review_video ? 19 : 20) || selected.some(f=>!f.size || f.size>LIMIT ||
          !TYPES.includes(f.type) || (stage.review_video && f.type.startsWith('video/')))) return failure('inlineFileInvalid');
      action='submit';
    } else {
      const decision=e.submitter?.value ?? 'approve';
      if(decision==='return'&&!reason.value.trim()) return failure('reasonRequired');
      action='decide'; payload={stage_id:stage.id,round_id:round.id,slot_id:slot.id,decision,reason:reason.value};
    }
    const fields=[...form.elements]; fields.forEach(x=>x.disabled=true);busy=true;form.setAttribute('aria-busy','true');
    setStatus('sending');
    try {
      if (mode==='submit') payload=await prepareInlineSubmission({ request:req, projectId:task.project_id, stage,
        reviewFile:reviewPicker?.files[0], videoUploads, attemptKey:String(model.submissionCount),
        onProgress:(loaded,total)=>{bindText(reviewProgress,'inlineVideoUpload',' '+Math.round(loaded/(total || 1)*100)+'%');},
        persistence:window.sessionStorage, body:body.value, link:link.value,
        uploadSupportingFiles:()=>sendFiles(selected,receipts,f=>
          uploadArtifact((path,method,data)=>method==='PUT'
            ? putFile(path,data,pct=>{unbindText(statuses.get(f));statuses.get(f).textContent=pct+'%';})
            : req(path,method,data),reservations,task.project_id,stage.id,f),
          (f,s)=>{bindText(statuses.get(f),({uploading:'inlineFileUploading',ready:'inlineFileReady',error:'inlineFileError'}[s]));}) });
      if(!panel.isConnected || !isCurrent()) return;
      const result = await mutate(project+'/commands','POST',{version:detail.version,action,payload});
      setStatus(mode==='submit'?'submitted':'reviewed');
      if (payload.review_artifact_id) {
        const revision = result.runtime?.stages?.find(item=>item.id===stage.id)?.submissions?.findLast(item=>
          item.review_artifact_id===payload.review_artifact_id && item.artifact_ids?.includes(payload.review_artifact_id));
        const href = reviewLinkForSubmission(task.project_id,stage.id,revision);
        if (href) { window.location.assign(href); return; }
      }
      onChanged?.(status.textContent);
    } catch(err) {
      failure(err.status===409?'conflict':err.status===403?'forbidden':'genericError');
      fields.forEach(x=>x.disabled=false);
    } finally {busy=false;form.removeAttribute('aria-busy');}
  });
}
