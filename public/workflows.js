const uuid = () => crypto.randomUUID();

export function applyTemplateDraft(defaults, applied) {
  if (!applied || !applied.template || !Array.isArray(applied.stages) || !applied.stages.length)
    throw new Error('ไม่พบข้อมูลแม่แบบสำหรับโครงการร่าง กรุณาเลือกแม่แบบใหม่');
  return { ...createDraft(defaults), title: applied.template.name, stages: structuredClone(applied.stages),
    template_source: structuredClone(applied.template),
    ...(applied.template.workflow_kind ? {workflow_kind:applied.template.workflow_kind} : {}),
    ...(applied.template.required_window_days ? {required_window_days:applied.template.required_window_days} : {}) };
}
const MIB = 1024 * 1024;
const LIMIT = 20 * MIB;
const REVIEW_VIDEO_LIMIT = 2 * 1024 * MIB;
const MIME = [
  'text/plain', 'application/pdf', 'image/jpeg', 'image/png', 'image/webp',
  'audio/mpeg', 'audio/wav', 'video/mp4', 'video/webm',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
];
const dueFields = ['work_due', 'review_due'];
const reviewVideoAvailable = typeof document === 'undefined' || document.documentElement?.dataset?.appEnv !== 'PROD'
  || document.documentElement?.dataset?.reviewEnabled === 'true';

function newSlot(makeId = uuid) {
  return { id: makeId(), reviewer_id: null, backup_id: null };
}

function newStage(makeId = uuid) {
  return {
    id: makeId(), title: '', brief: '', deliverable: '', submission_kind: 'text', review_video: false,
    assignee_id: null, work_weight: 2, review_weight: 1, min_work_days: 1, min_review_days: 1,
    work_due: '', review_due: '', manual_work_due: false, manual_review_due: false,
    reviewers: [newSlot(makeId)]
  };
}

export function createDraft(defaults, makeId = uuid) {
  return {
    title: '', brief: '', starts_on: '', delivery_on: '',
    timezone: defaults.timezone, cutoff: defaults.cutoff, day_policy: structuredClone(defaults.day_policy),
    stages: [newStage(makeId)]
  };
}

export function editStageOrder(stages, action, stageId, makeId = uuid) {
  if (action === 'add' && stages.length < 20) {
    stages.push(newStage(makeId));
    return;
  }
  const index = stages.findIndex(stage => stage.id === stageId);
  if (index < 0) return;
  if (action === 'remove' && stages.length > 1) {
    stages.splice(index, 1);
    return;
  }
  const next = action === 'up' ? index - 1 : action === 'down' ? index + 1 : index;
  if (next >= 0 && next < stages.length) {
    [stages[index], stages[next]] = [stages[next], stages[index]];
  }
}

export function eligibility(people, stage, index, key) {
  const blocked = new Set([stage.assignee_id]);
  stage.reviewers.forEach((slot, position) => {
    if (key === 'backup_id' || position !== index) blocked.add(slot.reviewer_id);
    if (key === 'reviewer_id') blocked.add(slot.backup_id);
  });
  return people.filter(person => !blocked.has(person.user_id));
}

export function applySuggestions(draft, suggestions) {
  let changed = false;
  for (const stage of draft.stages) {
    const suggestion = suggestions.find(item => item.stage_id === stage.id);
    if (!suggestion) continue;
    for (const field of dueFields) {
      if (stage['manual_' + field] || !suggestion[field] || stage[field] === suggestion[field]) continue;
      stage[field] = suggestion[field];
      changed = true;
    }
  }
  return changed;
}

export function acceptShortWindow(draft,preview){
  if (draft?.workflow_kind!=='video_phase1' || preview?.schedule_warning?.code!=='short_window') return false;
  const suggestions=new Map((preview.suggestions??[]).map(item=>[item.stage_id,item]));
  if (!draft.stages.every(stage=>suggestions.get(stage.id)?.work_due
      && (stage.completion_mode==='submit'||suggestions.get(stage.id)?.review_due))) return false;
  applySuggestions(draft,preview.suggestions);
  for(const stage of draft.stages){
    stage.manual_work_due=true;
    stage.manual_review_due=stage.completion_mode!=='submit';
    if(stage.completion_mode==='submit') stage.review_due=null;
  }
  draft.short_window_resolution={mode:'manual_due_dates'};
  return true;
}

function sameValue(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && sameValue(a[key], b[key]));
}

export function mergeWorkflowEdits(base, local, remote) {
  const conflicts = [];
  const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
  function merge(previous, mine, latest, path, milestone = false) {
    if (sameValue(mine, previous)) return structuredClone(latest);
    if (sameValue(latest, previous) || sameValue(mine, latest)) return structuredClone(mine);
    const versions = [previous, mine, latest];
    if (!milestone && versions.every(isObject)) {
      const result = Object.create(null);
      const keys = new Set(versions.flatMap(value => Object.keys(value)));
      for (const key of keys) {
        if (dueFields.some(field => key === 'manual_' + field && keys.has(field))) continue;
        const currentPath = [...path, key];
        if (dueFields.includes(key) && keys.has('manual_' + key)) {
          const pair = value => ({ date: value['manual_' + key] ? value[key] : '', manual: !!value['manual_' + key] });
          const value = merge(pair(previous), pair(mine), pair(latest), currentPath, true);
          result[key] = value.date;
          result['manual_' + key] = value.manual;
        } else {
          result[key] = merge(previous[key], mine[key], latest[key], currentPath);
        }
      }
      return { ...result };
    }
    // Stage and reviewer arrays can merge field edits only while the saved identities and order agree.
    if (versions.every(value => Array.isArray(value) && value.length === previous.length)
      && previous.every((row, i) => row?.id && row.id === mine[i]?.id && row.id === latest[i]?.id)) {
      return previous.map((row, i) => merge(row, mine[i], latest[i], [...path, i]));
    }
    conflicts.push({ path, local: structuredClone(mine), remote: structuredClone(latest), milestone });
    return structuredClone(mine);
  }
  return { value: merge(base, local, remote, []), conflicts };
}

export async function publishPreview(request, config, generation, publish) {
  const started = generation();
  try {
    const preview = await request('/workflows/preview', 'POST', { config: structuredClone(config) });
    if (started !== generation()) return false;
    publish(preview);
    return true;
  } catch (error) {
    if (started !== generation()) return false;
    throw error;
  }
}

export function retryingMutation(request, makeId = uuid) {
  const attempts = new Map();
  return async (path, method, data) => {
    const operation = [path, method, data.action].join('|');
    const fingerprint = JSON.stringify(data);
    let attempt = attempts.get(operation);
    if (attempt?.fingerprint !== fingerprint) {
      attempt = { fingerprint, request_id: makeId() };
      attempts.set(operation, attempt);
    }
    const result = await request(path, method, { ...data, request_id: attempt.request_id });
    if (attempts.get(operation) === attempt) attempts.delete(operation);
    return result;
  };
}

export function buildExtension(detail, extension, decision, reason, dates, deliveryOn, confirmed) {
  const payload = {
    extension_id: extension.id, decision, reason, expected_schedule_version: detail.schedule_version,
    changes: [], confirm_final_change: false
  };
  if (decision === 'reject') return payload;
  for (const original of detail.plan.stages) {
    const changed = dates.find(stage => stage.id === original.id);
    if (!changed) continue;
    const { work_due, review_due } = changed;
    if (work_due !== original.work_due || review_due !== original.review_due) {
      payload.changes.push({ stage_id: original.id, work_due, review_due });
    }
  }
  if (!payload.changes.some(stage => stage.stage_id === extension.stage_id
      && stage.work_due === extension.proposed_due_on)) {
    throw new Error('กำหนดส่งงานขั้นตอนที่ขอเลื่อนต้องตรงกับวันที่เสนอ');
  }
  if (deliveryOn !== detail.plan.delivery_on) {
    if (!confirmed) throw new Error('ยืนยันการเปลี่ยนวันส่งมอบโครงการก่อนอนุมัติ');
    payload.delivery_on = deliveryOn;
    payload.confirm_final_change = true;
  }
  return payload;
}

export async function uploadArtifact(request, uploads, projectId, stageId, file, makeId = uuid) {
  if (!file.size || file.size > LIMIT || !MIME.includes(file.type)) {
    throw new Error('เลือกไฟล์ชนิดที่รองรับ ขนาดมากกว่า 0 และไม่เกิน 20 MiB');
  }
  let upload = uploads.get(file);
  if (upload?.reservation.project_id !== projectId || upload?.reservation.stage_id !== stageId) {
    const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    const reservation = {
      id: makeId(), project_id: projectId, stage_id: stageId, filename: file.name,
      mime_type: file.type, byte_size: file.size,
      sha256_hex: [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, '0')).join('')
    };
    upload = { reservation, verified: false };
    uploads.set(file, upload);
  }
  const { reservation } = upload;
  if (!upload.verified) {
    const reserved = await request('/workflows/artifacts', 'POST', reservation);
    if (!reserved.uploaded) await request('/workflows/artifacts/' + reservation.id, 'PUT', file);
    upload.verified = true;
  }
  return reservation.id;
}

export function reviewVideoKey(projectId, stageId, file, attemptKey = '') {
  return ['hamhang-review-video', projectId, stageId, attemptKey, file.name, file.size, file.lastModified].join(':');
}

async function xhrMediaTransfer({ url, token, body, onProgress = () => {}, renew }) {
  if (new URL(url).origin !== 'https://hhc-production-line.hhc-admin.workers.dev') {
    return mediaPart({url, token, body, onProgress});
  }
  const block = 16 * 1024 * 1024;
  let renewedAt=Date.now();
  for (let offset=0;offset<body.size;offset+=block) {
    if (Date.now()-renewedAt>420000) {
      token=await renew();
      renewedAt=Date.now();
    }
    const part=body.slice(offset,offset+block,'video/mp4');
    const result=await mediaPart({url,token,body:part,offset,onProgress:loaded=>onProgress(offset+loaded,body.size)});
    if (offset+part.size===body.size) return result;
    if (result?.state!=='partial') throw new Error('อัปโหลดวิดีโอไม่ครบ กรุณาลองอีกครั้ง');
  }
}

function mediaPart({url,token,body,onProgress,offset}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.responseType = 'json';
    xhr.setRequestHeader('Authorization', 'Bearer ' + token);
    if (offset!==undefined) xhr.setRequestHeader('X-PL-Offset', String(offset));
    xhr.setRequestHeader('Content-Type', 'video/mp4');
    xhr.upload.addEventListener('progress', event => onProgress(event.loaded, event.lengthComputable ? event.total : body.size));
    xhr.addEventListener('load', () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve(xhr.response ?? {});
      else reject(Object.assign(new Error('ส่งไฟล์วิดีโอไม่สำเร็จ'), { status: xhr.status }));
    });
    xhr.addEventListener('error', () => reject(new Error('เชื่อมต่อบริการวิดีโอไม่สำเร็จ')));
    xhr.addEventListener('abort', () => reject(new Error('ยกเลิกการอัปโหลดวิดีโอแล้ว')));
    xhr.send(body);
  });
}

export async function uploadReviewVideo(request, uploads, projectId, stageId, file, {
  makeId = uuid,
  transfer = xhrMediaTransfer,
  onProgress = () => {},
  persistence,
  attemptKey = '',
} = {}) {
  if (!(file instanceof Blob) || file.type !== 'video/mp4' || !/\.mp4$/i.test(file.name ?? '') ||
      !Number.isSafeInteger(file.size) || file.size < 1 || file.size > REVIEW_VIDEO_LIMIT) {
    throw new Error('เลือกวิดีโอ MP4/H.264 ขนาดมากกว่า 0 และไม่เกิน 2 GiB');
  }
  const key = reviewVideoKey(projectId, stageId, file, attemptKey);
  let upload = uploads.get(key);
  const persisted = persistence?.getItem(key);
  if (!upload) {
    const id = validId(persisted) ? persisted : makeId();
    upload = { id };
    uploads.set(key, upload);
    try { persistence?.setItem(key, id); } catch {}
  }
  const reserved = await request('/review/media/reservations', 'POST', {
    id: upload.id, project_id: projectId, stage_id: stageId, filename: file.name, byte_size: file.size,
  });
  if (reserved.committed === true && reserved.artifact?.id === upload.id && reserved.artifact.uploaded === true) return upload.id;
  if (reserved.expired === true && reserved.artifact?.id === upload.id && reserved.artifact.media_state === 'expired') {
    uploads.delete(key);
    try { persistence?.removeItem(key); } catch {}
    throw new Error('Media Agent reservation หมดอายุแล้ว กรุณาลองส่งอีกครั้งเพื่อสร้างรายการใหม่');
  }
  if (reserved.artifact?.id !== upload.id || reserved.artifact?.media_state !== 'reserved' ||
      typeof reserved.agent_origin !== 'string' || typeof reserved.ticket !== 'string') {
    throw new Error('ยืนยันสิทธิ์ส่งไฟล์ไม่ได้');
  }
  const result = await transfer({
    url: reserved.agent_origin + '/v1/media/' + encodeURIComponent(upload.id), token: reserved.ticket,
    body: file, onProgress,
    renew: async () => {
      const next=await request('/review/media/reservations','POST',{
        id:upload.id,project_id:projectId,stage_id:stageId,filename:file.name,byte_size:file.size,
      });
      if(next.agent_origin!==reserved.agent_origin||next.artifact?.id!==upload.id||!next.ticket)
        throw new Error('สิทธิ์ส่งวิดีโอหมดอายุ กรุณาตรวจสถานะงานอีกครั้ง');
      return next.ticket;
    },
  });
  if (['deleted', 'expired'].includes(result?.state)) {
    uploads.delete(key);
    try { persistence?.removeItem(key); } catch {}
    throw new Error('Media Agent ยกเลิก reservation นี้แล้ว กรุณาลองส่งอีกครั้งเพื่อสร้างรายการใหม่');
  }
  if (result?.state !== 'committed') throw new Error('กำลังรอยืนยันไฟล์วิดีโอ กรุณาลองส่งอีกครั้ง');
  return upload.id;
}

export function reviewDeepLink(projectId, submissionId, stageId, artifactId) {
  if (!validId(projectId) || !validId(submissionId)) return '';
  if (stageId === undefined && artifactId === undefined) return '/review.html?' + new URLSearchParams({ project: projectId, submission: submissionId });
  if (!validId(stageId) || !validId(artifactId)) return '';
  return '/review.html?' + new URLSearchParams({ project: projectId, stage: stageId, submission: submissionId, artifact: artifactId });
}

export function reviewLinkForSubmission(projectId, stageId, submission) {
  const artifactId = submission?.review_artifact_id;
  return submission?.artifact_ids?.includes(artifactId) ? reviewDeepLink(projectId, submission.id, stageId, artifactId) : '';
}

export function reviewThreadLink(detail, stageId, revisionId, rootId) {
  if (!validId(rootId)) return '';
  const stage = detail.runtime?.stages?.find(item => item.id === stageId);
  const revision = stage?.submissions?.find(item => item.id === revisionId);
  const href = reviewLinkForSubmission(detail.id, stageId, revision);
  return href ? href + '&root=' + encodeURIComponent(rootId) : '';
}

export function workflowTaskTarget(detail, stageId, taskId, userId) {
  if (!validId(stageId) || !validId(detail?.id)) return null;
  const { live, stage, round } = currentStage(detail, stageId);
  if (!stage || live?.id !== stage.id) return null;
  const caps = stageCapabilities(detail, stage);
  const task = { project_id: detail.id, stage_id: stage.id };
  if (detail.status === 'active' && taskId === `workflow:work:${detail.id}:${stage.id}`
      && live.status === 'assigned' && caps.submit) {
    return { stage, task: { ...task, kind: 'work' } };
  }
  if (detail.status === 'active' && live.status === 'review' && caps.review && round) {
    const slot = round.slots.find(item => item.status === 'pending' && item.reviewer_id === userId
      && taskId === `workflow:review:${round.id}:${item.id}`);
    const submission = live.submissions?.find(item => item.id === round.revision_id);
    if (slot && submission) {
      const reviewHref = reviewLinkForSubmission(detail.id, stage.id, submission);
      if (stage.review_video && !reviewHref) return null;
      return { stage, task: { ...task, kind: 'review', round_id: round.id, slot_id: slot.id }, reviewHref };
    }
  }
  const extension = caps.plan && live.status === 'assigned' && detail.runtime.extensions?.find(item =>
    item.stage_id === stage.id && item.status === 'pending' && taskId === 'workflow:extension:' + item.id);
  if (detail.status === 'active' && extension) {
    return { stage, task: { ...task, kind: 'extension' }, extension };
  }
  const submission = live.submissions?.find(item =>
    taskId === `workflow:work:${detail.id}:${stage.id}:${item.id}`);
  if (submission) return { stage, completed: true, submission };
  for (const completedRound of live.rounds ?? []) {
    const slot = completedRound.slots?.find(item => item.reviewer_id === userId
      && ['approved','rejected'].includes(item.status)
      && taskId === `workflow:review:${completedRound.id}:${item.id}`);
    const reviewed = live.submissions?.find(item => item.id === completedRound.revision_id);
    if (slot && reviewed) return { stage, completed: true, submission: reviewed, round: completedRound, slot };
  }
  return null;
}

export function completedWorkflowTaskMarkup(linked,detail,who){
  const review=linked.slot
    ? '<p><strong data-i18n="reviewResult">ผลรอบตรวจ</strong> · '+statusLabel(linked.slot.status)
      +' · '+esc(who(linked.slot.reviewer_id))
      +(linked.slot.decision_at?' · '+time(linked.slot.decision_at):'')+'</p>'
      +(linked.slot.reason?readable(linked.slot.reason):'')
    : '';
  return '<section class="wf-panel wf-stack" aria-labelledby="wf-linked-task">'
    +'<h2 id="wf-linked-task" tabindex="-1"><span data-i18n="taskHistory">ประวัติงาน</span> · '+esc(linked.stage.title)+'</h2>'
    +revisionCard(linked.submission,detail.id,linked.stage.id)+review+'</section>';
}

const statuses = {
  draft: 'แบบร่าง', active: 'กำลังดำเนินการ', closed: 'ปิดโครงการแล้ว',
  waiting: 'รอขั้นตอนก่อนหน้า', assigned: 'รอส่งงาน', review: 'กำลังตรวจ',
  approved: 'อนุมัติแล้ว', returned: 'ส่งกลับแก้ไข', pending: 'รอดำเนินการ',
  rejected: 'ปฏิเสธ', cancelled: 'ยกเลิก', superseded: 'คำขอสิ้นสุด'
};
const kinds = { text: 'ข้อความ / Plot', file: 'ไฟล์', link: 'ลิงก์พร้อมไฟล์หลักฐาน' };
const weekdays = ['จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์', 'อาทิตย์'];
const names = {
  title: 'ชื่อ', brief: 'บรีฟ', deliverable: 'สิ่งที่ต้องส่ง', starts_on: 'วันเริ่มโครงการ',
  delivery_on: 'วันส่งมอบโครงการ', assignee_id: 'ผู้รับมอบหมาย', work_due: 'กำหนดส่งงาน',
  review_due: 'กำหนดตรวจ', work_weight: 'น้ำหนักช่วงทำงาน', review_weight: 'น้ำหนักช่วงตรวจ',
  min_work_days: 'จำนวนวันทำงานขั้นต่ำ', min_review_days: 'จำนวนวันตรวจขั้นต่ำ',
  submission_kind: 'รูปแบบการส่ง', reviewer_id: 'ผู้ตรวจ', backup_id: 'ผู้ตรวจสำรอง',
  cutoff: 'เวลาตัดรอบ', day_policy: 'วิธีนับวัน', mode: 'รูปแบบ', weekdays: 'วันทำการ', holidays: 'วันหยุด',
  artifact_ids: 'ไฟล์หลักฐาน', reason: 'เหตุผล', link: 'ลิงก์อ้างอิง', proposed_due_on: 'กำหนดที่เสนอ',
  review_video: 'วิดีโอสำหรับตรวจแบบเฟรม',
  project_capacity: 'พื้นที่ข้อมูลโครงการ'
};

export function workflowStageStatusText(stage,status) {
  if (stage?.completion_mode === 'submit' && status === 'completed') return 'ส่งต่อแล้ว';
  return statuses[status] || status || '—';
}

export function predecessorRevisionHeading(stage) {
  return stage?.completion_mode === 'submit'
    ? 'ฉบับส่งตรงจากขั้นตอนก่อนหน้า' : 'ฉบับอนุมัติจากขั้นตอนก่อนหน้า';
}
const validationText = {
  'Enter a title of 1–240 characters': 'กรอกชื่อโครงการ 1–240 ตัวอักษร',
  'Enter the project brief': 'กรอกบรีฟโครงการ',
  'Enter title': 'กรอกชื่อขั้นตอน',
  'Enter brief': 'กรอกบรีฟขั้นตอน',
  'Enter deliverable': 'กรอกสิ่งที่ต้องส่ง',
  'Enter an ISO start date': 'เลือกวันเริ่มโครงการ',
  'Choose a later final date within ten years': 'เลือกวันส่งมอบหลังวันเริ่ม และภายในสิบปี',
  'Select an eligible assignee': 'เลือกผู้รับมอบหมายจากรายชื่อที่พร้อมรับงาน',
  'Select at least one reviewer': 'เพิ่มผู้ตรวจอย่างน้อยหนึ่งคน',
  'Select a distinct eligible person other than the assignee': 'เลือกสมาชิกที่มีสิทธิ์ โดยใช้ชื่อคนละคนกับผู้รับงานและผู้ตรวจคนอื่น',
  'Enter a positive interval weight': 'กรอกน้ำหนักช่วงเวลามากกว่า 0',
  'Enter a positive whole number of days': 'กรอกจำนวนวันเป็นจำนวนเต็มมากกว่า 0',
  'Select an ordered date inside the project window with the required interval; final review must match delivery':
    'เลือกวันที่ตามลำดับและอยู่ในช่วงโครงการ เว้นช่วงให้ครบตามขั้นต่ำ และให้วันตรวจสุดท้ายตรงกับวันส่งมอบ',
  'Use HH:MM (24 hour)': 'กรอกเวลาแบบ 24 ชั่วโมง (HH:MM)',
  'Select distinct weekdays 1 through 7': 'เลือกวันทำการอย่างน้อยหนึ่งวัน',
  'Use up to 1000 ISO holiday dates': 'ใช้รูปแบบ YYYY-MM-DD ได้สูงสุด 1,000 วัน',
  'Select an active planner': 'เลือกผู้วางแผนที่ยังใช้ระบบได้',
  'Select a distinct eligible substitute': 'เลือกผู้ตรวจแทนที่มีสิทธิ์และยังไม่ได้อยู่ในช่องตรวจอื่น',
  'Stage submitted': 'สิ้นสุดคำขอเมื่อส่งงานแล้ว'
};
const fileHelp = 'ไฟล์ละไม่เกิน 20 MiB • TXT, PDF, JPG, PNG, WebP, MP3, WAV, MP4, WebM, DOCX หรือ XLSX';
const capacityHelp = 'หากต้องส่ง Plot หรือเนื้อหาชิ้นใหญ่ ให้กรอกสรุปสั้น ๆ และแนบฉบับเต็มเป็นไฟล์หลักฐาน';
const localeTag=()=>typeof window!=='undefined' && window.HamhangLocale?.language()==='en'?'en-GB':'th-TH';
const mib = new Intl.NumberFormat('th-TH', { maximumFractionDigits: 2 });
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);
const parallelValidationKeys = {
  'Select the supported Planner launch stages':'parallelValidationStages',
  'Select the same single review lead for each reviewed stage':'parallelValidationSameLead',
  'Select a review lead other than each assignee':'parallelValidationDistinctLead'
};
export function parallelPreviewErrors(errors) {
  if(!Array.isArray(errors)) return [];
  return errors.filter(item=>item && typeof item.message==='string' && Object.hasOwn(parallelValidationKeys,item.message)
    && typeof item.field==='string' && /^(stage_flow|stages(?:\.\d+(?:\.reviewers)?)?)$/.test(item.field));
}
export function parallelLaunchErrorKey(error,{pending=false,recovering=false}={}) {
  if(error?.status===401 || error?.code==='sign_in_required') return 'session_expired';
  if(error?.status===403 || error?.code==='workflow_forbidden') return 'action_denied';
  if(error?.status===409) return 'conflict';
  if(error?.code==='parallel_recovery_lock_timeout') return 'recovery_lock_timeout';
  if(error?.code==='parallel_recovery_timeout') return recovering?'recovery_unconfirmed':'service_unavailable';
  if(typeof error?.code==='string' && error.code.startsWith('parallel_recovery_')) return recovering?'recovery_unconfirmed':'recovery_storage';
  if(error?.code==='parallel_invalid_people') return 'invalid_people';
  if(recovering) return 'recovery_unconfirmed';
  if(pending) return 'service_unavailable';
  if(error?.status===400) return 'invalid_request';
  return 'workflow_unavailable';
}
export function validationMessageMarkup(message) {
  const key=Object.hasOwn(parallelValidationKeys,message) ? parallelValidationKeys[message] : undefined;
  return key ? '<span data-i18n="'+key+'">'+esc(message)+'</span>' : esc(validationText[message] ?? message);
}
const validId = value => /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value ?? '');
const projectPath = id => '/workflows/' + encodeURIComponent(id);
const projectLink = id => '/workflows.html?project=' + encodeURIComponent(id);
const listPath = cursor => cursor ? '/workflows?after=' + encodeURIComponent(cursor) + '&limit=50' : '/workflows';
const displayDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value ?? '') ? new Intl.DateTimeFormat(localeTag(),{dateStyle:'medium',timeZone:'Asia/Bangkok'}).format(new Date(value+'T00:00:00+07:00')) : '—';
const dateHtml = value => /^\d{4}-\d{2}-\d{2}$/.test(value ?? '') ? '<time data-locale-date datetime="'+value+'">'+esc(displayDate(value))+'</time>' : '—';
const time = value => Number.isFinite(Date.parse(value)) ? '<time data-locale-time datetime="' + esc(value) + '">' + new Intl.DateTimeFormat(localeTag(),{dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Bangkok'}).format(new Date(value)) + '</time>' : '—';
const readable = value => '<p class="wf-text">' + esc(value || '—') + '</p>';
const required = '<span class="wf-required" aria-hidden="true"> *</span>';
const personName = person => [person.full_name, person.username && '@' + person.username].filter(Boolean).join(' ');
const systemTextKeys={'ส่งงาน':'submit','ส่งฉบับแก้ไข':'reviseSubmit','อนุมัติฉบับนี้':'approve','ส่งกลับแก้ไข':'return',
  'บันทึกอุปสรรค':'blocker','โหลดสถานะล่าสุด':'reloadLatest','ก่อนหน้า':'previous','ถัดไป':'next','ข้อความ / Plot':'kindText','ข้อความประกอบ':'messageNote',
  'ลิงก์ประกอบ (ไม่บังคับ)':'optionalLink','ลิงก์อ้างอิง (http หรือ https)':'referenceLink',
  'ไฟล์ประกอบ':'supportingFiles','ไฟล์หลักฐานที่เก็บไว้':'evidenceFiles','เหตุผลที่ส่งกลับ':'returnReasonLabel'};
const systemLabel=text=>systemTextKeys[text]?'<span data-i18n="'+systemTextKeys[text]+'">'+esc(text)+'</span>':esc(text);
const field = (name, control, isRequired = false) => '<label><span>' + systemLabel(name) + (isRequired ? required : '')
  + '</span>' + control + '</label>';
const button = (text, command, extra = '') => '<button type="button" data-wf="' + command + '" ' + extra + '>' + systemLabel(text) + '</button>';
export const projectNavLabels=()=>({
  allProjects:'<a class="wf-action-link" href="/workflows.html" data-i18n="projectList">รายการโครงการ</a>',
  create:'<a class="wf-action-link" href="/workflows.html?new=1" data-i18n="createProjectAction">+ สร้างโครงการ</a>',
  templates:'<a class="wf-action-link" href="/workflows-templates.html" data-i18n="templates">แม่แบบงานและการมอบหมาย</a>',
  reload:button('โหลดสถานะล่าสุด','reload')
});
export const uncertainSubmitGuidance=()=>'<p data-i18n="submitUnconfirmed">ยังยืนยันผลการส่งไม่ได้ กดส่งอีกครั้งด้วยข้อมูลเดิม หรือโหลดสถานะล่าสุดเพื่อตรวจผล</p>'+button('โหลดสถานะล่าสุด','reload');
export function projectListMarkup(projects,list,cursors) {
  const cursor=cursors.at(-1);
  const canNext=list?.has_more && validId(list.next_cursor) && list.next_cursor!==cursor;
  return '<section class="wf-panel wf-stack" aria-labelledby="wf-list-page">'
    + '<h2 id="wf-list-page" tabindex="-1" data-i18n="projectListPage">หน้ารายการโครงการ</h2>'
    + (projects.length ? '<ul class="wf-ledger">' + projects.map(project => '<li><div class="wf-stage-header">'
      + '<a href="' + esc(projectLink(project.id)) + '"><strong>' + esc(project.title) + '</strong></a>'
      + statusLabel(project.status) + '</div><p class="muted"><span data-i18n="startLabel">เริ่ม</span> ' + dateHtml(project.starts_on)
      + ' · <span data-i18n="deliveryLabel">ส่งมอบ</span> ' + dateHtml(project.delivery_on) + '</p></li>').join('') + '</ul>'
      : '<p class="muted" data-i18n="emptyProjectList">ไม่มีโครงการในหน้านี้</p>')
    + '<nav class="row" aria-label="เปลี่ยนหน้ารายการโครงการ" data-i18n-aria="projectPagination">'
    + button('ก่อนหน้า','list-previous',cursors.length === 1 ? 'disabled' : '')
    + '<span class="muted"><span data-i18n="pageLabel">หน้า</span> ' + cursors.length + ' · <span data-i18n="perPage">สูงสุด 50 โครงการต่อหน้า</span>'
    + (Number.isFinite(list?.total_projects) ? ' · <span data-i18n="totalProjects">ทั้งหมด</span> ' + esc(list.total_projects) + ' <span data-i18n="projectCount">โครงการ</span>' : '') + '</span>'
    + button('ถัดไป','list-next',canNext ? '' : 'disabled') + '</nav></section>';
}
const input = (path, value, type = 'text', attributes = '') => '<input data-path="' + path + '" type="' + type
  + '" value="' + esc(value) + '" ' + attributes + '>';
const textarea = (path, value) => '<textarea data-path="' + path + '" rows="3">' + esc(value) + '</textarea>';
const options = (values, selected) => values.map(([value, text]) => '<option value="' + esc(value)
  + '"' + (String(selected ?? '') === String(value) ? ' selected' : '') + '>' + esc(text) + '</option>').join('');
const select = (path, values, selected) => '<select data-path="' + path + '">' + options(values, selected) + '</select>';
const check = (name, label, checked = false) => '<label class="check-label"><input type="checkbox" name="' + name
  + '"' + (checked ? ' checked' : '') + '> ' + esc(label) + '</label>';

function webLink(value) {
  try {
    const url = new URL(value);
    if (['https:', 'http:'].includes(url.protocol)) return url.href;
  } catch { /* Draft input can contain an incomplete link. */ }
  return '';
}

function fieldName(path) {
  const parts = String(path || '').split('.');
  return parts.map((part, index) => {
    if (part === 'stages') return 'ขั้นตอน';
    if (part === 'reviewers') return 'ลำดับผู้ตรวจ';
    if (index && /^\d+$/.test(part)) return String(Number(part) + 1);
    return names[part] ?? part;
  }).join(' ');
}

export function validationFieldMarkup(path) {
  const labels={stages:['stage','ขั้นตอน'],reviewers:['validationReviewers','ลำดับผู้ตรวจ'],
    reviewer_id:['validationReviewer','ผู้ตรวจ'],stage_flow:['validationStageFlow','ลำดับขั้นตอน']};
  return String(path || '').split('.').map((part,index)=>{
    if(Object.hasOwn(labels,part)) return '<span data-i18n="'+labels[part][0]+'">'+esc(labels[part][1])+'</span>';
    if(index && /^\d+$/.test(part)) return esc(String(Number(part)+1));
    return esc(Object.hasOwn(names,part) ? names[part] : part);
  }).join(' ');
}

function policyFields(config, id) {
  const { day_policy: policy, cutoff } = config;
  return '<fieldset class="wf-policy"><legend>ปฏิทินกำหนดส่ง</legend><div class="field-grid">'
    + field('วิธีนับวัน', select('day_policy.mode', [['calendar', 'วันปฏิทิน'], ['working', 'วันทำการ']], policy.mode))
    + field('เวลาตัดรอบ (Asia/Bangkok)', input('cutoff', cutoff, 'time', 'required'))
    + '</div><div class="wf-working" data-working ' + (policy.mode !== 'working' ? 'hidden' : '') + '>'
    + '<fieldset><legend>วันทำการประจำสัปดาห์</legend><div class="row">'
    + weekdays.map((day, i) => check('weekday-' + (i + 1), day, policy.weekdays?.includes(i + 1))).join('')
    + '</div></fieldset>'
    + field('วันหยุดเพิ่มเติม (YYYY-MM-DD แยกบรรทัดหรือจุลภาค)', '<textarea id="' + id
      + '" data-path="day_policy.holidays" rows="2">' + esc(policy.holidays?.join('\n')) + '</textarea>')
    + '</div></fieldset>';
}

function policySummary(config) {
  const policy = config.day_policy;
  const mode = policy?.mode === 'working'
    ? '<span data-i18n="workingDays">วันทำการ</span> ' + (policy.weekdays ?? []).map(index => {
        const key = ['monday','tuesday','wednesday','thursday','friday','saturday','sunday'][index - 1];
        return key ? '<span data-i18n="'+key+'">'+esc(weekdays[index - 1])+'</span>' : '';
      }).join(', ') + (policy.holidays?.length ? ' • <span data-i18n="holidaysLabel">หยุด</span> ' + policy.holidays.map(dateHtml).join(', ') : '')
    : '<span data-i18n="calendarDays">วันปฏิทิน</span>';
  return '<p class="muted">' + mode + ' • <span data-i18n="scheduleCutoff">ตัดรอบ</span> ' + esc(config.cutoff || '—') + ' (Asia/Bangkok)</p>';
}

function peopleOptions(people, current, placeholder) {
  const choices = [['', placeholder], ...people.map(person => [person.user_id, personName(person)])];
  if (current && !people.some(person => person.user_id === current)) choices.push([current, 'รายชื่อเดิมใช้ไม่ได้ กรุณาเลือกใหม่']);
  return choices;
}

function stageFields(stage, index, count, people, predecessors = null, fixedPattern = false) {
  const path = 'stages.' + index + '.';
  const directSubmit=fixedPattern&&stage.completion_mode==='submit';
  const disabled = condition => condition ? 'disabled' : '';
  const controls = fixedPattern?'<p class="muted">Pattern คงที่ · '+esc(stage.stage_type)+' · '
    +(directSubmit?'ส่งตรงไป Editor':'ต้องผ่าน Lead')+'</p>':'<div class="row" data-stage="' + esc(stage.id) + '">'
    + button('ขึ้น', 'up', disabled(!index) + ' aria-label="เลื่อนขั้นตอน ' + (index + 1) + ' ขึ้น"')
    + button('ลง', 'down', disabled(index === count - 1) + ' aria-label="เลื่อนขั้นตอน ' + (index + 1) + ' ลง"')
    + button('ลบ', 'remove', disabled(count === 1) + ' aria-label="ลบขั้นตอน ' + (index + 1) + '"') + '</div>';
  const intervals = dueFields.filter(key=>!directSubmit||key==='work_due').map((key, i) => {
    const prefix = i === 0 ? 'work' : 'review';
    const weight = prefix + '_weight';
    const minimum = 'min_' + prefix + '_days';
    return '<fieldset class="wf-editor"><legend>' + (i === 0 ? 'ช่วงทำงาน' : 'ช่วงตรวจงาน') + '</legend>'
      + field(names[key], input(path + key, stage[key], 'date', 'aria-required="true"'), true)
      + '<p class="wf-preview-date wf-subtle" data-preview-date="' + path + key + '"></p>'
      + '<div class="field-grid">'
      + field(names[weight], input(path + weight, stage[weight], 'number', 'min="0.001" step="any" aria-required="true"'), true)
      + field(names[minimum], input(path + minimum, stage[minimum], 'number', 'min="1" step="1" aria-required="true"'), true)
      + '</div></fieldset>';
  }).join('');
  const slots = stage.reviewers.map((slot, i) => {
    const reviewPath = path + 'reviewers.' + i + '.';
    return '<li class="wf-editor"><div class="field-grid">'
      + field('ผู้ตรวจคนที่ ' + (i + 1), select(reviewPath + 'reviewer_id',
        peopleOptions(eligibility(people, stage, i, 'reviewer_id'), slot.reviewer_id, 'เลือกผู้ตรวจ'), slot.reviewer_id), true)
      + field('ผู้ตรวจสำรองคนที่ ' + (i + 1), select(reviewPath + 'backup_id',
        peopleOptions(eligibility(people, stage, i, 'backup_id'), slot.backup_id, 'ไม่มีผู้ตรวจสำรอง'), slot.backup_id))
      + '</div><div data-stage="' + esc(stage.id) + '" data-slot="' + esc(slot.id) + '">'
      + button('ลบผู้ตรวจ ' + (i + 1), 'slot-remove', disabled(stage.reviewers.length === 1)) + '</div></li>';
  }).join('');
  return '<li class="wf-stage wf-editor" id="wf-stage-' + esc(stage.id) + '">'
    + '<div class="wf-stage-header"><h3>ขั้นตอน ' + (index + 1)
    + '<span data-stage-title>' + (stage.title ? ' · ' + esc(stage.title) : '') + '</span></h3>' + controls + '</div>'
    + (fixedPattern?'<p><strong>'+esc(stage.title)+'</strong></p>'+readable(stage.brief)
      +'<p><strong>สิ่งที่ต้องส่ง</strong> · '+esc(stage.deliverable)+'</p>'
      :field('ชื่อขั้นตอน', input(path + 'title', stage.title, 'text', 'aria-required="true"'), true)
        + field('บรีฟขั้นตอน', textarea(path + 'brief', stage.brief), true)
        + field('สิ่งที่ต้องส่ง', textarea(path + 'deliverable', stage.deliverable), true))
    + (predecessors && index>0 ? '<fieldset class="wf-editor"><legend>เริ่มหลังอนุมัติงานใดบ้าง</legend>'
      + predecessors.map((prior,i)=>'<label><input type="checkbox" data-graph-stage="'+esc(stage.id)
        +'" data-graph-prior="'+esc(prior.id)+'" '+((stage.depends_on??[]).includes(prior.id)?'checked':'')+'> '
        +esc(prior.title||'ขั้นตอน '+(i+1))+'</label>').join('')+'</fieldset>' : '')
    + '<div class="field-grid">'
    + field('ผู้รับมอบหมาย', select(path + 'assignee_id', peopleOptions(people, stage.assignee_id, 'เลือกผู้รับมอบหมาย'), stage.assignee_id), true)
    + (fixedPattern?'<p>รูปแบบการส่ง · '+esc(kinds[stage.submission_kind])+'</p>'
      :field('รูปแบบการส่ง', select(path + 'submission_kind', Object.entries(kinds), stage.submission_kind)))
    + '</div>' + (fixedPattern?'<p class="muted">รุ่นนี้ใช้การส่งข้อความ ไม่เปิด Review วิดีโอ</p>':reviewVideoAvailable
      ? '<label class="check-label"><input type="checkbox" name="review_video" data-path="' + path + 'review_video"'
        + (stage.review_video ? ' checked' : '') + '> ใช้หน้า Review วิดีโอและคอมเมนต์ตามเฟรม</label>'
      : '<p class="muted">หน้า Review วิดีโอยังไม่เปิดในรุ่นนี้</p>')
    + '<div class="field-grid">' + intervals + '</div>'
    + (directSubmit?'<p class="muted">Footage จะเข้าคิว Editor ทันที โดยไม่สร้างผู้ตรวจปลอม</p>':'<fieldset class="wf-editor"><legend>ผู้ตรวจที่ต้องอนุมัติทั้งหมด</legend><ol class="wf-reviewers">' + slots
    + '</ol><div data-stage="' + esc(stage.id) + '">'
    + button('+ เพิ่มผู้ตรวจ', 'slot-add', disabled(stage.reviewers.length >= 8)) + '</div></fieldset>')+'</li>';
}

function statusLabel(status) {
  const key={draft:'statusDraft',active:'statusActive',closed:'statusClosed',waiting:'statusWaiting',assigned:'statusAssigned',review:'statusReview',approved:'statusApproved',returned:'statusReturned',pending:'statusPending',rejected:'statusRejected',cancelled:'statusCancelled',superseded:'statusSuperseded'}[status];
  return '<span class="wf-status" data-status="' + esc(status) + '"'+(key?' data-i18n="'+key+'"':'')+'>' + esc(workflowStageStatusText(null,status)) + '</span>';
}

function workflowStageStatusLabel(stage,status) {
  if(stage?.completion_mode==='submit' && status==='completed') return '<span class="wf-status" data-status="completed" data-i18n="statusDirect">ส่งต่อแล้ว</span>';
  return statusLabel(status);
}

function artifactLinks(ids) {
  const links = (ids ?? []).filter(validId).map((id, index) => '<a href="/api/workflows/artifacts/'
    + encodeURIComponent(id) + '"><span data-i18n="downloadEvidence">ดาวน์โหลดไฟล์หลักฐาน</span> ' + (index + 1) + '</a>');
  return links.length ? '<ul class="wf-ledger">' + links.map(link => '<li>' + link + '</li>').join('') + '</ul>' : '';
}

export function locateArtifact(detail, id) {
  if (!validId(id)) return null;
  for (const stage of detail.runtime?.stages ?? []) {
    const revision = stage.submissions?.find(item => item.artifact_ids?.includes(id));
    if (revision) return { stageId: stage.id, revision };
  }
  return null;
}

function revisionCard(submission, projectId, stageId) {
  if (!submission) return '';
  const url = webLink(submission.link);
  const reviewUrl = reviewLinkForSubmission(projectId, stageId, submission);
  return '<div class="wf-revision wf-stack"><p><strong><span data-i18n="revision">ฉบับที่</span> ' + esc(submission.revision)
    + '</strong> · <span data-i18n="submittedAt">ส่งเมื่อ</span> ' + time(submission.submitted_at) + '</p>'
    + '<p class="muted"><span data-i18n="dueAtSubmission">กำหนดเมื่อส่ง</span> ' + dateHtml(submission.due_on)
    + ' · <span data-i18n="baseline">แผนเริ่มต้น</span> ' + dateHtml(submission.baseline_due_on) + '</p>'
    + (submission.body ? readable(submission.body) : '')
    + (reviewUrl ? '<p><a class="wf-review-link" href="' + esc(reviewUrl) + '">เปิดหน้า Review วิดีโอและคอมเมนต์ →</a></p>' : '')
    + (url ? '<p><a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer" data-i18n="openReference">เปิดลิงก์อ้างอิง ↗</a></p>' : '')
    + artifactLinks(submission.artifact_ids?.filter(id => id !== submission.review_artifact_id)) + '</div>';
}

const eventTitles = {
  created: 'สร้างโครงการ', draft_saved: 'บันทึกแบบร่าง', started: 'เริ่มโครงการและยืนยันแผนตั้งต้น',
  assigned: 'มอบหมายงาน', stage_assigned: 'มอบหมายงาน', submitted: 'ส่งงาน', resubmitted: 'ส่งงานฉบับใหม่',
  approved: 'อนุมัติ', returned: 'ส่งกลับแก้ไข', review_approved: 'ผู้ตรวจอนุมัติ', review_returned: 'ผู้ตรวจส่งกลับแก้ไข',
  stage_approved: 'ขั้นตอนผ่านการตรวจ', handoff: 'ส่งต่องาน', delivered: 'ส่งงานสุดท้าย',
  closed: 'ปิดโครงการ', reviewer_replaced: 'เปลี่ยนผู้ตรวจ', blocker: 'บันทึกอุปสรรค',
  extension_requested: 'ขอเลื่อนส่ง', extension_rejected: 'ปฏิเสธคำขอเลื่อนส่ง',
  extension_approved: 'อนุมัติคำขอเลื่อนส่ง', extension_superseded: 'คำขอเลื่อนส่งสิ้นสุด'
};
const eventKeys={created:'eventCreated',draft_saved:'eventDraft',started:'eventStarted',assigned:'eventAssigned',stage_assigned:'eventAssigned',
  submitted:'eventSubmitted',resubmitted:'eventResubmitted',approved:'eventApproved',returned:'eventReturned',review_approved:'eventReviewApproved',
  review_returned:'eventReviewReturned',stage_approved:'eventStageApproved',handoff:'eventHandoff',delivered:'eventDelivered',closed:'eventClosed',
  reviewer_replaced:'eventReviewerReplaced',blocker:'eventBlocker',extension_requested:'eventExtensionRequested',extension_rejected:'eventExtensionRejected',
  extension_approved:'eventExtensionApproved',extension_superseded:'eventExtensionSuperseded'};

function duration(seconds) {
  if (seconds == null) return '—';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 1) return seconds === 0 ? '0 <span data-i18n="minuteUnit">นาที</span>' : '<span data-i18n="lessMinute">น้อยกว่า 1 นาที</span>';
  const parts = [];
  if (minutes >= 1440) parts.push(Math.floor(minutes / 1440) + ' <span data-i18n="dayUnit">วัน</span>');
  if (minutes % 1440 >= 60) parts.push(Math.floor(minutes % 1440 / 60) + ' <span data-i18n="hourUnit">ชม.</span>');
  if (minutes % 60) parts.push(minutes % 60 + ' <span data-i18n="minuteUnit">นาที</span>');
  return parts.join(' ');
}

function onTime(value) {
  return value === true ? '<span data-i18n="onTime">ทันกำหนด</span>' : value === false ? '<span data-i18n="late">เกินกำหนด</span>' : '—';
}

export function timeline(detail, titleFor, who) {
  const history = [...(detail.history ?? [])].sort((a, b) => a.seq - b.seq);
  const { metrics = {} } = detail;
  const summary = [
    ['คำขอเลื่อนที่รอ', 'extension_pending','pendingExtensions'], ['อนุมัติให้เลื่อน', 'extension_approved','approvedExtensions'],
    ['ปฏิเสธคำขอเลื่อน', 'extension_rejected','rejectedExtensions'], ['กำหนดที่เปลี่ยน', 'approved_date_changes','changedDeadlines'],
    ['รอบแก้ไขงาน', 'rework_rounds','reworkRounds'], ['ครั้งที่เปลี่ยนผู้ตรวจ', 'reviewer_replacements','reviewerChanges']
  ];
  const counts = summary.map(([label, key,localeKey]) => '<div><dt data-i18n="'+localeKey+'">' + label + '</dt><dd>' + esc(metrics[key] ?? 0) + '</dd></div>').join('');
  const timing = (metrics.stages ?? []).map(stage => '<tr><th scope="row">' + esc(titleFor(stage.stage_id))
    + '</th><td>' + time(stage.available_at) + '</td><td>' + time(stage.submitted_at) + '</td><td>'
    + time(stage.handoff_at) + '</td><td>' + onTime(stage.first_submission_on_time)
    + '</td><td>' + onTime(stage.baseline_on_time) + '</td><td>' + onTime(stage.approved_on_time)
    + '</td><td>' + duration(stage.upstream_wait_seconds) + '</td><td>' + duration(stage.review_seconds)
    + '</td><td>' + esc(stage.rework_rounds) + '</td></tr>').join('');
  const rows = history.map(event => {
    const data = event.detail ?? {};
    const request = detail.runtime?.extensions?.find(item => item.id === data.extension_id);
    const stageId = data.stage_id || request?.stage_id;
    const threads = Array.isArray(data.review_thread_ids) ? data.review_thread_ids
      .map(id => reviewThreadLink(detail, stageId, data.revision_id, id)).filter(Boolean) : [];
    const changes = (data.changes ?? []).flatMap(change => dueFields.flatMap(key => {
      const before = change['old_' + key];
      const after = change['new_' + key];
      return before === after ? [] : ['<li>' + esc(titleFor(change.stage_id)) + ' · <span data-i18n="'
        + (key === 'work_due' ? 'workDue' : 'reviewDue') + '">' + esc(names[key]) + '</span> · '
        + dateHtml(before) + ' → ' + dateHtml(after) + '</li>'];
    }));
    if (data.new_delivery_on && data.new_delivery_on !== data.old_delivery_on) {
      changes.push('<li><span data-i18n="deliveryDate">วันส่งมอบโครงการ</span> · ' + dateHtml(data.old_delivery_on) + ' → ' + dateHtml(data.new_delivery_on) + '</li>');
    }
    return '<li><strong>' + (eventKeys[event.type]?'<span data-i18n="'+eventKeys[event.type]+'">'+esc(eventTitles[event.type])+'</span>':esc(event.type)) + (stageId ? ' · ' + esc(titleFor(stageId)) : '')
      + '</strong><p class="muted">' + time(event.created_at) + ' · ' + esc(event.actor_name || who(event.actor_id)) + '</p>'
      + (data.old_reviewer_id ? '<p>' + esc(who(data.old_reviewer_id)) + ' → ' + esc(who(data.substitute_id)) + '</p>' : '')
      + (data.proposed_due_on ? '<p><span data-i18n="proposedDate">วันที่เสนอ</span> ' + dateHtml(data.proposed_due_on) + '</p>' : '')
      + (data.next_stage_id ? '<p><span data-i18n="handedTo">ส่งต่อให้</span> ' + esc(who(data.assignee_id)) + ' · ' + esc(titleFor(data.next_stage_id))
        + ' · <span data-i18n="due">กำหนด</span> ' + dateHtml(data.due_on) + '</p>' : '')
      + (event.type === 'assigned' ? '<p><span data-i18n="assignedTo">มอบหมายให้</span> ' + esc(who(data.assignee_id))
        + ' · <span data-i18n="due">กำหนด</span> ' + dateHtml(data.due_on) + '</p>' : '')
      + (data.revision ? '<p><span data-i18n="revision">ฉบับที่</span> ' + esc(data.revision) + ' · <span data-i18n="due">กำหนด</span> ' + dateHtml(data.due_on) + '</p>' : '')
      + (data.reason ? readable(event.type === 'extension_superseded' ? validationText[data.reason] ?? data.reason : data.reason) : '')
      + threads.map((href, index) => '<p><a href="' + esc(href) + '"><span data-i18n="openReturnedComment">เปิดคอมเมนต์ที่ส่งกลับ</span> ' + (index + 1) + '</a></p>').join('')
      + (changes.length ? '<ul>' + changes.join('') + '</ul>' : '') + '</li>';
  }).join('');
  return '<section class="wf-panel wf-stack" aria-labelledby="wf-history"><div class="wf-stage-header"><h2 id="wf-history" tabindex="-1" data-i18n="history">ประวัติและตัวชี้วัด</h2>'
    + (detail.capabilities?.report ? '<a href="/api' + projectPath(detail.id)
      + '/report" data-i18n="downloadPrintReport">ดาวน์โหลดรายงาน HTML สำหรับพิมพ์เป็น PDF</a>' : '') + '</div>'
    + '<dl class="wf-kpi">' + counts + '</dl>'
    + (timing ? '<div class="wf-table" tabindex="0" role="region" aria-label="เวลาของแต่ละขั้นตอน" data-i18n-aria="stageTimes"><table><thead><tr>'
      + [['ขั้นตอน','stage'],['รับงาน','queue'],['ส่งงาน','workSubmitted'],['ส่งต่อ','handoff'],['ส่งครั้งแรก','firstSubmit'],['เทียบแผนตั้งต้น','baselineCompare'],['เทียบกำหนดตอนส่ง','dueCompare'],['รอขั้นตอนก่อนหน้า','priorWait'],['เวลาตรวจ','reviewTime'],['รอบแก้ไข','reworkRounds']]
        .map(([text,key]) => '<th scope="col" data-i18n="'+key+'">' + text + '</th>').join('')
      + '</tr></thead><tbody>' + timing + '</tbody></table></div>' : '')
    + '<ol class="wf-timeline">' + rows + '</ol></section>';
}

function currentStage(detail, stageId) {
  const index = stageId
    ? detail.plan?.stages?.findIndex(stage => stage.id === stageId) : detail.runtime?.current_index;
  const live = detail.runtime?.stages?.[index];
  const stage = detail.plan?.stages?.[index];
  if (stageId && stage?.id !== stageId) return {};
  return { live, stage, round: live?.rounds?.findLast(round => round.status === 'pending'), index };
}

export function linkedTaskPanel(linked) {
  return '<section class="wf-panel wf-stack"><h2 id="wf-linked-task" tabindex="-1">'
    + (linked ? esc(linked.stage.title) : '<span data-i18n="linkedTaskUnavailable">เปิดงานนี้ไม่ได้</span>') + '</h2>'
    + (linked?.reviewHref ? '<a id="wf-linked-review" href="' + esc(linked.reviewHref) + '">เปิดหน้า Review วิดีโอและคอมเมนต์</a>'
      : linked ? '<div id="wf-linked-action"></div>' : '<p data-i18n="linkedTaskNotInQueue">งานนี้ไม่มีในคิวของบัญชีปัจจุบันแล้ว</p>') + '</section>';
}

export function stageCapabilities(detail, stage) {
  const primary = detail.runtime?.stages?.[detail.runtime.current_index]?.id === stage?.id;
  const capabilities = detail.plan?.stage_flow === 'dependencies'
    ? { ...(primary ? detail.capabilities : { plan: detail.capabilities?.plan }), ...detail.stage_capabilities?.[stage?.id] }
    : detail.capabilities ?? {};
  return detail.plan?.workflow_kind==='planner_parallel_v1' ? {...capabilities,replace:false} : capabilities;
}

export function projectActions(detail, who, userId, stageId) {
  if (detail.status !== 'active') return '';
  const { live, stage, round, index } = currentStage(detail, stageId);
  const capabilities = stageCapabilities(detail, stage);
  const pending = round?.slots.filter(slot => slot.status === 'pending') ?? [];
  const ownReview = pending.find(slot => slot.reviewer_id === userId);
  const pendingExtension = detail.runtime.extensions?.find(item => item.status === 'pending' && item.stage_id === stage?.id);
  const priorIndex=detail.plan?.workflow_kind==='planner_parallel_v1'
    ? detail.plan.stages.findIndex(candidate=>stage?.depends_on?.[0]===candidate.id) : index-1;
  const prior = detail.runtime.stages?.[priorIndex];
  const priorStage = detail.plan.stages?.[priorIndex];
  const priorEvidence = prior?.submissions.find(revision => revision.id === prior.approved_revision_id);
  const evidence = round && live.submissions.find(revision => revision.id === round.revision_id);
  const reviewHref = reviewLinkForSubmission(detail.id, stage?.id, evidence);
  const latestSubmission = live?.submissions?.at(-1);
  const lastRound = live?.rounds?.at(-1);
  const returned = lastRound?.status === 'returned' ? lastRound.slots.find(slot => slot.status === 'rejected') : null;
  const actions = [];
  if (capabilities.submit && live?.status === 'assigned') {
    actions.push(button(returned ? 'ส่งฉบับแก้ไข' : 'ส่งงาน', 'open-submit', 'class="primary"'));
    if (capabilities.extend && !pendingExtension) actions.push(button('ขอเลื่อนกำหนดส่ง', 'open-request-extension'));
  }
  if (capabilities.review && ownReview && stage.review_video !== true && !reviewHref) {
    actions.push(button('อนุมัติฉบับนี้', 'open-approve', 'class="primary"'), button('ส่งกลับแก้ไข', 'open-return'));
  }
  if (capabilities.plan && pendingExtension) actions.push(button('พิจารณาคำขอเลื่อนส่ง', 'open-decide-extension'));
  actions.push(button('บันทึกอุปสรรค', 'open-blocker'));
  return '<section class="wf-panel wf-stack" aria-labelledby="wf-actions" data-wf-stage="' + esc(stage?.id ?? '') + '"><h2 id="wf-actions" tabindex="-1"><span data-i18n="currentStage">ขั้นตอนปัจจุบัน</span>'
    + (stage?.title ? ' · ' + esc(stage.title) : '') + '</h2>'
    + '<div class="row">' + statusLabel(live?.status)
    + '<span><span data-i18n="assignee">ผู้รับมอบหมาย</span> ' + esc(who(stage?.assignee_id)) + '</span>'
    + '<span><span data-i18n="workDue">ส่ง</span> ' + dateHtml(stage?.work_due) + '</span><span><span data-i18n="reviewDue">ตรวจ</span> ' + dateHtml(stage?.review_due) + '</span></div>'
    + (stage?.brief ? readable(stage.brief) : '')
    + (stage?.deliverable ? '<p><strong data-i18n="deliverable">สิ่งที่ต้องส่ง</strong> · ' + esc(stage.deliverable) + '</p>' : '')
    + (priorEvidence ? '<h3 data-i18n="'+(priorStage?.completion_mode==='submit'?'previousDirect':'previousApproved')+'">' + predecessorRevisionHeading(priorStage) + '</h3>'
      + revisionCard(priorEvidence, detail.id, priorStage?.id) : '')
    + (returned ? '<p><strong><span data-i18n="returnReasonLabel">เหตุผลที่ส่งกลับ</span> · ' + esc(who(returned.reviewer_id)) + '</strong></p>' + readable(returned.reason) : '')
    + (returned && latestSubmission ? '<h3 data-i18n="returnRevisionHeading">ฉบับที่ถูกส่งกลับ</h3>' + revisionCard(latestSubmission, detail.id, stage.id) : '')
    + (evidence ? '<h3 data-i18n="pendingRevision">ฉบับที่กำลังตรวจ</h3>' + revisionCard(evidence, detail.id, stage.id) : '')
    + (round ? '<section><h3><span data-i18n="requiredReviews">ผู้ตรวจที่ต้องอนุมัติครบ</span> ' + round.slots.length + ' <span data-i18n="personCount">คน</span></h3><p>'
      + (pending.length ? '<span data-i18n="waitingFor">รอ</span> ' + pending.map(slot => esc(who(slot.reviewer_id))).join(', ') : '<span data-i18n="allAnswered">ครบแล้ว</span>')
      + '</p><ul class="wf-reviewers">' + round.slots.map(slot => '<li><div class="row" data-slot="' + esc(slot.id) + '">'
        + '<strong>' + esc(who(slot.reviewer_id)) + '</strong>' + statusLabel(slot.status)
        + (slot.backup_id ? '<span class="muted"><span data-i18n="backup">สำรอง</span> ' + esc(who(slot.backup_id)) + '</span>' : '')
        + (capabilities.replace && slot.status === 'pending' ? button('เปลี่ยนผู้ตรวจ', 'open-replace') : '')
        + '</div></li>').join('') + '</ul></section>' : '')
    + (pendingExtension ? '<p class="wf-text"><strong><span data-i18n="requestUntil">ขอเลื่อนเป็น</span> ' + dateHtml(pendingExtension.proposed_due_on)
      + '</strong> · ' + esc(pendingExtension.reason) + '</p><p class="muted" data-i18n="extensionPendingNotice">ระหว่างรอผล ใช้กำหนดเดิมและส่งงานได้</p>' : '')
    + '<div class="row">' + actions.join('') + '</div></section>';
}

export function publishedPlan(detail, titleFor, who) {
  const { config, plan, runtime } = detail;
  const stages = plan.stages.map((stage, index) => {
    const origin = detail.baseline?.stages?.find(item => item.id === stage.id) ?? stage;
    const live = runtime?.stages?.find(item => item.id === stage.id);
    const reviewers = stage.reviewers.map(slot => esc(who(slot.reviewer_id))
      + (slot.backup_id ? ' (<span data-i18n="backup">สำรอง</span> ' + esc(who(slot.backup_id)) + ')' : '')).join(', ');
    const revisions = (live?.submissions ?? []).map(revision => {
      const round = live.rounds.find(round => round.revision_id === revision.id);
      return revisionCard(revision, detail.id, stage.id) + (round ? '<p><span data-i18n="reviewResult">ผลรอบตรวจ</span> · ' + statusLabel(round.status) + '</p><ul class="wf-ledger">'
        + round.slots.map(slot => '<li>' + esc(who(slot.reviewer_id)) + ' · ' + statusLabel(slot.status)
          + (slot.decision_at ? ' · ' + time(slot.decision_at) : '')
          + (slot.reason ? readable(slot.reason) : '') + '</li>').join('') + '</ul>' : '');
    });
    return '<li class="wf-stage wf-stack" data-current="' + (runtime?.current_index === index && detail.status === 'active') + '">'
      + '<div class="wf-stage-header"><h3>' + esc(stage.title) + '</h3>' + workflowStageStatusLabel(stage,live?.status) + '</div>'
      + '<div class="wf-grid"><div><p><span data-i18n="assignee">ผู้รับมอบหมาย</span> · <strong>' + esc(who(stage.assignee_id)) + '</strong></p>'
      + '<p><span data-i18n="deliverable">สิ่งที่ต้องส่ง</span> · ' + esc(stage.deliverable) + ' (' + systemLabel(kinds[stage.submission_kind]) + ')</p>'
      + '<p><span data-i18n="plannedReviewers">ผู้ตรวจตามแผน</span> · ' + reviewers + '</p></div>'
      + '<div><p><span data-i18n="workDue">กำหนดส่ง</span> ' + dateHtml(stage.work_due) + ' · <span data-i18n="reviewDue">ตรวจ</span> ' + dateHtml(stage.review_due) + '</p>'
      + '<p class="muted"><span data-i18n="baseline">แผนตั้งต้น</span> · <span data-i18n="workDue">ส่ง</span> ' + dateHtml(origin.work_due) + ' · <span data-i18n="reviewDue">ตรวจ</span> ' + dateHtml(origin.review_due) + '</p></div></div>'
      + readable(stage.brief)
      + (revisions.length ? '<details><summary><span data-i18n="revisionHistory">ฉบับที่ส่งและผลการตรวจ</span> (' + revisions.length + ')</summary>'
        + '<div class="wf-stack">' + revisions.join('') + '</div></details>' : '') + '</li>';
  }).join('');
  const extensions = (runtime?.extensions ?? []).map(item => '<li><strong>' + esc(titleFor(item.stage_id))
    + '</strong> · ' + statusLabel(item.status) + '<p><span data-i18n="proposed">เสนอ</span> ' + dateHtml(item.proposed_due_on) + ' · '
    + esc(who(item.requester_id)) + ' · ' + time(item.requested_at) + '</p>' + readable(item.reason)
    + (item.decided_at ? '<p><span data-i18n="extensionDecidedAt">ผลเมื่อ</span> ' + time(item.decided_at) + ' · ' + esc(who(item.decision_by)) + '</p>' : '')
    + (item.decision_reason ? readable(item.decision_reason) : '') + '</li>');
  return '<section class="wf-panel wf-stack" aria-labelledby="wf-plan"><div class="wf-stage-header"><h2 id="wf-plan" data-i18n="planHeading">แผนและลำดับการอนุมัติ</h2>'
    + statusLabel(detail.status) + '</div>' + readable(config.brief)
    + '<div class="wf-grid"><div><p><span data-i18n="startDate">วันเริ่มโครงการ</span> ' + dateHtml(plan.starts_on) + '</p>'
    + '<p><span data-i18n="originalDelivery">กำหนดส่งมอบตั้งต้น</span> ' + dateHtml(detail.baseline?.delivery_on) + '</p>'
    + '<p><span data-i18n="currentDelivery">กำหนดส่งมอบปัจจุบัน</span> ' + dateHtml(plan.delivery_on) + '</p></div>'
    + '<div><p><span data-i18n="startedActual">เริ่มจริง</span> ' + time(detail.started_at) + '</p><p><span data-i18n="deliveredActual">ส่งมอบจริง</span> ' + time(detail.delivered_at)
    + '</p><p><span data-i18n="closedActual">ปิดโครงการ</span> ' + time(detail.closed_at) + '</p></div></div>'
    + policySummary(config) + '<p class="muted" data-i18n="planPolicy">ใช้วิธีนับวันและเวลาตัดรอบที่ยืนยันเมื่อเริ่มโครงการ</p>'
    + '<ol class="wf-stage-list">' + stages + '</ol></section>'
    + (extensions.length ? '<section class="wf-panel wf-stack"><h2 data-i18n="extensionRequests">คำขอเลื่อนกำหนดส่ง</h2><ol class="wf-ledger">'
      + extensions.join('') + '</ol></section>' : '');
}

function capacityMarkup(detail) {
  const used = detail?.capacity_bytes;
  const limit = detail?.capacity_limit_bytes;
  if (!detail?.capabilities?.plan || !Number.isFinite(used) || used < 0 || !Number.isFinite(limit) || limit <= 0) return '';
  return '<section class="wf-panel wf-stack" aria-labelledby="wf-capacity"><h2 id="wf-capacity">พื้นที่ข้อมูลโครงการ</h2>'
    + '<p>ใช้แล้ว ' + mib.format(used / MIB) + ' จาก ' + mib.format(limit / MIB) + ' MiB</p>'
    + (used >= 4 * MIB ? '<p class="wf-capacity-warning">ข้อมูลโครงการถึง 4 MiB แล้ว พื้นที่ส่วนที่เหลือสงวนสำหรับรายการขนาดเล็กและการปิดโครงการ '
      + capacityHelp + '</p>' : '') + '</section>';
}

function initialize() {
  const byId = id => document.getElementById(id);
  const heading = byId('wf-heading');
  const nav = byId('wf-nav');
  const content = byId('wf-content');
  const feedback = byId('wf-feedback');
  const dialog = byId('wf-dialog');
  const dialogForm = byId('wf-dialog-form');
  const dialogContent = byId('wf-dialog-content');
  const dialogFeedback = byId('wf-dialog-feedback');
  const query = new URLSearchParams(location.search);
  const linkedStage = query.get('stage');
  const linkedTask = query.get('task');
  const hasLinkedTask = query.has('stage') || query.has('task');
  const reportArtifact = query.get('artifact');
  const templateCopy = query.get('templateCopy');
  let projectId = query.get('project');
  const parallelLaunch=query.get('launch')==='1' && !projectId;
  let newDraft = query.get('new') === '1' || parallelLaunch;
  const settings = query.get('settings') === '1' && !projectId && !newDraft;
  const newId = newDraft ? uuid() : null;
  const request = window.uatRequest;
  const mutate = retryingMutation(request);
  const uploads = new WeakMap();
  const videoUploads = new Map();
  let context, detail, list, draft, defaults, action;
  let preview, previewTimer, previewGeneration = 0;
  let readGeneration = 0;
  let dirty = false;
  let busy = false;
  let needsReload = false;
  let refresh;
  let plannerId;
  let extensionPreviewGeneration = 0;
  let extensionTimer;
  let editorConflicts = [];
  let listCursors = [''];
  let parallelRecovery={state:'none'};
  let parallelApi;
  let parallelRestore;

  const launchText=key=>window.HamhangLocale?.text('parallel_'+key) ?? key;
  const launchLabel=key=>'<span data-i18n="parallel_'+key+'">'+esc(launchText(key))+'</span>';
  const canLaunchParallel=()=>context?.can_create===true && context?.final_parallel_launch===true;
  const recoveryDependencies=()=>({actor:context.profile.user_id,storage:window.localStorage,
    session:window.sessionStorage,locks:window.navigator?.locks});

  function launchFeedback(key,error=false) {
    feedback.dataset.error=String(error);feedback.setAttribute('role',error?'alert':'status');
    feedback.innerHTML='<span data-i18n="parallel_'+key+'">'+esc(launchText(key))+'</span>';
  }

  function showLaunchError(error,options) {
    launchFeedback(parallelLaunchErrorKey(error,options),true);
  }

  function syncParallelRoles(form) {
    const mode=form.elements.lanes.value,plot=['plot','both'].includes(mode),graphic=['graphic','both'].includes(mode);
    for(const node of form.querySelectorAll('[data-parallel-role]')) {
      const kind=node.dataset.parallelRole,shown=kind==='reviewer'||(kind==='graphic'?graphic:plot);
      node.hidden=!shown;node.querySelector('select').required=shown;
    }
  }

  function restoreParallelForm(form,configuration) {
    if(!form?.elements.lanes || !configuration) return;
    for(const key of ['title','brief','starts_on','delivery_on']) form.elements[key].value=configuration[key]??'';
    const stages=Array.isArray(configuration.stages)?configuration.stages:[];
    const find=kind=>stages.find(stage=>stage.stage_type===kind);
    const plot=find('plot'),graphic=find('graphic');
    form.elements.lanes.value=plot?(graphic?'both':'plot'):'graphic';
    for(const kind of ['plot','graphic','filming','editing']) form.elements[kind].value=find(kind)?.assignee_id??'';
    form.elements.reviewer.value=(plot??graphic)?.reviewers?.[0]?.reviewer_id??'';
    syncParallelRoles(form);
  }

  function parallelLaunchMarkup() {
    if(!canLaunchParallel()) return '<p role="alert">'+launchLabel('unavailable')+'</p>';
    if(parallelRecovery.state==='unavailable') return '<p role="alert">'+launchLabel('recovery_storage')+'</p>';
    if(parallelRecovery.state==='lock_timeout') return '<p role="alert">'+launchLabel('recovery_lock_timeout')+'</p><button type="button" data-wf="boot">'+launchLabel('reload_page')+'</button>';
    if(parallelRecovery.state!=='none') {
      const retry=parallelRecovery.state==='retryable'
        ? '<button type="submit" class="primary">'+launchLabel('retry')+'</button>' : '';
      return '<form id="wf-final-parallel" class="wf-panel wf-editor" novalidate><h2>'+launchLabel('heading')+'</h2>'
        +'<p role="status">'+launchLabel('recovery_unresolved')+'</p>'
        +'<a href="'+esc(projectLink(parallelRecovery.projectId))+'">'+launchLabel('original_project')+'</a>'
        +'<div class="row">'+retry+'<button type="button" data-wf="parallel-resolve">'+launchLabel('recovery_check')+'</button></div></form>';
    }
    const choices=peopleOptions(context.people??[],'',launchText('choose_person')).map(([value,name])=>
      '<option value="'+esc(value)+'"'+(!value?' data-i18n="parallel_choose_person"':'')+'>'+esc(name)+'</option>').join('');
    const role=key=>'<label data-parallel-role="'+key+'">'+launchLabel(key)+'<select name="'+key+'">'+choices+'</select></label>';
    const input=(key,type)=>'<label>'+launchLabel(key)+'<input name="'+key+'" type="'+type+'" required aria-required="true"'
      +(key==='title'?' maxlength="240"':'')+'></label>';
    return '<form id="wf-final-parallel" class="wf-panel wf-editor" novalidate><h2>'+launchLabel('heading')+'</h2>'
      +'<p>'+launchLabel('help')+'</p>'+input('title','text')
      +'<label>'+launchLabel('brief')+'<textarea name="brief" rows="3" required aria-required="true"></textarea></label>'
      +'<div class="field-grid">'+input('starts_on','date')+input('delivery_on','date')+'</div>'
      +'<label>'+launchLabel('lanes')+'<select name="lanes" required aria-required="true"><option value="" data-i18n="parallel_choose_lane">'+esc(launchText('choose_lane'))+'</option>'
      +'<option value="plot">Plot</option><option value="graphic">Graphic</option><option value="both" data-i18n="parallel_both">'+esc(launchText('both'))+'</option></select></label>'
      +'<div class="field-grid">'+['plot','graphic','filming','editing','reviewer'].map(role).join('')+'</div>'
      +'<button type="submit" class="primary">'+launchLabel('start')+'</button></form>';
  }

  async function launchParallel(event) {
    event.preventDefault();
    if(busy||!parallelLaunch||!canLaunchParallel()||parallelRecovery.state==='unavailable') return;
    const fields=new FormData(event.target), value=key=>String(fields.get(key)??'');
    setBusy(true);
    try {
      let configuration;
      if(parallelRecovery.state==='none') {
        const mode=value('lanes'), plot=['plot','both'].includes(mode), graphic=['graphic','both'].includes(mode);
        const selection={plot:plot?value('plot'):'',graphic:graphic?value('graphic'):'',
          filming:plot?value('filming'):'',editing:plot?value('editing'):'',reviewer:value('reviewer')};
        if(!value('title').trim()||!value('brief').trim()||!/^\d{4}-\d{2}-\d{2}$/.test(value('starts_on'))||
          !/^\d{4}-\d{2}-\d{2}$/.test(value('delivery_on'))||value('delivery_on')<=value('starts_on')) {
          launchFeedback('invalid_request',true);return;
        }
        const labels=Object.fromEntries(['plot','graphic','filming','editing'].map(key=>
          [key,{title:launchText(key+'_title'),brief:launchText(key+'_brief'),deliverable:launchText(key+'_deliverable')}]));
        configuration=parallelApi.createFinalPlannerLaunchDraft({createDraft,createStage:newStage,defaults:context.defaults,selection,labels});
        for(const key of ['title','brief','starts_on','delivery_on']) configuration[key]=value(key);
        launchFeedback('validating');
        const check=await request('/workflows/preview','POST',{config:configuration});
        if(check?.valid!==true) {
          launchFeedback('invalid_request',true);
          const errors=parallelPreviewErrors(check?.errors);
          if(errors.length) feedback.insertAdjacentHTML('beforeend',errorList(errors));
          return;
        }
      }
      launchFeedback('starting');
      const result=await parallelApi.startParallelAttempt({...recoveryDependencies(),projectId:newId,configuration,makeId:uuid,
        request:(attempt,signal)=>request(projectPath(attempt.projectId)+'/final-parallel-launch','POST',{
          request_id:attempt.request_id,expected_actor_id:attempt.expected_actor_id,configuration:attempt.configuration},{signal})});
      if(result.state==='rejected') {
        parallelRecovery={state:'none'};parallelRestore=result.configuration;render();
        launchFeedback('invalid_request',true);return;
      }
      if(result.state==='superseded') {launchFeedback('recovery_changed',true);return;}
      if(result.state==='sent'||result.state==='resolved') {
        dirty=false;setBusy(false);window.location.replace(projectLink(result.projectId));return;
      }
      parallelRecovery=result;render();
    } catch(error) {
      if(error?.code==='parallel_recovery_lock_timeout') {parallelRecovery={state:'lock_timeout'};render();showLaunchError(error);return;}
      let pending=true;
      try {const state=await parallelApi.inspectParallelAttempt(recoveryDependencies());pending=state.state!=='none';if(pending){parallelRecovery=state;render();}} catch {}
      showLaunchError(error,{pending});
    } finally {setBusy(false);}
  }

  async function resolveParallel() {
    if(busy||!canLaunchParallel()) return;
    setBusy(true);launchFeedback('recovery_checking');
    try {
      const result=await parallelApi.resolveParallelAttempt({...recoveryDependencies(),expectedProjectId:parallelRecovery.projectId,expectedRequestId:parallelRecovery.requestId,
        resolveRequest:(attempt,signal)=>request(projectPath(attempt.projectId)+'/final-parallel-resolve','POST',{
          expected_actor_id:context.profile.user_id,request_id:attempt.requestId},{signal})});
      if(result.state==='superseded'||result.state==='none') {parallelRecovery=await parallelApi.inspectParallelAttempt(recoveryDependencies());render();launchFeedback('recovery_changed',true);return;}
      if(result.state==='sealed') {parallelRecovery={state:'none'};parallelRestore=result.configuration;render();launchFeedback('recovery_sealed');return;}
      if(result.state!=='resolved') throw new Error('not confirmed');
      dirty=false;setBusy(false);window.location.replace(projectLink(result.projectId));
    } catch(error) {showLaunchError(error,{recovering:true});} finally {setBusy(false);}
  }

  const personList = () => detail?.people ?? context.people ?? [];
  const who = id => {
    if (!id) return '—';
    const person = personList().find(item => item.user_id === id)
      ?? context.people?.find(item => item.user_id === id);
    return person ? personName(person) : 'บัญชีเดิม ' + id;
  };
  const titleFor = id => (detail?.plan ?? detail?.config)?.stages?.find(item => item.id === id)?.title || 'ขั้นตอน';

  function setFeedback(message = '', error = false, target = feedback) {
    target.dataset.error = String(error);
    target.setAttribute('role', error ? 'alert' : 'status');
    const keys = {
      'กำลังบันทึก…':'saving',
      'ข้อมูลเปลี่ยนแล้ว กรุณาโหลดสถานะล่าสุด ข้อความที่กรอกจะยังอยู่':'staleDraft',
      'กรุณากรอกเหตุผลหรือรายละเอียด':'actionReasonRequired',
      'กรุณากรอกข้อความที่ต้องส่ง':'actionTextRequired',
      'กรุณาระบุลิงก์ http หรือ https':'actionLinkRequired',
      'กรุณาแนบไฟล์หลักฐาน':'actionEvidenceRequired',
      'แนบไฟล์ได้สูงสุด 20 ไฟล์ต่อฉบับรวมวิดีโอ':'actionFileCount',
      'ขั้นตอนหรือรายการตรวจนี้สิ้นสุดแล้ว ปิดหน้าต่างเพื่อดูสถานะล่าสุด':'actionEnded'
    };
    const key = keys[message];
    if (key) target.innerHTML = '<span data-i18n="'+key+'">'+esc(message)+'</span>';
    else target.textContent = message;
  }

  function showError(error, target = feedback) {
    const stale = error.status === 409 || needsReload;
    setFeedback(stale ? 'ข้อมูลเปลี่ยนแล้ว กรุณาโหลดสถานะล่าสุด ข้อความที่กรอกจะยังอยู่' : error.message, true, target);
    if (error.details?.length) target.insertAdjacentHTML('beforeend', errorList(error.details));
    if (error.details?.some(detail => detail.field === 'project_capacity')) {
      target.insertAdjacentHTML('beforeend', '<p>' + capacityHelp + ' ข้อความที่กรอกยังอยู่</p>');
    }
    if (stale) target.insertAdjacentHTML('beforeend', button('โหลดสถานะล่าสุด', 'reload'));
  }

  function errorList(errors) {
    return '<ul class="wf-errors">' + errors.map(error => '<li>'
      + (error.field ? '<strong>' + validationFieldMarkup(error.field) + '</strong> · ' : '')
      + validationMessageMarkup(error.message) + '</li>').join('') + '</ul>';
  }

  function draftMarkup() {
    const fixedPattern=draft.workflow_kind==='video_phase1';
    return '<form class="wf-editor" id="wf-draft" novalidate><section class="wf-panel wf-editor">'
      + '<h2>รายละเอียดโครงการ</h2>'
      + (draft.template_source?.name ? '<p class="muted">โครงการร่างนี้คัดลอกจากแม่แบบ '
        + esc(String(draft.template_source.name)) + ' · v' + Number(draft.template_source.release) + '</p>' : '')
      + field('ชื่อโครงการ', input('title', draft.title, 'text', 'required maxlength="240"'), true)
      + field('บรีฟโครงการ', textarea('brief', draft.brief), true)
      + (newDraft && context.can_settings ? field('ผู้วางแผนโครงการ',
        select('planner_id', peopleOptions(context.people.filter(person => person.can_plan), plannerId, 'บัญชีของฉัน'), plannerId)) : '')
      + '<div class="field-grid">'
      + field(names.starts_on, input('starts_on', draft.starts_on, 'date', 'aria-required="true"'), true)
      + field(names.delivery_on, input('delivery_on', draft.delivery_on, 'date', 'aria-required="true"'), true)
      + '</div>' + (context.can_settings ? policyFields(draft, 'wf-draft-holidays') : policySummary(draft))
      + '</section><section class="wf-panel wf-editor"><div class="wf-stage-header"><h2>จัดลำดับขั้นตอน</h2>'
      + (fixedPattern?'':button('+ เพิ่มขั้นตอน', 'add', draft.stages.length >= 20 ? 'disabled' : '')) + '</div>'
      + (fixedPattern?'<p class="muted">Pattern Video Phase 1 ใช้ลำดับ Pod → Lead → Footage → Editor → Lead แบบคงที่</p>'
        :'<label><input type="checkbox" id="wf-graph-mode" '+(draft.stage_flow==='dependencies'?'checked':'')+'> เปิดงานพร้อมกันตามขั้นที่อนุมัติแล้ว</label>')
      + '<ol class="wf-stage-list wf-stack">' + draft.stages.map((stage,index)=>
        stageFields(stage,index,draft.stages.length,context.people,
          draft.stage_flow==='dependencies'?draft.stages.slice(0,index):null,fixedPattern)).join('')+'</ol></section>'
      + '<section class="wf-panel wf-editor" aria-labelledby="wf-preview-heading">'
      + '<div class="wf-stage-header"><h2 id="wf-preview-heading">ตรวจแผนก่อนเริ่ม</h2>'
      + button('คำนวณใหม่', 'preview') + '</div>'
      + '<p class="muted">เริ่มที่วันที่ 0 ระบบแบ่งเวลาให้แต่ละช่วงตามน้ำหนัก ปัดลงเป็นจำนวนเต็ม และยึดวันส่งมอบเป็นวันตรวจขั้นตอนสุดท้าย</p>'
      + '<div id="wf-preview" class="wf-editor" aria-live="polite" aria-atomic="false"></div>'
      + '<div class="row"><button type="submit" class="primary">บันทึกแบบร่าง</button>'
      + (detail ? button('เริ่มโครงการ', 'open-start', 'id="wf-start"') : '') + '</div></section></form>';
  }

  function setStartState() {
    const start = byId('wf-start');
    if (start) {
      const warningResolved=!preview?.schedule_warning
        || draft.short_window_resolution?.mode==='manual_due_dates';
      const valid = !busy && !needsReload && !dirty && preview?.valid && warningResolved;
      start.disabled = !valid;
      const save = byId('wf-start-note');
      if (save) save.textContent = dirty ? 'บันทึกแบบร่างก่อนเริ่มโครงการ'
        : preview?.valid ? '' : 'ตรวจสอบช่องที่ระบุให้ครบเพื่อเริ่มโครงการ';
    }
  }

  function renderPreview() {
    const output = byId('wf-preview');
    if (!output || !draft) return;
    const flow = draft.stages.map((stage, index) => {
      const suggestion = preview?.suggestions?.find(item => item.stage_id === stage.id);
      const reviewers = stage.reviewers.map(slot => esc(who(slot.reviewer_id))
        + (slot.backup_id ? ' (สำรอง ' + esc(who(slot.backup_id)) + ')' : ''));
      const dates = dueFields.map(key => {
        const path = 'stages.' + index + '.' + key;
        const manual = stage['manual_' + key];
        const date = content.querySelector('[data-path="' + path + '"]');
        if (date && date.value !== (stage[key] ?? '')) date.value = stage[key] ?? '';
        const label = content.querySelector('[data-preview-date="' + path + '"]');
        if (label) {
          const offset = key === 'work_due' ? suggestion?.work_offset : suggestion?.review_offset;
          label.innerHTML = suggestion?.[key]
            ? 'แนะนำ ' + displayDate(suggestion[key]) + ' · วันที่ ' + esc(offset)
            : 'กรอกวันเริ่ม วันส่งมอบ และน้ำหนักเพื่อดูวันแนะนำ';
          if (manual) label.insertAdjacentHTML('beforeend', ' · กำหนดเอง ' + button('ใช้วันแนะนำ', 'reset-date',
            'data-date-path="' + path + '" aria-label="ใช้วันแนะนำสำหรับ' + names[key] + 'ขั้นตอน ' + (index + 1) + '"'));
        }
        return '<span>' + names[key] + ' ' + displayDate(stage[key]) + (manual ? ' (กำหนดเอง)' : '') + '</span>';
      });
      return '<li><strong>' + esc(stage.title || 'ขั้นตอน ' + (index + 1)) + '</strong>'
        + '<p>ผู้รับมอบหมาย ' + esc(who(stage.assignee_id)) + ' · ต้องอนุมัติครบ ' + reviewers.length
        + ' คน · ' + reviewers.join(', ') + '</p><div class="row">' + dates.join('') + '</div></li>';
    });
    const invalid = new Set((preview?.errors ?? []).map(error => error.field));
    for (const control of content.querySelectorAll('#wf-draft [data-path]')) {
      control.setAttribute('aria-invalid', String(invalid.has(control.dataset.path)));
    }
    output.innerHTML = '<ol class="wf-stage-list">' + flow.join('') + '</ol>'
      + (preview?.window_days != null ? '<p>ช่วงโครงการ ' + esc(preview.window_days) + ' วัน</p>' : '')
      + (preview?.schedule_warning?.code==='short_window'
        ? '<section class="wf-panel wf-stack"><p><strong>ช่วงงานมี '+esc(preview.schedule_warning.window_days)
          +' วัน สั้นกว่า Pattern '+esc(preview.schedule_warning.required_window_days)+' วัน</strong></p>'
          +(draft.short_window_resolution?.mode==='manual_due_dates'
            ? '<p>ยืนยันกำหนดของคลิปนี้แล้ว ทุกวันจะถูกเก็บแบบ manual โดยไม่แก้ Pattern แม่</p>'
            :'<p>เลื่อนวันส่งคลิปให้ครบ Pattern หรือยืนยันกำหนดของงานนี้โดยเฉพาะ</p>'
              +button('ยืนยันวันของคลิปนี้','accept-short-window'))+'</section>' : '')
      + (preview?.loading ? '<p class="muted">กำลังตรวจแผน…</p>' : '')
      + (preview?.valid ? '<p class="wf-status" data-status="approved">แผนผ่านการตรวจแล้ว</p>' : '')
      + (preview?.errors?.length ? errorList(preview.errors) : '')
      + (detail ? '<p id="wf-start-note" class="muted"></p>' : '');
    setStartState();
  }

  function schedulePreview(delay = 300) {
    clearTimeout(previewTimer);
    ++previewGeneration;
    preview = { suggestions: preview?.suggestions, loading: true };
    renderPreview();
    previewTimer = setTimeout(async () => {
      try {
        await publishPreview(request, draft, () => previewGeneration, next => {
          applySuggestions(draft, next.suggestions ?? []);
          preview = next;
          renderPreview();
        });
      } catch (error) {
        preview = { errors: error.details ?? [{ field: '', message: error.message }] };
        renderPreview();
      }
    }, delay);
  }

  function render() {
    heading.textContent = settings ? 'ตั้งค่ากำหนดส่งโครงการ' : detail?.title || (newDraft ? 'สร้างโครงการ' : 'โครงการอนุมัติ');
    if(parallelLaunch){heading.dataset.i18n='parallel_heading';heading.textContent=launchText('heading');}
    else delete heading.dataset.i18n;
    const links = [];
    if (projectId || settings || newDraft) links.push(parallelLaunch
      ? '<a class="wf-action-link" href="/workflows.html">'+launchLabel('all_projects')+'</a>'
      : projectNavLabels().allProjects);
    if (!projectId && context.can_create && !newDraft) links.push(projectNavLabels().create);
    if (context.can_settings && !settings) links.push('<a class="wf-action-link" href="/workflows.html?settings=1">'+launchLabel('settings')+'</a>');
    if (!projectId && context.can_create && !newDraft) links.push(projectNavLabels().templates);
    if(!projectId && !newDraft && canLaunchParallel()) links.push('<a class="wf-action-link" href="/workflows.html?launch=1">'+launchLabel('heading')+'</a>');
    if (detail) links.push(projectNavLabels().reload);
    nav.innerHTML = links.join('');
    byId('wf-planner').hidden = context.profile.planner_role === 'none' || context.profile.planner_tabs?.length === 0;
    if (settings) {
      content.innerHTML = context.can_settings
        ? '<form class="wf-panel wf-editor" id="wf-settings"><h2>ค่าเริ่มต้นสำหรับโครงการใหม่</h2>'
          + '<p class="muted">แผนที่เริ่มแล้วใช้กติกาที่บันทึกไว้เมื่อเริ่มโครงการ</p>'
          + policyFields(defaults, 'wf-settings-holidays')
          + '<div class="row"><button type="submit" class="primary">บันทึกค่าเริ่มต้น</button></div></form>'
        : '<p>บัญชีนี้ไม่มีสิทธิ์ตั้งค่ากำหนดส่ง</p>';
    } else if(parallelLaunch) {
      content.innerHTML=parallelLaunchMarkup();
      const form=byId('wf-final-parallel');if(form?.elements.lanes) {
        if(parallelRestore) {restoreParallelForm(form,parallelRestore);parallelRestore=undefined;}
        else syncParallelRoles(form);
      }
    } else if (draft && (!detail || detail.status === 'draft' && detail.capabilities.plan)) {
      content.innerHTML = draftMarkup() + (detail ? timeline(detail, titleFor, who) : '');
      renderPreview();
    } else if (detail) {
      const linked = hasLinkedTask ? workflowTaskTarget(detail, linkedStage, linkedTask, context.profile.user_id) : null;
      const actions = linked?.completed
        ? completedWorkflowTaskMarkup(linked,detail,who)
        : linked?.task.kind === 'extension'
        ? projectActions(detail, who, context.profile.user_id, linked.stage.id)
        : hasLinkedTask
          ? linkedTaskPanel(linked)
          : projectActions(detail, who, context.profile.user_id);
      const plan = detail.plan ? actions + publishedPlan(detail, titleFor, who)
        : '<section class="wf-panel wf-stack"><h2>แบบร่าง</h2>' + readable(detail.config?.brief) + '</section>';
      content.innerHTML = plan + timeline(detail, titleFor, who);
      const linkedPanel = byId('wf-linked-action');
      if (linkedPanel && linked && !linked.completed) {
        import('./workflow-task-inline.js')
          .then(({ mountTask }) => mountTask(linkedPanel, linked.task, context.profile, { onChanged() { void reload(); } }))
          .then(() => {
            if (linkedPanel.isConnected && document.activeElement === byId('wf-linked-task')) {
              linkedPanel.querySelector('textarea, button, a')?.focus();
            }
          })
          .catch(error => { if (linkedPanel.isConnected) showError(error); });
      }
      if (reportArtifact) {
        const evidence = locateArtifact(detail, reportArtifact);
        content.insertAdjacentHTML('afterbegin', '<section class="wf-panel wf-stack" aria-labelledby="wf-artifact">'
          + '<h2 id="wf-artifact" tabindex="-1">หลักฐานจากรายงาน</h2>'
          + (evidence ? '<p>' + esc(titleFor(evidence.stageId)) + ' · ฉบับที่ ' + esc(evidence.revision.revision)
            + ' · ส่งเมื่อ ' + time(evidence.revision.submitted_at) + '</p>'
            + '<p><a href="/api/workflows/artifacts/' + encodeURIComponent(reportArtifact)
            + '">ดาวน์โหลดหลักฐานรุ่นที่เลือก</a></p>' : '<p>ไม่พบไฟล์หลักฐานนี้ในฉบับที่ส่งของโครงการ</p>')
          + '</section>');
      }
    } else if (newDraft) {
      content.innerHTML = '<p>บัญชีนี้ไม่มีสิทธิ์สร้างโครงการ</p>';
    } else {
      const projects = list?.projects ?? [];
      content.innerHTML = projectListMarkup(projects,list,listCursors);
    }
    const quota = capacityMarkup(detail);
    if (quota) content.insertAdjacentHTML('afterbegin', quota);
    const editor = byId('wf-draft') || byId('wf-settings');
    if (editor && editorConflicts.length) {
      editor.inert = true;
      editor.querySelector('button[type="submit"]').disabled = true;
      const values = (value, milestone) => milestone ? (value.manual ? displayDate(value.date) : 'ใช้วันแนะนำ')
        : typeof value === 'object' && value !== null ? JSON.stringify(value, null, 2) : String(value ?? '—');
      content.insertAdjacentHTML('afterbegin', '<section class="wf-panel wf-stack" id="wf-conflicts" aria-labelledby="wf-conflicts-title">'
        + '<h2 id="wf-conflicts-title" tabindex="-1">เลือกค่าที่จะบันทึก</h2>'
        + '<p>มีการแก้ไขรายการเดียวกันจากอีกหน้าต่าง เลือกค่าของแต่ละรายการก่อนบันทึก</p>'
        + editorConflicts.map((conflict, index) => '<div class="wf-stage wf-stack" data-conflict="' + index + '">'
          + '<h3>' + esc(fieldName(conflict.path.join('.'))) + '</h3>'
          + '<div class="wf-grid">' + [['remote', 'ค่าที่บันทึกล่าสุด'], ['local', 'ค่าที่คุณแก้']].map(([key, label]) =>
            '<div><h4>' + label + '</h4>' + readable(values(conflict[key], conflict.milestone)) + '</div>').join('') + '</div>'
          + '<div class="row">' + button('คงค่าล่าสุด', 'use-remote') + button('ใช้ค่าที่ฉันแก้', 'use-local') + '</div></div>').join('')
        + '</section>');
    }
    content.removeAttribute('aria-busy');
  }

  function adoptDetail(next, preserve = false) {
    const savedConfig = detail?.config;
    detail = next;
    editorConflicts = [];
    if (next.status === 'draft' && next.capabilities.plan) {
      if (preserve && draft && savedConfig) {
        const merged = mergeWorkflowEdits(savedConfig, draft, next.config);
        draft = merged.value;
        editorConflicts = merged.conflicts;
      } else draft = structuredClone(next.config);
    }
    if (!preserve) { dirty = false; preview = undefined; }
    render();
    if (byId('wf-draft')) schedulePreview(0);
  }

  function setBusy(value) {
    busy = value;
    const controls = [...content.querySelectorAll('button, input, select, textarea'),
      ...dialog.querySelectorAll('button, input, select, textarea')];
    if (value) {
      content.setAttribute('aria-busy', 'true');
      for (const control of controls) {
        if (!control.disabled) { control.dataset.wfBusy = ''; control.disabled = true; }
      }
    } else {
      content.removeAttribute('aria-busy');
      for (const control of controls) {
        if ('wfBusy' in control.dataset) { delete control.dataset.wfBusy; control.disabled = false; }
      }
      setStartState();
    }
  }

  async function reload() {
    if (busy || editorConflicts.length) return;
    ++readGeneration;
    const target = dialog.open ? dialogFeedback : feedback;
    setBusy(true);
    try {
      if (!context) { await boot(); return; }
      if (detail) {
        const next = await request(projectPath(projectId));
        const editingDraft = !!byId('wf-draft') && dirty;
        needsReload = false;
        adoptDetail(next, editingDraft);
        if (editingDraft && !byId('wf-draft')) {
          content.insertAdjacentHTML('afterbegin', '<details class="wf-panel"><summary>คัดลอกข้อมูลแบบร่างที่ยังไม่ได้บันทึก</summary>'
            + readable(JSON.stringify(draft, null, 2)) + '</details>');
        }
        if (dialog.open && action.type === 'decide-extension' && !refreshExtensionFields(next)) return;
      } else if (settings) {
        const previous = context.defaults;
        context = await request('/workflows/context');
        needsReload = false;
        if (!dirty) defaults = structuredClone(context.defaults);
        else if (context.can_settings) {
          const merged = mergeWorkflowEdits(previous, defaults, context.defaults);
          defaults = merged.value;
          editorConflicts = merged.conflicts;
        }
        render();
      } else {
        list = await request(listPath(listCursors.at(-1)));
        if (!newDraft) render();
        needsReload = false;
      }
      setFeedback('โหลดสถานะล่าสุดแล้ว', false, target);
      if (editorConflicts.length) byId('wf-conflicts-title')?.focus();
    } catch (error) {
      showError(error, target);
    } finally {
      setBusy(false);
    }
  }

  async function changeListPage(advance) {
    const next = list?.next_cursor;
    if (advance ? !list?.has_more || !validId(next) || next === listCursors.at(-1) : listCursors.length === 1) return;
    const cursors = advance ? [...listCursors, next] : listCursors.slice(0, -1);
    ++readGeneration;
    setBusy(true);
    try {
      list = await request(listPath(cursors.at(-1)));
      listCursors = cursors;
      render();
      setFeedback('');
      byId('wf-list-page')?.focus();
    } catch (error) {
      showError(error);
    } finally {
      setBusy(false);
    }
  }

  function resolveEditorConflict(control, choice) {
    const index = Number(control.closest('[data-conflict]').dataset.conflict);
    const [conflict] = editorConflicts.splice(index, 1);
    const field = conflict.path.at(-1);
    const object = conflict.path.slice(0, -1).reduce((entry, key) => entry[key], settings ? defaults : draft);
    const value = conflict[choice];
    if (conflict.milestone) {
      object[field] = value.date;
      object['manual_' + field] = value.manual;
    } else object[field] = value;
    render();
    if (byId('wf-draft')) schedulePreview(0);
    if (editorConflicts.length) byId('wf-conflicts-title').focus();
    else {
      setFeedback('ตรวจรายการที่แก้ไขและกดบันทึก');
      content.querySelector('button[type="submit"]')?.focus();
    }
  }

  async function runCommand(type, payload, target = feedback) {
    if (needsReload) {
      showError(new Error(''), target);
      return false;
    }
    ++readGeneration;
    const id = projectId ?? newId;
    const next = await mutate(projectPath(id) + '/commands', 'POST', {
      version: detail?.version ?? 0, action: type, payload
    });
    if (!projectId) {
      projectId = id;
      newDraft = false;
      history.replaceState(null, '', projectLink(id));
      if (templateCopy) { try { window.sessionStorage.removeItem('wf-template:' + templateCopy); } catch {} }
    }
    let fresh = next;
    try { fresh = await request(projectPath(id)); }
    catch { needsReload = true; }
    if (dialog.open) dialog.close();
    ++previewGeneration;
    clearTimeout(previewTimer);
    adoptDetail(fresh);
    setFeedback(needsReload
      ? 'บันทึกแล้ว กรุณาโหลดสถานะล่าสุดก่อนทำรายการถัดไป' : 'บันทึกแล้ว');
    if (needsReload) feedback.insertAdjacentHTML('beforeend', button('โหลดสถานะล่าสุด', 'reload'));
    return true;
  }

  async function boot() {
    try {
      if (hasLinkedTask && (!projectId || !validId(linkedStage) || !linkedTask ||
          ['project', 'stage', 'task'].some(key => query.getAll(key).length !== 1))) {
        throw new Error('ลิงก์งานโครงการไม่ถูกต้อง');
      }
      context = await request('/workflows/context');
      if (projectId) {
        if (!validId(projectId)) throw new Error('รหัสโครงการไม่ถูกต้อง');
        adoptDetail(await request(projectPath(projectId)));
      } else {
        if(parallelLaunch) {
          if(canLaunchParallel()) {
            try {parallelApi=await import('./planner-parallel-launch.js');parallelRecovery=await parallelApi.inspectParallelAttempt(recoveryDependencies());}
            catch(error) {parallelRecovery={state:error?.code==='parallel_recovery_lock_timeout'?'lock_timeout':'unavailable'};}
          }
        } else if (settings) defaults = structuredClone(context.defaults);
        else if (newDraft && context.can_create) {
          if (templateCopy && !validId(templateCopy)) throw new Error('ไม่พบแม่แบบ กรุณาเลือกใหม่');
          const copied = templateCopy && JSON.parse(window.sessionStorage.getItem('wf-template:' + templateCopy));
          draft = templateCopy ? applyTemplateDraft(context.defaults, copied) : createDraft(context.defaults);
        }
        else list = await request(listPath(listCursors.at(-1)));
        render();
        if (draft) schedulePreview(0);
      }
      if (hasLinkedTask) (byId('wf-linked-review') || byId('wf-linked-task') || content.querySelector('[data-wf="open-decide-extension"]'))?.focus();
      else if (['#wf-actions', '#wf-history'].includes(location.hash)) byId(location.hash.slice(1))?.focus();
      else if (reportArtifact) byId('wf-artifact')?.focus();
      refresh?.stop();
      const focusedControl = () => document.activeElement?.matches('button, a, input, select, textarea, summary')
        && document.activeElement.closest('#wf-content, #wf-nav');
      const canRefresh = () => !busy && !dirty && !dialog.open && !needsReload
        && !byId('wf-draft') && !settings && !newDraft && !document.hidden
        && !focusedControl();
      refresh = window.startAutoRefresh({
        canRefresh,
        async refresh({ signal }) {
          const generation = readGeneration;
          const next = await request(projectId ? projectPath(projectId) : listPath(listCursors.at(-1)), 'GET', undefined, { signal });
          if (generation !== readGeneration || !canRefresh()) return false;
          if (projectId && next.version !== detail?.version) adoptDetail(next);
          else if (!projectId && JSON.stringify(list) !== JSON.stringify(next)) { list = next; render(); }
        },
        onError(error) { if (!feedback.textContent) {if(parallelLaunch) showLaunchError(error); else showError(error);} }
      });
    } catch (error) {
      content.removeAttribute('aria-busy');
      if(parallelLaunch) {
        content.innerHTML='<p role="alert">'+launchLabel('service_unavailable')+'</p><button type="button" data-wf="boot">'+launchLabel('reload_page')+'</button>';
        showLaunchError(error);
      } else {
        content.innerHTML = '<p>เปิดหน้านี้ไม่สำเร็จ</p><div>' + button('ลองโหลดอีกครั้ง', 'boot') + '</div>';
        showError(error);
      }
    }
  }

  function updateConfig(target, config) {
    const { path } = target.dataset;
    if (target.name.startsWith('weekday-')) {
      config.day_policy.weekdays = [...target.closest('fieldset').querySelectorAll('input:checked')]
        .map(input => Number(input.name.split('-').at(-1)));
      return true;
    }
    if (!path) return false;
    if (path === 'planner_id') { plannerId = target.value; return true; }
    const keys = path.split('.');
    const last = keys.pop();
    let entry = config;
    for (const key of keys) entry = entry[key];
    if (path === 'day_policy.holidays') entry[last] = target.value.split(/[\n,]+/).map(item => item.trim()).filter(Boolean);
    else if (target.type === 'checkbox') entry[last] = target.checked;
    else if (target.type === 'number') entry[last] = target.value === '' ? null : target.valueAsNumber;
    else if (last.endsWith('_id')) entry[last] = target.value || null;
    else entry[last] = target.value;
    if (dueFields.includes(last)) entry['manual_' + last] = true;
    if (path === 'day_policy.mode') target.closest('.wf-policy').querySelector('[data-working]').hidden = target.value !== 'working';
    if (path.startsWith('stages.') && last === 'title') {
      target.closest('.wf-stage').querySelector('[data-stage-title]').textContent = target.value ? ' · ' + target.value : '';
    }
    return true;
  }

  function refreshPeopleOptions(target) {
    const index = Number(target.dataset.path.split('.')[1]);
    const stage = draft.stages[index];
    for (const control of target.closest('.wf-stage').querySelectorAll('select[data-path*=".reviewers."]')) {
      const [, , , position, key] = control.dataset.path.split('.');
      const current = stage.reviewers[position][key];
      control.innerHTML = options(peopleOptions(eligibility(context.people, stage, Number(position), key),
        current, key === 'backup_id' ? 'ไม่มีผู้ตรวจสำรอง' : 'เลือกผู้ตรวจ'), current);
    }
  }

  function changeDraft(command, control) {
    const card = control.closest('[data-stage]');
    const stageId = card?.dataset.stage;
    let focusStage = stageId;
    let focusIndex;
    if (command === 'reset-date') {
      const [, index, field] = control.dataset.datePath.split('.');
      draft.stages[index]['manual_' + field] = false;
      const suggestion = preview?.suggestions?.find(item => item.stage_id === draft.stages[index].id);
      if (suggestion?.[field]) draft.stages[index][field] = suggestion[field];
      content.querySelector('[data-path="' + control.dataset.datePath + '"]').focus();
    } else {
      if (command === 'slot-add' || command === 'slot-remove') {
        focusIndex = draft.stages.findIndex(stage => stage.id === stageId);
        const slots = draft.stages[focusIndex].reviewers;
        if (command === 'slot-add' && slots.length < 8) slots.push(newSlot());
        if (command === 'slot-remove' && slots.length > 1) {
          const index = slots.findIndex(slot => slot.id === card.dataset.slot);
          if (index >= 0) slots.splice(index, 1);
        }
      } else {
        const index = draft.stages.findIndex(stage => stage.id === stageId);
        editStageOrder(draft.stages, command, stageId);
        if(draft.stage_flow==='dependencies') draft.stages.forEach((stage,i)=>{
          const prior=new Set(draft.stages.slice(0,i).map(x=>x.id));
          stage.depends_on=(stage.depends_on??[]).filter(id=>prior.has(id));
          if(i>0 && command==='add' && i===draft.stages.length-1 && !stage.depends_on.length)
            stage.depends_on=[draft.stages[i-1].id];
        });
        if (command === 'add') focusStage = draft.stages.at(-1).id;
        if (command === 'remove') focusStage = draft.stages[Math.min(index, draft.stages.length - 1)].id;
      }
      preview = undefined;
      render();
      const stage = byId('wf-stage-' + focusStage);
      const focus = focusIndex == null ? stage?.querySelector('input') : stage?.querySelector('select[data-path*=".reviewers."]');
      focus?.focus();
      if (command === 'slot-add') {
        const index = draft.stages[focusIndex].reviewers.length - 1;
        stage.querySelector('[data-path="stages.' + focusIndex + '.reviewers.' + index + '.reviewer_id"]')?.focus();
      }
    }
    dirty = true;
    schedulePreview(0);
  }

  const notes = (title, name = 'reason', required = true) => field(title,
    '<textarea name="' + name + '" rows="3"' + (required ? ' required' : '') + '></textarea>', required);
  const namedDate = (title, name, date, extra = '') =>
    field(title, '<input type="date" name="' + name + '" value="' + esc(date) + '" required ' + extra + '>', true);

  function extensionFields(next, extension) {
    const { plan, baseline } = next;
    const index = plan.stages.findIndex(stage => stage.id === extension.stage_id);
    const stage = plan.stages[index];
    const origin = baseline?.stages?.[index];
    const dates = plan.stages.slice(index).map(item =>
      '<fieldset class="wf-editor"><legend>' + esc(item.title) + '</legend><p class="muted">กำหนดปัจจุบัน · ส่ง '
      + displayDate(item.work_due) + ' · ตรวจ ' + displayDate(item.review_due) + '</p><div class="field-grid">'
      + namedDate(names.work_due, 'work-' + item.id, item.id === stage.id ? extension.proposed_due_on : item.work_due,
        'data-current="' + esc(item.work_due) + '"' + (item.id === stage.id ? ' readonly' : ''))
      + namedDate(names.review_due, 'review-' + item.id, item.review_due, 'data-current="' + esc(item.review_due) + '"')
      + '</div></fieldset>').join('');
    return '<div class="wf-stack"><p><strong>' + esc(stage.title) + '</strong> · ' + esc(who(extension.requester_id)) + '</p>'
      + '<p>แผนตั้งต้น ' + displayDate(origin?.work_due) + ' · กำหนดปัจจุบัน ' + displayDate(stage.work_due)
      + ' · ขอเป็น ' + displayDate(extension.proposed_due_on) + '</p>'
      + readable(extension.reason) + '</div>' + field('ผลการพิจารณา', '<select name="decision">'
      + options([['approve', 'อนุมัติแผนที่แก้ไข'], ['reject', 'ปฏิเสธและคงกำหนดเดิม']], 'approve') + '</select>')
      + notes('เหตุผลการพิจารณา')
      + '<div class="wf-stack" id="wf-extension-changes"><p class="muted">แก้เฉพาะกำหนดที่จะอนุมัติ ระบบจะตรวจทั้งแผน</p>'
      + dates + namedDate('วันส่งมอบโครงการ (ปัจจุบัน ' + displayDate(plan.delivery_on) + ')', 'delivery', plan.delivery_on,
        'data-current="' + esc(plan.delivery_on) + '"')
      + check('confirm_delivery', 'ยืนยันเปลี่ยนวันส่งมอบโครงการ')
      + '<div id="wf-extension-preview" class="wf-stack" aria-live="polite"></div></div>';
  }

  function getExtension(next, id) {
    return next.runtime?.extensions?.find(item => item.id === id && item.status === 'pending');
  }

  function refreshExtensionFields(next) {
    const current = getExtension(next, action.extensionId);
    if (!current) {
      byId('wf-dialog-save').disabled = true;
      delete byId('wf-dialog-save').dataset.wfBusy;
      setFeedback('คำขอนี้สิ้นสุดแล้ว', true, dialogFeedback);
      return;
    }
    const dates = [...dialogForm.querySelectorAll('input[data-current]:not([readonly])')]
      .filter(input => input.value !== input.dataset.current).map(input => [input.name, input.value]);
    const reason = dialogForm.elements.reason.value;
    const decision = dialogForm.elements.decision.value;
    dialogContent.innerHTML = extensionFields(next, current);
    dialogForm.elements.reason.value = reason;
    dialogForm.elements.decision.value = decision;
    for (const [name, value] of dates) {
      const input = dialogForm.elements.namedItem(name);
      if (input) input.value = value;
    }
    scheduleExtensionPreview();
    return true;
  }

  function extensionPlan(detail, data) {
    const dates = detail.plan.stages.map(stage => ({
      id: stage.id, work_due: data.get('work-' + stage.id) ?? stage.work_due,
      review_due: data.get('review-' + stage.id) ?? stage.review_due
    }));
    const delivery = data.get('delivery') ?? detail.plan.delivery_on;
    return { dates, delivery, config: { ...detail.plan, delivery_on: delivery,
      stages: detail.plan.stages.map((stage, index) => ({
        ...stage, ...dates[index], manual_work_due: true, manual_review_due: true
      })) } };
  }

  function scheduleErrors(result) {
    return (result.errors ?? []).filter(error => !/\.(assignee_id|reviewer_id|backup_id)$/.test(error.field));
  }

  function scheduleExtensionPreview() {
    clearTimeout(extensionTimer);
    const generation = ++extensionPreviewGeneration;
    const changes = byId('wf-extension-changes');
    if (!changes) return;
    const active = dialogForm.elements.decision.value === 'approve';
    changes.hidden = !active;
    // Hidden native required fields must not block a rejection.
    for (const input of changes.querySelectorAll('input')) {
      input.disabled = !active;
      if (!active) delete input.dataset.wfBusy;
    }
    if (!active) return;
    const output = byId('wf-extension-preview');
    output.textContent = 'กำลังตรวจสอบกำหนด…';
    extensionTimer = setTimeout(async () => {
      if (busy) { scheduleExtensionPreview(); return; }
      const next = detail;
      const data = new FormData(dialogForm);
      const { dates, delivery, config } = extensionPlan(next, data);
      try {
        const result = await request('/workflows/preview', 'POST', { config });
        if (!dialog.open || generation !== extensionPreviewGeneration) return;
        const comparison = dates.flatMap((stage, index) => dueFields.flatMap(key => {
          const prior = next.plan.stages[index][key];
          return stage[key] === prior ? [] : ['<li>' + esc(titleFor(stage.id)) + ' · ' + names[key] + ' · '
            + displayDate(prior) + ' → ' + displayDate(stage[key]) + '</li>'];
        }));
        if (delivery !== next.plan.delivery_on) comparison.push('<li>ส่งมอบโครงการ · '
          + displayDate(next.plan.delivery_on) + ' → ' + displayDate(delivery) + '</li>');
        const errors = scheduleErrors(result);
        output.innerHTML = '<h3>กำหนดที่จะเปลี่ยน</h3><ul class="wf-ledger">' + comparison.join('') + '</ul>'
          + (errors.length ? errorList(errors) : '<p class="wf-status" data-status="approved">กำหนดที่แก้ไขผ่านการตรวจแล้ว</p>');
      } catch (error) {
        if (generation === extensionPreviewGeneration && dialog.open) showError(error, output);
      }
    }, 300);
  }

  function openDialog(type, trigger) {
    if (needsReload) { showError(new Error('')); return; }
    const stageId = trigger.closest('[data-wf-stage]')?.dataset.wfStage;
    const { live, stage, round } = currentStage(detail, stageId);
    const capabilities = stageCapabilities(detail, stage);
    const pending = round?.slots.filter(slot => slot.status === 'pending') ?? [];
    const slotId = trigger.closest('[data-slot]')?.dataset.slot
      ?? pending.find(slot => slot.reviewer_id === context.profile.user_id)?.id;
    const slot = pending.find(slot => slot.id === slotId);
    const extension = detail.runtime?.extensions?.find(item => item.status === 'pending' && item.stage_id === stage?.id);
    let title, body, save;
    if (type === 'start' && byId('wf-start') && !dirty && preview?.valid) {
      title = save = 'ยืนยันเริ่มโครงการ';
      body = '<p>ระบบจะบันทึกแผนตั้งต้นและมอบหมายขั้นตอนแรกให้ ' + esc(who(draft.stages[0].assignee_id))
        + ' เมื่อเริ่มแล้ว ลำดับขั้นตอนและกติกาอนุมัติจะถูกล็อก</p>';
    } else if (type === 'submit' && capabilities.submit && live?.status === 'assigned') {
      title = 'ส่งงาน · ' + stage.title;
      save = 'ยืนยันส่งงาน';
      body = '<p data-i18n="submitNote">ฉบับที่ส่งแต่ละครั้งจะถูกเก็บไว้เป็นหลักฐานสำหรับตรวจงาน</p>'
        + notes(stage.submission_kind === 'text' ? 'ข้อความ / Plot' : 'ข้อความประกอบ', 'body', stage.submission_kind === 'text')
        + field(stage.submission_kind === 'link' ? 'ลิงก์อ้างอิง (http หรือ https)' : 'ลิงก์ประกอบ (ไม่บังคับ)',
          '<input type="url" name="link" maxlength="4096"' + (stage.submission_kind === 'link' ? ' required' : '') + '>',
          stage.submission_kind === 'link')
        + (stage.submission_kind === 'link'
          ? '<p class="muted" data-i18n="retainedCopyHelp">แนบไฟล์สำเนาที่เก็บไว้สำหรับอนุมัติ เช่น เอกสารส่งออกหรือวิดีโอพร็อกซี</p>' : '')
        + (stage.review_video ? field('วิดีโอ Draft สำหรับ Review',
          '<input type="file" name="review_video" accept="video/mp4,.mp4" required aria-describedby="wf-review-video-help">', true)
          + '<p class="muted" id="wf-review-video-help">MP4/H.264 สูงสุด 2 GiB · ระบบจะตรวจ codec ก่อนเปิดรอบ Review</p>'
          + '<div class="wf-upload-progress"><progress id="wf-video-progress" max="1" value="0"></progress>'
          + '<span id="wf-video-progress-label">ยังไม่ได้อัปโหลด</span></div>' : '')
        + field(stage.submission_kind === 'text' ? 'ไฟล์ประกอบ' : 'ไฟล์หลักฐานที่เก็บไว้',
          '<input type="file" name="artifacts" multiple accept="'
          + (stage.review_video ? MIME.filter(type => !type.startsWith('video/')) : MIME).join(',')
          + '" aria-describedby="wf-file-limit"'
          + (stage.submission_kind === 'text' || stage.review_video ? '' : ' required') + '>', stage.submission_kind !== 'text' && !stage.review_video)
        + '<p class="muted" id="wf-file-limit" data-i18n="fullFileHelp">' + fileHelp + '</p>';
    } else if (['approve', 'return'].includes(type) && capabilities.review && slot && stage.review_video !== true &&
      !reviewLinkForSubmission(detail.id, stage.id, live.submissions.find(item => item.id === round.revision_id))) {
      title = type === 'approve' ? 'อนุมัติฉบับที่ส่ง' : 'ส่งฉบับกลับแก้ไข';
      save = title;
      body = revisionCard(live.submissions.find(item => item.id === round.revision_id), detail.id, stage.id)
        + (type === 'return' ? notes('เหตุผลที่ส่งกลับ') : '<p data-i18n="reviewRule">ขั้นตอนจะผ่านเมื่อผู้ตรวจที่กำหนดอนุมัติครบทุกคน</p>');
    } else if (type === 'replace' && capabilities.replace && slot) {
      title = 'เปลี่ยนผู้ตรวจ · ' + who(slot.reviewer_id);
      save = 'ยืนยันเปลี่ยนผู้ตรวจ';
      const blocked = new Set([stage.assignee_id, ...round.slots.map(item => item.reviewer_id)]);
      const eligible = context.people.filter(person => !blocked.has(person.user_id));
      const backup = eligible.some(person => person.user_id === slot.backup_id) ? slot.backup_id : '';
      body = '<p>การอนุมัติที่บันทึกไว้ยังมีผล ต้องได้รับอนุมัติครบ ' + round.slots.length + ' คน</p>'
        + field('ผู้ตรวจแทน', '<select name="substitute" required>'
          + options(peopleOptions(eligible, backup, 'เลือกสมาชิก'), backup) + '</select>', true) + notes('เหตุผลที่เปลี่ยนผู้ตรวจ');
    } else if (type === 'request-extension' && capabilities.extend && live?.status === 'assigned' && !extension) {
      title = 'ขอเลื่อนกำหนดส่ง · ' + stage.title;
      save = 'ส่งคำขอเลื่อน';
      body = '<p>กำหนดส่งปัจจุบัน ' + displayDate(stage.work_due) + ' · ใช้กำหนดเดิมระหว่างรอผล</p>'
        + namedDate('กำหนดส่งใหม่ที่เสนอ', 'proposed_due_on', '', 'min="' + esc(stage.work_due) + '"') + notes('เหตุผลที่ขอเลื่อน');
    } else if (type === 'decide-extension' && capabilities.plan && extension) {
      title = 'พิจารณาคำขอเลื่อนกำหนดส่ง';
      save = 'บันทึกผลการพิจารณา';
      body = extensionFields(detail, extension);
    } else if (type === 'blocker' && detail.status === 'active') {
      title = 'บันทึกอุปสรรค';
      save = 'บันทึกอุปสรรค';
      body = (stage ? field('ขั้นตอนที่เกี่ยวข้อง', '<select name="stage_id">'
        + options([['', 'ทั้งโครงการ'], ...detail.plan.stages.map(item => [item.id, item.title])], stage.id) + '</select>') : '')
        + notes('รายละเอียดของอุปสรรค');
    }
    if (!title) return;
    action = { type, stageId: stage?.id, roundId: round?.id, slotId, reviewerId: slot?.reviewer_id, extensionId: extension?.id };
    const dialogTitle = byId('wf-dialog-title');
    const dialogSave = byId('wf-dialog-save');
    delete dialogTitle.dataset.i18n;
    delete dialogSave.dataset.i18n;
    if (type === 'submit') dialogTitle.innerHTML = '<span data-i18n="submit">ส่งงาน</span> · ' + esc(stage.title);
    else {
      dialogTitle.textContent = title;
      if (type === 'approve' || type === 'return') dialogTitle.dataset.i18n = type === 'approve' ? 'approveRevision' : 'returnRevision';
    }
    dialogSave.textContent = save;
    if (type === 'submit') dialogSave.dataset.i18n = 'confirmSubmit';
    if (type === 'approve' || type === 'return') dialogSave.dataset.i18n = type === 'approve' ? 'approveRevision' : 'returnRevision';
    byId('wf-dialog-save').disabled = false;
    dialogContent.innerHTML = body;
    setFeedback('', false, dialogFeedback);
    dialog.showModal();
    if (type === 'decide-extension') scheduleExtensionPreview();
  }

  function validateActiveAction({ type, stageId, roundId, slotId, reviewerId }) {
    if (['start', 'blocker', 'decide-extension'].includes(type)) return;
    const { live, stage, round } = currentStage(detail, stageId);
    const invalid = !stage || stage.id !== stageId
      || (['submit', 'request-extension'].includes(type) && live.status !== 'assigned')
      || (['approve', 'return', 'replace'].includes(type)
        && (round?.id !== roundId || !round?.slots.some(slot =>
          slot.id === slotId && slot.status === 'pending' && slot.reviewer_id === reviewerId)));
    if (invalid) throw new Error('ขั้นตอนหรือรายการตรวจนี้สิ้นสุดแล้ว ปิดหน้าต่างเพื่อดูสถานะล่าสุด');
  }

  async function submitDialog(event) {
    event.preventDefault();
    if (busy || !action) return;
    if (needsReload) { showError(new Error(''), dialogFeedback); return; }
    const data = new FormData(dialogForm);
    const { type, stageId, roundId, slotId, extensionId } = action;
    const reason = String(data.get('reason') ?? '');
    let sending = false;
    setBusy(true);
    setFeedback('กำลังบันทึก…', false, dialogFeedback);
    try {
      validateActiveAction(action);
      let payload = {};
      let command = type;
      if (['return', 'replace', 'request-extension', 'decide-extension', 'blocker'].includes(type) && !reason.trim()) {
        throw new Error('กรุณากรอกเหตุผลหรือรายละเอียด');
      }
      if (type === 'submit') {
        const { stage, live } = currentStage(detail, stageId);
        const body = String(data.get('body') ?? '');
        const link = String(data.get('link') ?? '');
        const selected = [...dialogForm.elements.artifacts.files];
        const reviewFile = stage.review_video ? dialogForm.elements.review_video.files[0] : null;
        if (stage.submission_kind === 'text' && !body.trim()) throw new Error('กรุณากรอกข้อความที่ต้องส่ง');
        if ((link || stage.submission_kind === 'link') && !webLink(link)) throw new Error('กรุณาระบุลิงก์ http หรือ https');
        if (stage.submission_kind !== 'text' && !stage.review_video && !selected.length) throw new Error('กรุณาแนบไฟล์หลักฐาน');
        if (selected.length > (reviewFile ? 19 : 20)) throw new Error('แนบไฟล์ได้สูงสุด 20 ไฟล์ต่อฉบับรวมวิดีโอ');
        if (stage.review_video && !reviewFile) throw new Error('กรุณาเลือกวิดีโอ MP4 สำหรับ Review');
        if (stage.review_video && selected.some(file => file.type.startsWith('video/'))) {
          throw new Error('วิดีโอสำหรับ Review ต้องมีเพียงไฟล์ MP4 หลักหนึ่งไฟล์');
        }
        const artifactIds = [];
        let reviewArtifactId;
        if (reviewFile) {
          const progress = byId('wf-video-progress');
          const label = byId('wf-video-progress-label');
          setFeedback('กำลังอัปโหลดวิดีโอ…', false, dialogFeedback);
          reviewArtifactId = await uploadReviewVideo(request, videoUploads, projectId, stageId, reviewFile, {
            persistence: window.sessionStorage,
            attemptKey: String(live.submissions?.length ?? 0),
            onProgress(loaded, total) {
              if (progress) { progress.max = total || 1; progress.value = loaded; }
              if (label) label.textContent = loaded === total ? 'ส่งไฟล์ครบแล้ว กำลังตรวจและเตรียมวิดีโอ…' : 'อัปโหลด ' + Math.floor(loaded / (total || 1) * 100) + '%';
            },
          });
          artifactIds.push(reviewArtifactId);
          if (label) label.textContent = 'ตรวจไฟล์และบันทึกวิดีโอแล้ว';
        }
        if (selected.length) setFeedback('กำลังเก็บไฟล์หลักฐาน…', false, dialogFeedback);
        for (const file of selected) artifactIds.push(await uploadArtifact(request, uploads, projectId, stageId, file));
        payload = { stage_id: stageId, body, link, artifact_ids: artifactIds };
        if (reviewArtifactId) payload.review_artifact_id = reviewArtifactId;
      } else if (type === 'approve' || type === 'return') {
        command = 'decide';
        payload = { stage_id: stageId, round_id: roundId, slot_id: slotId, decision: type, reason };
      } else if (type === 'replace') {
        command = 'replace_reviewer';
        payload = { stage_id: stageId, round_id: roundId, slot_id: slotId, substitute_id: data.get('substitute'), reason };
      } else if (type === 'request-extension') {
        command = 'request_extension';
        const proposed = data.get('proposed_due_on');
        if (!proposed || proposed <= currentStage(detail).stage.work_due) throw new Error('วันที่เสนอต้องหลังวันกำหนดส่งปัจจุบัน');
        payload = { stage_id: stageId, proposed_due_on: proposed, reason };
      } else if (type === 'decide-extension') {
        command = 'decide_extension';
        const extension = getExtension(detail, extensionId);
        if (!extension || !detail.capabilities.plan) throw new Error('คำขอนี้สิ้นสุดแล้ว');
        const { dates, delivery, config } = extensionPlan(detail, data);
        payload = buildExtension(detail, extension, data.get('decision'), reason, dates, delivery, data.has('confirm_delivery'));
        if (payload.decision === 'approve') {
          const result = await request('/workflows/preview', 'POST', { config });
          const errors = scheduleErrors(result);
          if (errors.length) throw Object.assign(new Error('แผนที่แก้ไขยังไม่ผ่านการตรวจ'), { details: errors });
        }
      } else if (type === 'blocker') {
        payload = { reason };
        if (data.get('stage_id')) payload.stage_id = data.get('stage_id');
      }
      sending = true;
      await runCommand(command, payload, dialogFeedback);
      if (type === 'submit' && payload.review_artifact_id) {
        const submitted = detail.runtime?.stages?.find(stage => stage.id === stageId)?.submissions?.findLast(item =>
          item.review_artifact_id === payload.review_artifact_id && item.artifact_ids?.includes(payload.review_artifact_id));
        const destination = reviewLinkForSubmission(projectId, stageId, submitted);
        if (destination) window.location.assign(destination);
      }
    } catch (error) {
      showError(error, dialogFeedback);
      if (sending && type === 'submit' && (!error.status || error.status >= 500)) {
        dialogFeedback.insertAdjacentHTML('beforeend',uncertainSubmitGuidance());
      }
    } finally {
      setBusy(false);
    }
  }

  async function saveEditor(event) {
    if (!['wf-draft', 'wf-settings'].includes(event.target.id)) return;
    event.preventDefault();
    if (busy || editorConflicts.length) return;
    if (needsReload) { showError(new Error('')); return; }
    const savingDraft = event.target.id === 'wf-draft';
    if (savingDraft && !draft.title?.trim()) {
      setFeedback('กรุณากรอกชื่อโครงการก่อนบันทึกแบบร่าง', true);
      event.target.querySelector('[data-path="title"]').focus();
      return;
    }
    clearTimeout(previewTimer);
    ++previewGeneration;
    setBusy(true);
    setFeedback('กำลังบันทึก…');
    try {
      if (savingDraft) {
        const payload = { config: structuredClone(draft) };
        if (!projectId && plannerId) payload.planner_id = plannerId;
        await runCommand(projectId ? 'save_draft' : 'create', payload);
      } else {
        const { cutoff, day_policy, timezone } = defaults;
        const saved = await mutate('/workflows/settings', 'PUT', {
          version: context.defaults.version, config: { cutoff, day_policy, timezone }
        });
        try { context = await request('/workflows/context'); }
        catch {
          context.defaults = saved;
          needsReload = true;
        }
        defaults = structuredClone(context.defaults);
        dirty = false;
        render();
        setFeedback(needsReload ? 'บันทึกค่าเริ่มต้นแล้ว กรุณาโหลดสถานะล่าสุดก่อนบันทึกอีกครั้ง' : 'บันทึกค่าเริ่มต้นแล้ว');
        if (needsReload) feedback.insertAdjacentHTML('beforeend', button('โหลดสถานะล่าสุด', 'reload'));
      }
    } catch (error) {
      showError(error);
    } finally {
      setBusy(false);
    }
  }

  document.addEventListener('input', event => {
    const target = event.target;
    const id = target.closest('form')?.id;
    if(id==='wf-final-parallel' && parallelRecovery.state==='none') {
      dirty=true;
      if(target.name==='lanes') syncParallelRoles(target.closest('form'));
      return;
    }
    const edited = id === 'wf-draft' ? draft : id === 'wf-settings' ? defaults : null;
    if (id==='wf-draft' && target.id==='wf-graph-mode') {
      draft.stage_flow=target.checked?'dependencies':'linear';
      if(target.checked) draft.stages.forEach((stage,i)=>{if(!Array.isArray(stage.depends_on)) stage.depends_on=i?[draft.stages[i-1].id]:[];});
      dirty=true;render();byId('wf-graph-mode')?.focus();schedulePreview();
    } else if (id==='wf-draft' && target.dataset.graphStage && target.dataset.graphPrior) {
      const index=draft.stages.findIndex(x=>x.id===target.dataset.graphStage);
      if(index>0 && draft.stages.slice(0,index).some(x=>x.id===target.dataset.graphPrior)) {
        const deps=new Set(draft.stages[index].depends_on??[]);
        target.checked?deps.add(target.dataset.graphPrior):deps.delete(target.dataset.graphPrior);
        draft.stages[index].depends_on=[...deps];dirty=true;schedulePreview();
      }
    } else if (edited && updateConfig(target, edited)) {
      dirty = true;
      if (id === 'wf-draft') {
        if (target.matches('select[data-path*=".reviewers."], select[data-path$=".assignee_id"]')) refreshPeopleOptions(target);
        schedulePreview();
      }
    } else if (id === 'wf-dialog-form' && action?.type === 'decide-extension'
      && (target.name === 'decision' || target.type === 'date')) {
      if (target.name === 'delivery') dialogForm.elements.confirm_delivery.checked = false;
      scheduleExtensionPreview();
    }
  });
  document.addEventListener('click', event => {
    const control = event.target.closest('[data-wf]');
    if (!control || busy) return;
    const command = control.dataset.wf;
    if (command === 'reload') reload();
    else if (command === 'boot') boot();
    else if (command === 'close-dialog') dialog.close();
    else if (command === 'use-local' || command === 'use-remote') resolveEditorConflict(control, command.slice(4));
    else if (command === 'list-next' || command === 'list-previous') changeListPage(command === 'list-next');
    else if (command.startsWith('open-')) openDialog(command.slice(5), control);
    else if (command === 'preview') schedulePreview(0);
    else if (command === 'parallel-resolve') resolveParallel();
    else if (command === 'accept-short-window') {
      if(acceptShortWindow(draft,preview)){dirty=true;render();schedulePreview(0);}
    }
    else changeDraft(command, control);
  });
  content.addEventListener('submit', event=>{
    if(event.target.id==='wf-final-parallel') return launchParallel(event);
    return saveEditor(event);
  });
  dialogForm.addEventListener('submit', submitDialog);
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  dialog.addEventListener('close', () => { action = undefined; clearTimeout(extensionTimer); ++extensionPreviewGeneration; });
  window.addEventListener('beforeunload', event => {
    if (!dirty && !busy && !dialog.open) return;
    event.preventDefault();
    event.returnValue = '';
  });
  window.addEventListener('uat:sign-in-required', () => {
    if(parallelLaunch) launchFeedback('session_expired',true);
    else showError(new Error('หมดเวลาเข้าสู่ระบบ ข้อมูลที่กรอกยังอยู่ในหน้านี้ เปิดงานของฉันในแท็บใหม่เพื่อเข้าสู่ระบบอีกครั้ง'));
  });
  boot();
}

if (typeof document !== 'undefined' && document.getElementById('wf-dialog') &&
    (document.documentElement.dataset.appEnv !== 'PROD' || document.documentElement.dataset.workflowsEnabled === 'true')) {
  initialize();
}
