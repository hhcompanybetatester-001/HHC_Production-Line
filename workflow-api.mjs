async function hhcReadOnce(name, send) {
  const first = await send();
  if (first.status !== 500 || !['uat_tasks_completed','uat_profile','uat_workflow_list','hhc_hr_final_employees','hhc_cash_session_identity','hhc_inventory_verify_subject','hhc_hub_sso_current_identity'].includes(name)) return first;
  let timeout = /\berror="?57014\b/.test(first.headers.get('proxy-status') || '');
  if (!timeout) {
    try { timeout = (await first.clone().json()).code === '57014'; } catch {}
  }
  if (!timeout) return first;
  await first.body?.cancel().catch(()=>{});
  await new Promise(resolve=>setTimeout(resolve, 180 + Math.floor(Math.random()*220)));
  return send();
}
const prefix = '/api/workflows';
const bucket = 'uat-workflow-artifacts';
const jsonLimit = 512 * 1024;
// Keep accumulated history within the Worker's memory budget. File bytes have a separate limit.
const rpcResponseLimit = 8 * 1024 * 1024;
const upstreamErrorLimit = 64 * 1024;
const fileLimit = 20 * 1024 * 1024;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const digestPattern = /^[a-f0-9]{64}$/;
const mediaTypes = new Set([
  'text/plain', 'application/pdf', 'image/jpeg', 'image/png', 'image/webp',
  'audio/mpeg', 'audio/wav', 'video/mp4', 'video/webm',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
]);
const actions = new Set([
  'create', 'save_draft', 'start', 'submit', 'decide', 'replace_reviewer',
  'request_extension', 'decide_extension', 'blocker'
]);
const finalParallelLaunchEnabled = (env,context) => context?.final_parallel_launch===true ||
  (env.APP_ENV==='UAT' && env.FINAL_PARALLEL_LAUNCH_ENABLED==='true');
const privateHeaders = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };

const messages = {
  sign_in_required: 'หมดเวลาเข้าสู่ระบบ กรุณาเข้าสู่ระบบใหม่',
  origin_forbidden: 'ส่งคำขอจากหน้าเวิร์กโฟลว์ในระบบนี้',
  not_found: 'ไม่พบรายการนี้',
  body_too_large: 'ไฟล์หรือข้อมูลมีขนาดเกินกำหนด',
  not_configured: 'ยังไม่ได้เชื่อมต่อฐานข้อมูล UAT',
  workflow_forbidden: 'บัญชีนี้ไม่มีสิทธิ์ทำรายการ',
  workflow_not_found: 'ไม่พบโครงการหรือหลักฐาน',
  workflow_invalid: 'กรุณาตรวจสอบข้อมูลที่กรอก',
  workflow_invalid_plan: 'กรุณาตรวจสอบวันที่และข้อมูลในแผน',
  workflow_conflict: 'สถานะหรือรุ่นข้อมูลเปลี่ยนแล้ว กรุณาโหลดข้อมูลล่าสุดก่อนทำรายการอีกครั้ง',
  workflow_stale: 'สถานะหรือรุ่นข้อมูลเปลี่ยนแล้ว กรุณาโหลดข้อมูลล่าสุดก่อนทำรายการอีกครั้ง',
  workflow_unavailable: 'ระบบเวิร์กโฟลว์ไม่พร้อมใช้งาน กรุณาลองใหม่',
  workflow_invalid_response: 'ระบบยังยืนยันผลไม่ได้ กรุณาโหลดข้อมูลล่าสุดหรือลองส่งคำขอเดิมอีกครั้ง',
  workflow_artifact_invalid: 'ตรวจสอบชื่อไฟล์ ชนิดไฟล์ ขนาด และเนื้อหาไฟล์',
  workflow_artifact_mismatch: 'ข้อมูลไฟล์ที่จัดเก็บไม่ตรงกับหลักฐานที่ลงทะเบียนไว้',
  workflow_artifact_pending: 'ไฟล์นี้ยังอัปโหลดไม่เสร็จ',
  workflow_storage_unavailable: 'ระบบจัดเก็บหลักฐานไม่พร้อมใช้งาน กรุณาลองใหม่'
};

class WorkflowError extends Error {
  constructor(status, code, details = []) {
    super(code);
    this.status = status;
    this.details = details;
  }
}

const fail = (status, code, details) => { throw new WorkflowError(status, code, details); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const asUuid = value => typeof value === 'string' && uuidPattern.test(value) ? value.toLowerCase() : null;
const canonicalUuid = value => typeof value === 'string' && asUuid(value) === value;
const version = value => Number.isSafeInteger(value) && value >= 0;

function requireReviewCapability(env, input) {
  if (env.APP_ENV !== 'PROD' || env.REVIEW_ENABLED === 'true') return;
  const pending = [input];
  while (pending.length) {
    const value = pending.pop();
    if (Array.isArray(value)) pending.push(...value);
    else if (object(value)) {
      if (value.review_video === true) {
        fail(400, 'workflow_invalid', [{ field: 'review_video', message: 'Video Review is not enabled for this release' }]);
      }
      pending.push(...Object.values(value));
    }
  }
}

function json(value, status = 200) {
  return Response.json(value, { status, headers: privateHeaders });
}

export function workflowErrorResponse(status, error, details = []) {
  const message = error === 'workflow_invalid' && details.some(detail => detail.field === 'project_capacity')
    ? 'การเปลี่ยนแปลงนี้ทำให้โครงการถึงขีดจำกัดข้อมูลประวัติ กรุณาตรวจสอบขนาดข้อมูลที่ส่ง'
    : messages[error] || messages.workflow_unavailable;
  return json({
    error,
    message,
    ...(details.length ? { details } : {})
  }, status);
}

export const isWorkflowApi = pathname => pathname === prefix || pathname.startsWith(prefix + '/');

export function isWorkflowAsset(pathname) {
  try { pathname = decodeURIComponent(pathname); } catch { return false; }
  return /^\/+(?:workflows(?:-templates)?(?:[/.]|$)|(?:workflow-(?:inbox|task-inline)|planner-parallel-launch)\.js(?:\/|$))/.test(pathname);
}

async function boundedBody(message, limit, sizeError) {
  if (Number(message.headers.get('content-length')) > limit) throw sizeError;
  if (!message.body) return new Blob();
  const reader = message.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel().catch(() => {});
        throw sizeError;
      }
      chunks.push(value);
    }
    return new Blob(chunks);
  } finally {
    reader.releaseLock();
  }
}

async function inputJson(request) {
  const body = await boundedBody(request, jsonLimit, new WorkflowError(413, 'body_too_large'));
  const value = await new Response(body).json().catch(() => null);
  if (!object(value)) fail(400, 'workflow_invalid');
  return value;
}

function sqlFields(details) {
  if (typeof details === 'string') {
    try { details = JSON.parse(details); } catch { return []; }
  }
  if (!Array.isArray(details)) return [];
  return details.slice(0, 100).filter(item => object(item) &&
    typeof item.field === 'string' && /^[a-zA-Z0-9_.\[\]-]{1,100}$/.test(item.field) &&
    typeof item.message === 'string' && item.message.length > 0 && item.message.length <= 300
  ).map(({ field, message }) => ({ field, message }));
}

function rpcError(response, problem) {
  const { status } = response;
  const { code, message, details } = problem ?? {};
  if (status === 401 || code === 'PT401' || code === 'PGRST301') fail(401, 'sign_in_required');
  if (status === 403 || code === '42501' || code === 'PT403') fail(403, 'workflow_forbidden');
  if (code === 'PT404' || (status === 404 && !code)) fail(404, 'workflow_not_found');
  if (status === 409 || ['PT409', '40001', '23505'].includes(code)) {
    fail(409, message === 'workflow_stale' ? 'workflow_stale' : 'workflow_conflict');
  }
  if (['22023', '22P02', 'PT400'].includes(code)) {
    const validation = message === 'workflow_invalid' || message === 'workflow_invalid_plan';
    fail(400, validation ? message : 'workflow_invalid', validation ? sqlFields(details) : []);
  }
  fail(502, 'workflow_unavailable');
}

function broker(env, token) {
  const auth = { apikey: env.SUPABASE_PUBLISHABLE_KEY, authorization: 'Bearer ' + token };
  const call = (path, options = {}, timeoutMs = 60_000) => {
    if (!env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY) fail(503, 'not_configured');
    return fetch(new URL(path, env.SUPABASE_URL), {
      ...options, headers: { ...auth, ...options.headers }, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs)
    });
  };
  return {
    call,
    async rpc(name, body = {}, extra = {}) {
      const lab = env.APP_ENV === 'UAT' && env.PL_CENTRAL_REVIEW === true;
      if (lab && name === 'list') body = {after_project:null, page_size:25, ...body};
      const response = await hhcReadOnce('uat_workflow_'+name,()=>call('/rest/v1/rpc/' + (lab ? 'hhc_pl_lab_' : '') + 'uat_workflow_' + name, {
        method: 'POST', headers: { 'content-type': 'application/json', ...extra }, body: JSON.stringify(body)
      }, 20_000));
      const limit = response.ok ? rpcResponseLimit : upstreamErrorLimit;
      const code = response.ok ? 'workflow_invalid_response' : 'workflow_unavailable';
      const payload = await boundedBody(response, limit, new WorkflowError(502, code));
      const result = await new Response(payload).json().catch(() => null);
      if (!response.ok) rpcError(response, result);
      if (!object(result)) fail(502, 'workflow_invalid_response');
      return result;
    }
  };
}

function verifyMutation(result, expected, projectId) {
  if (!version(result.version) || result.version <= expected || (projectId && result.id !== projectId)) {
    fail(502, 'workflow_invalid_response');
  }
  return result;
}

function validFilename(value) {
  return typeof value === 'string' && value.length > 0 && Array.from(value).length <= 255 &&
    value === value.trim() && value !== '.' && value !== '..' && !/[\\/\p{Cc}\p{Cs}]/u.test(value);
}

function validFile({ filename, mime_type, byte_size, sha256_hex }) {
  return validFilename(filename) && mediaTypes.has(mime_type) && Number.isSafeInteger(byte_size) &&
    byte_size >= 1 && byte_size <= fileLimit && typeof sha256_hex === 'string' && digestPattern.test(sha256_hex);
}

function verifyMetadata(value, id, expected = {}) {
  if (value.id !== id || !canonicalUuid(value.project_id) ||
      !canonicalUuid(value.stage_id) || !canonicalUuid(value.owner_id) ||
      value.path !== value.project_id + '/' + id || typeof value.can_upload !== 'boolean' ||
      typeof value.uploaded !== 'boolean' || !validFile(value) ||
      Object.entries(expected).some(([name, field]) => value[name] !== field)) {
    fail(502, 'workflow_invalid_response');
  }
  return value;
}

async function reserveArtifact(request, db) {
  const input = await inputJson(request);
  const target_project = asUuid(input.project_id);
  const target_stage = asUuid(input.stage_id);
  const artifact_id = asUuid(input.id);
  if (!target_project || !target_stage || !artifact_id || !validFile(input)) fail(400, 'workflow_artifact_invalid');
  const { filename, mime_type, byte_size, sha256_hex } = input;
  const file = { filename, mime_type, byte_size, sha256_hex };
  const result = await db.rpc('artifact_reserve', { target_project, target_stage, artifact_id, ...file });
  return json(verifyMetadata(result, artifact_id, { ...file, project_id: target_project, stage_id: target_stage }));
}

async function hash(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

function storageError(response) {
  if (response.status === 401) fail(401, 'sign_in_required');
  if (response.status === 403) fail(403, 'workflow_forbidden');
  if (response.status === 404) fail(404, 'workflow_not_found');
  fail(502, 'workflow_storage_unavailable');
}

const mediaType = message => message.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();

async function retainedBytes(db, metadata) {
  const response = await db.call('/storage/v1/object/authenticated/' + bucket + '/' + metadata.path);
  if (!response.ok) {
    await response.body?.cancel();
    storageError(response);
  }
  const mismatch = new WorkflowError(409, 'workflow_artifact_mismatch');
  if (mediaType(response) !== metadata.mime_type) {
    await response.body?.cancel();
    throw mismatch;
  }
  const file = await boundedBody(response, metadata.byte_size, mismatch);
  if (file.size !== metadata.byte_size || await hash(await file.arrayBuffer()) !== metadata.sha256_hex) throw mismatch;
  return file;
}

async function storeBytes(db, metadata, bytes) {
  const response = await db.call('/storage/v1/object/' + bucket + '/' + metadata.path, {
    method: 'POST',
    headers: { 'content-type': metadata.mime_type, 'cache-control': 'no-store', 'x-upsert': 'false' },
    body: bytes
  });
  if (response.ok || response.status === 409) {
    await response.body?.cancel();
    return;
  }
  if (response.status === 400) {
    const body = await boundedBody(response, upstreamErrorLimit, new WorkflowError(502, 'workflow_storage_unavailable'));
    const error = await new Response(body).json().catch(() => null);
    if (String(error?.statusCode) === '409' ||
        ['Duplicate', 'ResourceAlreadyExists', 'KeyAlreadyExists', 'already_exists'].includes(error?.code ?? error?.error) ||
        /^asset already exists[.!]?$/i.test(error?.message ?? '')) return;
  } else {
    await response.body?.cancel();
  }
  storageError(response);
}

async function uploadBytes(request, db, metadata, storageKey) {
  if (!metadata.can_upload) fail(403, 'workflow_forbidden');
  if (typeof storageKey !== 'string' || !digestPattern.test(storageKey)) fail(503, 'workflow_storage_unavailable');
  const { byte_size, mime_type, sha256_hex } = metadata;
  const length = request.headers.get('content-length');
  if (Number(length) > fileLimit) fail(413, 'body_too_large');
  if (mediaType(request) !== mime_type || (length !== null && (!/^\d+$/.test(length) || Number(length) !== byte_size))) {
    fail(400, 'workflow_artifact_invalid');
  }
  const bytes = await boundedBody(request, fileLimit, new WorkflowError(413, 'body_too_large'));
  if (bytes.size !== byte_size || await hash(await bytes.arrayBuffer()) !== sha256_hex) {
    fail(400, 'workflow_artifact_invalid');
  }
  if (!metadata.uploaded) await storeBytes(db, metadata, bytes);
  await retainedBytes(db, metadata);
  const result = await db.rpc('artifact_complete', {
    target_artifact: metadata.id, verified_sha256_hex: sha256_hex, verified_byte_size: byte_size
  }, { 'x-workflow-storage-key': storageKey });
  return json(verifyMetadata(result, metadata.id, {
    project_id: metadata.project_id, stage_id: metadata.stage_id, owner_id: metadata.owner_id,
    filename: metadata.filename, mime_type, byte_size, sha256_hex, uploaded: true
  }));
}

function attachment(filename) {
  const fallback = filename.replace(/[^a-z0-9_. -]/gi, '_');
  const unicode = encodeURIComponent(filename).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
  return 'attachment; filename="' + fallback + "\"; filename*=UTF-8''" + unicode;
}

async function artifact(request, db, id, storageKey) {
  const metadata = verifyMetadata(await db.rpc('artifact_read', { target_artifact: id }), id);
  if (request.method === 'PUT') return uploadBytes(request, db, metadata, storageKey);
  if (!metadata.uploaded) fail(404, 'workflow_artifact_pending');
  const bytes = await retainedBytes(db, metadata);
  return new Response(bytes.stream(), {
    headers: {
      ...privateHeaders, 'content-type': metadata.mime_type, 'content-length': String(bytes.size),
      'content-disposition': attachment(metadata.filename), 'referrer-policy': 'no-referrer'
    }
  });
}

const escaped = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = value => String(value ?? '–').replace(/[&<>"']/g, c => escaped[c]);
const list = value => Array.isArray(value) ? value : [];
const yesNo = value => ({ true: 'ตรงเวลา', false: 'เกินกำหนด' }[String(value)] ?? '–');
const projectStatuses = { draft: 'แบบร่าง', active: 'กำลังดำเนินการ', closed: 'ปิดโครงการแล้ว' };
const reportDateTime = new Intl.DateTimeFormat('th-TH', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Bangkok'
});
const timeLabels = {
  available_at: 'เริ่มได้จริง', submitted_at: 'ส่งงานจริง', handoff_at: 'ส่งต่อจริง', started_at: 'เริ่มโครงการจริง',
  delivered_at: 'ส่งมอบจริง', closed_at: 'เวลาปิด', opened_at: 'เวลาเปิด', created_at: 'เวลาที่บันทึก',
  requested_at: 'เวลาที่ขอ', decided_at: 'เวลาพิจารณา', approved_at: 'เวลาอนุมัติ'
};

function reportTime(value) {
  if (typeof value !== 'string' || /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? reportDateTime.format(parsed) : null;
}

function detailTimestamps(detail) {
  const timestamps = [];
  const pending = [detail];
  while (pending.length) {
    for (const [field, value] of Object.entries(pending.pop())) {
      // The authored schedule is rendered separately from event timestamps.
      if (field === 'baseline') continue;
      if (value && typeof value === 'object') pending.push(value);
      if (field.endsWith('_at') && typeof value === 'string') {
        timestamps.push([timeLabels[field] ?? field, reportTime(value)]);
      }
    }
  }
  return timestamps;
}

function reportTable(headers, rows) {
  const heading = headers.map(value => '<th scope="col">' + esc(value) + '</th>').join('');
  return '<table><thead><tr>' + heading + '</tr></thead><tbody>' + rows.join('') + '</tbody></table>';
}

const reportRow = values => '<tr>' + values.map(value => '<td>' + esc(value) + '</td>').join('') + '</tr>';

function renderReport(project, origin) {
  const { id, title, status, config, baseline, plan, runtime, metrics } = project;
  const stages = list(plan?.stages ?? config?.stages);
  const originals = new Map(list(baseline?.stages).map(stage => [stage.id, stage]));
  const states = new Map(list(runtime?.stages).map(stage => [stage.id, stage]));
  const timings = new Map(list(metrics?.stages).map(stage => [stage.stage_id, stage]));
  const people = new Map(list(project.people).map(person => [person.user_id, person.full_name || person.username]));
  const person = id => id ? people.get(id) ?? id : null;
  const stageName = id => stages.find(stage => stage.id === id)?.title ?? id;
  // A saved report first opens the app so the private download can use a same-site session.
  const evidence = (stageId, submission, ids = submission?.artifact_ids) => {
    const stage = asUuid(stageId);
    const revision = asUuid(submission?.id);
    if (!stage || !revision) return '–';
    const retained = new Set(list(submission.artifact_ids).map(asUuid).filter(Boolean));
    const reviewArtifact = asUuid(submission.review_artifact_id);
    return list(ids).map(asUuid).filter(artifact => artifact && retained.has(artifact)).map(artifact => {
      const review = artifact === reviewArtifact;
      const query = review
        ? new URLSearchParams({ project: id, stage, submission: revision, artifact })
        : new URLSearchParams({ project: id, artifact });
      const path = review ? '/review.html' : '/workflows.html';
      const label = review ? 'เปิด Review วิดีโอ · ' + artifact : artifact;
      return '<a href="' + esc(origin + path + '?' + query) + '">' + esc(label) + '</a>';
    }).join('<br>') || '–';
  };
  const schedule = stages.map(stage => {
    const original = originals.get(stage.id);
    const timing = timings.get(stage.id);
    return reportRow([stage.title, person(stage.assignee_id), original?.work_due, original?.review_due,
      plan && stage.work_due, plan && stage.review_due,
      reportTime(timing?.available_at), reportTime(timing?.submitted_at), reportTime(timing?.handoff_at),
      yesNo(timing?.baseline_on_time), yesNo(timing?.approved_on_time)]);
  });
  const stageMetrics = stages.map(stage => {
    const timing = timings.get(stage.id);
    const rounds = list(states.get(stage.id)?.rounds);
    // Omit elapsed time on pending rounds so re-export depends only on persisted timestamps.
    const reviewSeconds = rounds.some(round => !round.closed_at)
      ? rounds.filter(round => round.closed_at).reduce((seconds, round) =>
        seconds + (Date.parse(round.closed_at) - Date.parse(round.opened_at)) / 1000, 0)
      : timing?.review_seconds;
    return reportRow([stage.title, yesNo(timing?.first_submission_on_time), yesNo(timing?.accepted_on_time),
      reviewSeconds, timing?.upstream_wait_seconds, timing?.rework_rounds]);
  });
  const revisions = stages.flatMap(stage => {
    const state = states.get(stage.id);
    return list(state?.submissions).map(submission => {
      const summary = [
        stage.title, submission.revision, submission.id, person(submission.submitted_by), reportTime(submission.submitted_at),
        submission.baseline_due_on, submission.due_on, yesNo(submission.baseline_on_time), yesNo(submission.approved_on_time),
        submission.id === state.approved_revision_id ? 'อนุมัติแล้ว' : '–', submission.link
      ].map(value => '<td>' + esc(value) + '</td>').join('');
      const text = typeof submission.body === 'string' && submission.body.length
        ? '<tr class="revision-body"><th scope="row">ข้อความที่ส่ง</th><td colspan="11">' + esc(submission.body) + '</td></tr>'
        : '';
      return '<tr>' + summary + '<td>' + evidence(stage.id, submission) + '</td></tr>' + text;
    });
  });
  const extensions = list(runtime?.extensions).map(extension => reportRow([
    extension.id, stageName(extension.stage_id), person(extension.requester_id), reportTime(extension.requested_at),
    extension.baseline_due_on, extension.current_due_on, extension.proposed_due_on, extension.reason, extension.status,
    person(extension.decision_by), reportTime(extension.decided_at), extension.decision_reason
  ]));
  const history = [...list(project.history)].sort((first, second) => first.seq - second.seq).map(event => {
    const data = event.detail ?? {};
    const submission = list(states.get(data.stage_id)?.submissions).find(item => item.id === data.revision_id);
    const reason = data.reason ?? data.decision_reason;
    const changes = list(data.changes).map(change => change.stage_id
      ? [stageName(change.stage_id), change.old_work_due, change.new_work_due, change.old_review_due, change.new_review_due]
      : ['วันส่งมอบ', change.old_delivery_on, change.new_delivery_on]
    );
    if (data.old_delivery_on && data.new_delivery_on && data.old_delivery_on !== data.new_delivery_on) {
      changes.push(['วันส่งมอบ', data.old_delivery_on, data.new_delivery_on]);
    }
    const references = [
      ['ขั้นตอน', stageName(data.stage_id)], ['ขั้นตอนถัดไป', stageName(data.next_stage_id)],
      ['ผู้รับมอบหมาย', person(data.assignee_id)], ['ผู้ตรวจเดิม', person(data.old_reviewer_id)],
      ['ผู้ตรวจแทน', person(data.substitute_id)], ['กำหนดส่ง', data.due_on], ['วันที่เสนอ', data.proposed_due_on],
      ['คำขอ', data.extension_id], ['รอบตรวจ', data.round_id], ['ฉบับส่งงาน', data.revision_id],
      ...detailTimestamps(data)
    ].filter(([, value]) => value != null).map(([label, value]) => esc(label) + ' ' + esc(value)).join('<br>');
    return '<tr>' + [event.seq, reportTime(event.created_at), event.actor_name || event.actor_id, event.type, reason]
      .map(value => '<td>' + esc(value) + '</td>').join('') + '<td>' + (references || '–') +
      (changes.length ? reportTable(['ขั้นตอน', 'ส่งงานเดิม', 'ส่งงานใหม่', 'ตรวจเดิม', 'ตรวจใหม่'], changes.map(reportRow)) : '') +
      '</td><td>' + evidence(data.stage_id, submission, list(data.artifact_ids)) + '</td></tr>';
  });
  const counts = [
    ['คำขอเลื่อนกำหนดที่รอพิจารณา', metrics?.extension_pending],
    ['คำขอเลื่อนกำหนดที่อนุมัติ', metrics?.extension_approved],
    ['คำขอเลื่อนกำหนดที่ปฏิเสธ', metrics?.extension_rejected],
    ['คำขอเลื่อนกำหนดที่สิ้นสุด', metrics?.extension_superseded],
    ['กำหนดที่เปลี่ยนหลังอนุมัติ', metrics?.approved_date_changes],
    ['รอบแก้ไขงาน', metrics?.rework_rounds],
    ['การเปลี่ยนผู้ตรวจ', metrics?.reviewer_replacements]
  ];
  return '<!doctype html><html lang="th"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1"><title>' + esc(title) + '</title>' +
    '<style>body{font:15px/1.55 system-ui,sans-serif;color:#202630;margin:2rem}h1,h2{line-height:1.2}' +
    'dt{font-weight:700}dd{margin:0 0 .5rem}table{width:100%;border-collapse:collapse;margin:0 0 1.2rem}' +
    'td,th{padding:.35rem .45rem;text-align:left;vertical-align:top;border:1px solid #c4cad1;overflow-wrap:anywhere;white-space:pre-wrap}' +
    'th{background:#eef2f5}a{color:#174e83}@page{size:A4 landscape;margin:11mm}' +
    '@media print{body{margin:0;font-size:9pt}thead{display:table-header-group}' +
    'tr{break-inside:avoid}.revision-body{break-inside:auto}h2{break-after:avoid}}</style></head><body><main><h1>' + esc(title) + '</h1><dl>' +
    [['รหัสโครงการ', id], ['สถานะ', projectStatuses[status]], ['ผู้วางแผน', person(project.planner_id)], ['เขตเวลา', config?.timezone],
      ['เวลาตัดรอบ', config?.cutoff], ['วันเริ่มตามแผนเดิม', baseline?.starts_on], ['วันส่งมอบตามแผนเดิม', baseline?.delivery_on],
      ['วันเริ่มตามแผนล่าสุด', plan?.starts_on], ['วันส่งมอบตามแผนล่าสุด', plan?.delivery_on],
      ['วันเริ่มจริง', reportTime(project.started_at)], ['ส่งมอบจริง', reportTime(project.delivered_at)],
      ['ปิดโครงการ', reportTime(project.closed_at)],
      ['รุ่นข้อมูล', project.version], ['รุ่นกำหนดการ', project.schedule_version]]
      .map(([label, value]) => '<dt>' + esc(label) + '</dt><dd>' + esc(value) + '</dd>').join('') +
    '</dl><h2>แผนเดิม แผนล่าสุด และเวลาจริง</h2>' + reportTable(
      ['ขั้นตอน', 'ผู้รับมอบหมาย', 'ส่งงานเดิม', 'ตรวจเดิม', 'ส่งงานล่าสุด', 'ตรวจล่าสุด', 'เริ่มได้จริง', 'ส่งล่าสุดจริง',
        'อนุมัติและส่งต่อ', 'เทียบแผนเดิม', 'เทียบแผนขณะส่ง'], schedule) +
    '<h2>สรุปผลโครงการ</h2>' + reportTable(['รายการ', 'จำนวน'], counts.map(reportRow)) +
    reportTable(['ขั้นตอน', 'ส่งครั้งแรก', 'ฉบับที่อนุมัติ', 'เวลาตรวจที่จบแล้ว (วินาที)', 'รอขั้นก่อนหน้า (วินาที)', 'รอบแก้ไข'], stageMetrics) +
    '<h2>หลักฐานและฉบับส่งงาน</h2>' + reportTable(
      ['ขั้นตอน', 'ฉบับ', 'รหัสฉบับ', 'ผู้ส่ง', 'ส่งจริง', 'กำหนดเดิม', 'กำหนดขณะส่ง', 'เทียบกำหนดเดิม',
        'เทียบกำหนดขณะส่ง', 'ผล', 'ลิงก์อ้างอิง', 'หลักฐานคงเก็บ'], revisions) +
    '<h2>คำขอเลื่อนกำหนด</h2>' + reportTable(
      ['รหัส', 'ขั้นตอน', 'ผู้ขอ', 'เวลาที่ขอ', 'กำหนดเดิม', 'กำหนดขณะขอ', 'วันที่เสนอ', 'เหตุผล', 'สถานะ', 'ผู้พิจารณา',
        'เวลาพิจารณา', 'เหตุผลการพิจารณา'], extensions) +
    '<h2>ประวัติโครงการ</h2>' + reportTable(
      ['ลำดับ', 'เวลาที่บันทึก', 'ผู้ดำเนินการ', 'เหตุการณ์', 'เหตุผล / อุปสรรค', 'รายละเอียด', 'หลักฐาน'], history
    ) + '</main></body></html>';
}

async function projectApi(request, db, url, segments, env) {
  const [rawId, route, ...rest] = segments;
  const id = asUuid(rawId);
  if (!id || rest.length || (route && !['commands', 'report', 'stage-draft', 'final-parallel-launch','final-parallel-check','final-parallel-resolve'].includes(route))) fail(404, 'not_found');
  if (route === 'final-parallel-launch') {
    if (request.method !== 'POST') fail(404,'not_found');
    const context=await db.rpc('context');
    if(!finalParallelLaunchEnabled(env,context)) fail(404,'not_found');
    const input=await inputJson(request), request_id=asUuid(input.request_id), expected_actor_id=asUuid(input.expected_actor_id);
    if(!object(input.configuration) || input.configuration.workflow_kind!=='planner_parallel_v1' || !request_id || !expected_actor_id) fail(400,'workflow_invalid');
    requireReviewCapability(env,input.configuration);
    if(context?.can_create!==true || asUuid(context?.profile?.user_id)!==expected_actor_id) fail(403,'workflow_forbidden');
    const result=await db.rpc('command',{target_project:id,expected_version:0,action:'launch_parallel',
      payload:{config:input.configuration,expected_actor_id},request_id});
    if(result?.outcome==='rejected') {
      if(result.reason!=='validation' || result.sealed!==true || result.request_id!==request_id || result.project_id!==id) fail(502,'workflow_invalid_response');
      return json({outcome:'rejected',reason:'validation',sealed:true,request_id,project_id:id});
    }
    return json(verifyMutation(result,1,id));
  }
  if (route === 'final-parallel-check') {
    if(request.method!=='POST') fail(404,'not_found');
    const context=await db.rpc('context');
    if(!finalParallelLaunchEnabled(env,context)) fail(404,'not_found');
    const input=await inputJson(request),expected_actor_id=asUuid(input.expected_actor_id);
    if(!expected_actor_id) fail(400,'workflow_invalid');
    if(asUuid(context?.profile?.user_id)!==expected_actor_id) fail(403,'workflow_forbidden');
    const detail=await db.rpc('detail',{target_project:id});
    if(detail?.id!==id || typeof detail.status!=='string') fail(502,'workflow_invalid_response');
    return json({id:detail.id,status:detail.status});
  }
  if (route === 'final-parallel-resolve') {
    if(request.method!=='POST') fail(404,'not_found');
    const context=await db.rpc('context');
    if(!finalParallelLaunchEnabled(env,context)) fail(404,'not_found');
    const input=await inputJson(request), expected_actor_id=asUuid(input.expected_actor_id), request_id=asUuid(input.request_id);
    if(!expected_actor_id || !request_id || Object.keys(input).sort().join(',')!=='expected_actor_id,request_id') fail(400,'workflow_invalid');
    if(context?.can_create!==true || asUuid(context?.profile?.user_id)!==expected_actor_id) fail(403,'workflow_forbidden');
    const result=await db.rpc('command',{target_project:id,expected_version:0,action:'resolve_parallel',payload:{expected_actor_id},request_id});
    if(!['sealed','committed'].includes(result?.outcome) || result.request_id!==request_id || result.project_id!==id) fail(502,'workflow_invalid_response');
    return json({outcome:result.outcome,request_id,project_id:id});
  }
  if (route === 'stage-draft' && ['GET','POST'].includes(request.method)) {
    const stage = asUuid(url.searchParams.get('stage'));
    if (!stage) fail(400, 'workflow_invalid');
    const scope = {target_project:id,target_stage:stage};
    if (request.method === 'GET') return json(await db.rpc('stage_draft_read',scope));
    const input=await inputJson(request);
    if (!version(input.version) || typeof input.body!=='string' || new TextEncoder().encode(input.body).length>48000)
      fail(400,'workflow_invalid');
    return json(await db.rpc('stage_draft_save',{...scope,expected_version:input.version,draft_body:input.body}));
  }
  if (request.method === 'POST' && route === 'commands') {
    const input = await inputJson(request);
    if(input.payload?.config?.workflow_kind==='planner_parallel_v1') fail(400,'workflow_invalid');
    requireReviewCapability(env, input.payload);
    const request_id = asUuid(input.request_id);
    if (!version(input.version) || !actions.has(input.action) || !object(input.payload) || !request_id) {
      fail(400, 'workflow_invalid');
    }
    if (input.action === 'submit' && input.payload.review_artifact_id !== undefined) {
      const reviewArtifact = asUuid(input.payload.review_artifact_id);
      if (!reviewArtifact || !Array.isArray(input.payload.artifact_ids) || !input.payload.artifact_ids.includes(reviewArtifact)) {
        fail(400, 'workflow_invalid');
      }
    }
    const result = await db.rpc('command', {
      target_project: id, expected_version: input.version, action: input.action, payload: input.payload, request_id
    });
    return json(verifyMutation(result, input.version, id));
  }
  if (request.method === 'GET' && (route === undefined || route === 'report')) {
    const detail = await db.rpc('detail', { target_project: id });
    if (detail.id !== id) fail(502, 'workflow_invalid_response');
    if (route !== 'report') return json(detail);
    if (detail.capabilities?.report === false) fail(403, 'workflow_forbidden');
    return new Response(renderReport(detail, url.origin), {
      headers: {
        ...privateHeaders, 'content-type': 'text/html; charset=utf-8', 'content-disposition': attachment('workflow-' + id + '.html'),
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
        'referrer-policy': 'no-referrer'
      }
    });
  }
  fail(404, 'not_found');
}

export async function workflowApi(request, env, url, token) {
  if (env.APP_ENV !== 'UAT' && !(env.APP_ENV === 'PROD' && env.APP_MODULES === 'planner' && env.WORKFLOWS_ENABLED === 'true')) {
    return workflowErrorResponse(404, 'not_found');
  }
  const path = url.pathname.slice(prefix.length);
  const method = request.method;
  try {
    const db = broker(env, token);
    if (path === '' && method === 'GET') {
      const after = url.searchParams.get('after');
      const limit = url.searchParams.get('limit');
      const after_project = asUuid(after);
      const page_size = Number(limit);
      if ((after !== null && !after_project) ||
          (limit !== null && (!/^[1-9]\d?$/.test(limit) || page_size > 50))) {
        fail(400, 'workflow_invalid');
      }
      return json(await db.rpc('list', {
        ...(after_project ? { after_project } : {}),
        ...(limit !== null ? { page_size } : {})
      }));
    }
    if (path === '/kpi' && method === 'GET') {
      const start = url.searchParams.get('start');
      const end = url.searchParams.get('end');
      const project = url.searchParams.get('project');
      const actor = url.searchParams.get('actor');
      const role = url.searchParams.get('role');
      const isoDay = value => {
        if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value ?? '')) return false;
        const stamp = new Date(value);
        return Number.isFinite(+stamp) && stamp.toISOString().startsWith(value + 'T');
      };
      if (!isoDay(start) || !isoDay(end) || (project !== null && !asUuid(project))
          || (actor !== null && !asUuid(actor)) || (role !== null && !['contributor','reviewer','planner'].includes(role))) {
        fail(400, 'workflow_invalid');
      }
      return json(await db.rpc('kpi', { starts_on: start, ends_on: end,
        project_filter: asUuid(project), actor_filter: asUuid(actor), role_filter: role }));
    }
    if (path === '/context' && method === 'GET') {
      const context=await db.rpc('context');
      if(finalParallelLaunchEnabled(env,context) && context?.can_create===true) return json({...context,final_parallel_launch:true});
      const {final_parallel_launch:ignored,...safe}=context;
      return json(safe);
    }
    if (path === '/preview' && method === 'POST') {
      const { config } = await inputJson(request);
      if (!object(config)) fail(400, 'workflow_invalid');
      if(config.workflow_kind==='planner_parallel_v1') {
        const context=await db.rpc('context');
        if(!finalParallelLaunchEnabled(env,context) || context?.can_create!==true) fail(400,'workflow_invalid');
      }
      requireReviewCapability(env, config);
      return json(await db.rpc('preview', { configuration: config }));
    }
    if (path === '/settings' && method === 'PUT') {
      const input = await inputJson(request);
      const request_id = asUuid(input.request_id);
      if (!version(input.version) || !object(input.config) || !request_id) fail(400, 'workflow_invalid');
      const result = await db.rpc('settings_save', { expected_version: input.version, configuration: input.config, request_id });
      return json(verifyMutation(result, input.version));
    }
    if (path === '/templates' && method === 'GET') {
      const result = await db.rpc('templates');
      if (!Array.isArray(result.templates)) fail(502, 'workflow_invalid_response');
      return json(result);
    }
    const templateRoute = path.match(/^\/templates\/([^/]+)(\/apply)?$/);
    if (templateRoute) {
      const target_template = asUuid(templateRoute[1]);
      if (!target_template) fail(404, 'not_found');
      if (templateRoute[2] && method === 'POST') {
        const input = await inputJson(request);
        if (!Number.isInteger(input.release) || input.release < 1 || input.release > 1000 || !object(input.bindings))
          fail(400, 'workflow_invalid');
        return json(await db.rpc('template_apply', { target_template, target_release: input.release, bindings: input.bindings }));
      }
      if (!templateRoute[2] && method === 'PUT') {
        const input = await inputJson(request);
        requireReviewCapability(env, input.config);
        const request_id = asUuid(input.request_id);
        if (!version(input.version) || !['save', 'publish', 'archive'].includes(input.action) || !object(input.config) || !request_id)
          fail(400, 'workflow_invalid');
        return json(await db.rpc('template_write', {
          target_template, expected_version: input.version, operation: input.action, configuration: input.config, request_id
        }));
      }
      fail(404, 'not_found');
    }
    if (path === '/artifacts' && method === 'POST') return await reserveArtifact(request, db);
    const segments = path.slice(1).split('/');
    if (segments.length === 2 && segments[0] === 'artifacts' && ['GET', 'PUT'].includes(method)) {
      const id = asUuid(segments[1]);
      if (!id) fail(404, 'not_found');
      return await artifact(request, db, id, env.SETUP_WORKER_KEY);
    }
    return await projectApi(request, db, url, segments, env);
  } catch (error) {
    if (error instanceof WorkflowError) return workflowErrorResponse(error.status, error.message, error.details);
    return workflowErrorResponse(502, 'workflow_unavailable');
  }
}
