import {
  MediaProtocolError,
  signAgentMessage,
  signMediaTicket,
  verifyAgentMessage,
} from './review-media-protocol.mjs';
import { notifyReviewCommitted } from './sync-notifications.mjs';

const prefix = '/api/review';
const internalCommitPath = '/api/internal/review-media/commit';
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const digestPattern = /^[a-f0-9]{64}$/;
const browserJsonLimit = 64 * 1024;
const agentJsonLimit = 96 * 1024;
const responseLimit = 4 * 1024 * 1024;
const errorLimit = 64 * 1024;
const mediaLimit = 2 * 1024 * 1024 * 1024;
const attachmentLimit = 20 * 1024 * 1024;
const attachmentBucket = 'uat-review-attachments';
const privateHeaders = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
const mutationOperations = new Set(['root', 'reply', 'edit', 'delete', 'complete', 'reopen', 'react', 'cursor']);
const attachmentTypes = new Set(['text/plain', 'application/pdf', 'image/jpeg', 'image/png', 'image/webp']);

const messages = {
  review_invalid: 'กรุณาตรวจสอบข้อมูลรีวิว',
  review_forbidden: 'บัญชีนี้ไม่มีสิทธิ์ในรีวิวนี้',
  review_not_found: 'ไม่พบรีวิวหรือไฟล์นี้',
  review_conflict: 'ข้อมูลรีวิวเปลี่ยนแล้ว กรุณาโหลดข้อมูลล่าสุด',
  review_unavailable: 'ระบบรีวิวไม่พร้อมใช้งาน กรุณาลองใหม่',
  review_invalid_response: 'ระบบยังยืนยันข้อมูลรีวิวไม่ได้ กรุณาลองใหม่',
  media_not_configured: 'ยังไม่ได้เชื่อมต่อ LAN Media Agent',
  media_callback_invalid: 'Media Agent callback ไม่ถูกต้อง',
  body_too_large: 'ข้อมูลหรือไฟล์มีขนาดเกินกำหนด',
};

export class ReviewError extends Error {
  constructor(status, code, details = []) {
    super(code);
    this.status = status;
    this.details = details;
  }
}

function fail(status, code, details) {
  throw new ReviewError(status, code, details);
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const uuid = value => typeof value === 'string' && uuidPattern.test(value) ? value.toLowerCase() : null;
const canonicalUuid = value => typeof value === 'string' && uuid(value) === value;
const integer = (value, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= minimum && value <= maximum;

function json(value, status = 200) {
  return Response.json(value, { status, headers: privateHeaders });
}

export function reviewErrorResponse(status, code, details = []) {
  return json({ error: code, message: messages[code] ?? messages.review_unavailable, ...(details.length ? { details } : {}) }, status);
}

export const isReviewApi = pathname => pathname === prefix || pathname.startsWith(prefix + '/') || pathname === internalCommitPath;

export function isReviewAsset(pathname) {
  try { pathname = decodeURIComponent(pathname); } catch { return false; }
  return /^\/+review(?:[./-]|$)/.test(pathname);
}

async function boundedBody(message, limit, sizeError = new ReviewError(413, 'body_too_large')) {
  const declared = message.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit)) throw sizeError;
  if (!message.body) return new Uint8Array();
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
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.byteLength; }
  return output;
}

async function inputJson(request, limit = browserJsonLimit) {
  const bytes = await boundedBody(request, limit);
  let value;
  try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch { fail(400, 'review_invalid'); }
  if (!object(value)) fail(400, 'review_invalid');
  return value;
}

function sqlDetails(value) {
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch { return []; } }
  if (!Array.isArray(value)) return [];
  return value.slice(0, 50).filter(item => object(item) && typeof item.field === 'string' && typeof item.message === 'string')
    .map(item => ({ field: item.field.slice(0, 100), message: item.message.slice(0, 300) }));
}

function rpcError(response, problem) {
  const code = problem?.code;
  if (response.status === 401 || code === 'PGRST301' || code === 'PT401') fail(401, 'sign_in_required');
  if (response.status === 403 || code === '42501' || code === 'PT403') fail(403, 'review_forbidden');
  if (response.status === 404 || code === 'PT404') fail(404, 'review_not_found');
  if (response.status === 409 || ['PT409', '40001', '23505'].includes(code)) fail(409, 'review_conflict');
  if (['22023', '22P02', 'PT400'].includes(code)) fail(400, 'review_invalid', sqlDetails(problem?.details));
  fail(502, 'review_unavailable');
}

function database(env, actorToken) {
  if (!env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY) fail(503, 'review_unavailable');
  const authorization = 'Bearer ' + (actorToken || env.SUPABASE_PUBLISHABLE_KEY);
  const call = async (path, options = {}, timeout = 20_000) => fetch(new URL(path, env.SUPABASE_URL), {
    ...options,
    headers: { apikey: env.SUPABASE_PUBLISHABLE_KEY, ...(actorToken || env.PL_CENTRAL_REVIEW !== true ? {authorization} : {}), ...options.headers },
    redirect: 'manual',
    signal: AbortSignal.timeout(timeout),
  });
  return {
    call,
    async rpc(name, payload = {}, { workflow = false, headers = {} } = {}) {
      const lab = env.APP_ENV === 'UAT' && env.PL_CENTRAL_REVIEW === true;
      const response = await call('/rest/v1/rpc/' + (lab ? 'hhc_pl_lab_' : '') + (workflow ? 'uat_workflow_' : 'uat_review_') + name, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(payload),
      });
      const bytes = await boundedBody(response, response.ok ? responseLimit : errorLimit, new ReviewError(502, 'review_invalid_response'));
      let result;
      try { result = JSON.parse(new TextDecoder().decode(bytes)); } catch { result = null; }
      if (!response.ok) rpcError(response, result);
      if (!object(result)) fail(502, 'review_invalid_response');
      return result;
    },
  };
}

function mediaAgentOrigin(env) {
  let origin;
  try { origin = new URL(env.REVIEW_MEDIA_AGENT_ORIGIN); } catch { fail(503, 'media_not_configured'); }
  if (origin.protocol !== 'https:' || origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password) {
    fail(503, 'media_not_configured');
  }
  return origin.origin;
}

function validateScope(value, expectedScope) {
  const scope = value?.scope;
  const media = scope?.media;
  if (!object(value) || !object(scope) || scope.id !== expectedScope ||
      !canonicalUuid(scope.project_id) || !canonicalUuid(scope.stage_id) || !canonicalUuid(scope.submission_id) ||
      !canonicalUuid(scope.round_id) || !canonicalUuid(scope.artifact_id) || !integer(scope.revision_number, 1) ||
      !integer(scope.version) || !integer(scope.event_cursor) || !object(media) || media.id !== scope.artifact_id ||
      media.storage_kind !== 'lan' || media.mime_type !== 'video/mp4' || !integer(media.byte_size, 1, mediaLimit) ||
      !digestPattern.test(media.sha256_hex ?? '')) fail(502, 'review_invalid_response');
  return value;
}

function parseQueryInteger(params, name, fallback, minimum, maximum) {
  const raw = params.get(name);
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw)) fail(400, 'review_invalid');
  const value = Number(raw);
  if (!integer(value, minimum, maximum)) fail(400, 'review_invalid');
  return value;
}

async function snapshot(db, scopeId, url) {
  const root_after = parseQueryInteger(url.searchParams, 'after', 0, 0);
  const root_limit = parseQueryInteger(url.searchParams, 'limit', 25, 1, 200);
  const reply_limit = parseQueryInteger(url.searchParams, 'replies', 3, 0, 100);
  return validateScope(await db.rpc('snapshot', { target_scope: scopeId, root_after, root_limit, reply_limit }), scopeId);
}

function reservation(value, input) {
  if (!object(value) || value.id !== input.artifact_id || value.project_id !== input.target_project || value.stage_id !== input.target_stage ||
      value.filename !== input.filename || value.mime_type !== 'video/mp4' || value.byte_size !== input.byte_size ||
      value.storage_kind !== 'lan' || !['reserved', 'committed', 'expired'].includes(value.media_state) ||
      (value.media_state === 'reserved' && (value.sha256_hex !== null || value.uploaded !== false)) ||
      (value.media_state === 'committed' && (!digestPattern.test(value.sha256_hex ?? '') || value.uploaded !== true)) ||
      (value.media_state === 'expired' && (!digestPattern.test(value.sha256_hex ?? '') || value.uploaded !== false))) {
    fail(502, 'review_invalid_response');
  }
  return value;
}

async function mediaReservation(request, env, db) {
  const input = await inputJson(request);
  const target_project = uuid(input.project_id);
  const target_stage = uuid(input.stage_id);
  const artifact_id = uuid(input.id);
  if (!target_project || !target_stage || !artifact_id || typeof input.filename !== 'string' || !/^[^\\/\p{Cc}\p{Cs}]{1,255}\.mp4$/iu.test(input.filename) ||
      !integer(input.byte_size, 1, mediaLimit) || input.sha256_hex !== undefined) fail(400, 'review_invalid');
  const args = { target_project, target_stage, artifact_id, filename: input.filename, byte_size: input.byte_size, sha256_hex: null };
  const artifact = reservation(await db.rpc('media_reserve', args), args);
  if (artifact.media_state === 'committed') return json({ artifact, committed: true });
  if (artifact.media_state === 'expired') return json({ artifact, expired: true });
  const now = Math.floor(Date.now() / 1000);
  const ticket = await signMediaTicket(env, {
    artifact_id,
    project_id: target_project,
    stage_id: target_stage,
    scope_id: null,
    submission_id: null,
    round_id: null,
    revision_number: null,
    action: 'upload',
    nonce: crypto.randomUUID(),
    max_bytes: artifact.byte_size,
    sha256: null,
    exp: now + 10 * 60,
  }, { now });
  return json({ artifact, agent_origin: mediaAgentOrigin(env), ticket }, 201);
}

async function mediaTicket(request, env, db, scopeId) {
  const { action } = await inputJson(request);
  if (!['stream', 'poster', 'download'].includes(action)) fail(400, 'review_invalid');
  const state = validateScope(await db.rpc('snapshot', { target_scope: scopeId, root_after: 0, root_limit: 1, reply_limit: 0 }), scopeId);
  if (state.scope.media.media_state !== 'committed' || state.scope.media.uploaded !== true || state.capabilities?.download !== true) {
    fail(403, 'review_forbidden');
  }
  const { scope, } = state;
  const now = Math.floor(Date.now() / 1000);
  const ticket = await signMediaTicket(env, {
    artifact_id: scope.artifact_id,
    project_id: scope.project_id,
    stage_id: scope.stage_id,
    scope_id: scope.id,
    submission_id: scope.submission_id,
    round_id: scope.round_id,
    revision_number: scope.revision_number,
    action,
    nonce: crypto.randomUUID(),
    max_bytes: scope.media.byte_size,
    sha256: scope.media.sha256_hex,
    exp: now + 5 * 60,
  }, { now });
  return json({ agent_origin: mediaAgentOrigin(env), ticket, artifact_id: scope.artifact_id, filename: scope.media.filename });
}

async function decision(request, db, scopeId) {
  const input = await inputJson(request);
  const request_id = uuid(input.request_id);
  const rootId = input.decision === 'return' ? uuid(input.root_id) : null;
  if (!request_id || !['approve', 'return'].includes(input.decision) ||
      typeof input.reason !== 'string' || input.reason.length > 8000) fail(400, 'review_invalid');
  if (input.decision === 'return' && (!rootId || !input.reason.trim())) fail(400, 'review_invalid');
  const state = validateScope(await db.rpc('snapshot', { target_scope: scopeId, root_after: 0, root_limit: 1, reply_limit: 0 }), scopeId);
  if (state.capabilities?.decide !== true || !object(state.decision) || !uuid(state.decision.slot_id) || !integer(state.decision.project_version)) fail(403, 'review_forbidden');
  if (rootId) {
    const hydrated = await db.rpc('hydrate', { target_scope: scopeId, ids: [rootId] });
    if (!Array.isArray(hydrated?.comments) || hydrated.comments.length !== 1 || hydrated.comments[0]?.id !== rootId ||
        hydrated.comments[0]?.parent_id || hydrated.comments[0]?.deleted_at) fail(400, 'review_invalid');
  }
  return json(await db.rpc('command', {
    target_project: state.scope.project_id,
    expected_version: state.decision.project_version,
    action: 'decide',
    payload: { stage_id: state.scope.stage_id, round_id: state.scope.round_id, slot_id: state.decision.slot_id,
      decision: input.decision, reason: input.reason.trim(), ...(rootId ? { review_thread_ids: [rootId] } : {}) },
    request_id,
  }, { workflow: true }));
}

async function updateFields(request, db, scopeId, env, ctx) {
  const input = await inputJson(request);
  const requestId = uuid(input.request_id);
  if (!integer(input.version) || !object(input.fields) || !requestId || Object.keys(input.fields).length > 50) fail(400, 'review_invalid');
  for (const [key, value] of Object.entries(input.fields)) {
    if (!key || key.length > 80 || (value !== null && (typeof value !== 'string' || value.length > 1000))) fail(400, 'review_invalid');
  }
  const result = await db.rpc('fields_update', { target_scope: scopeId, expected_version: input.version,
    fields: input.fields, mutation_request_id: requestId });
  if (!integer(result.scope_version) || result.scope_version <= input.version || !integer(result.event_cursor) || !object(result.result?.fields)) fail(502, 'review_invalid_response');
  await notifyReviewCommitted(env, ctx, scopeId, result.event_cursor, result.scope_version);
  return json(result);
}

async function attachmentReservation(request, db, scopeId, commentId) {
  const input = await inputJson(request);
  const attachment_id = uuid(input.id);
  if (!attachment_id || typeof input.filename !== 'string' || input.filename.length < 1 || input.filename.length > 255 ||
      /[\\/\p{Cc}\p{Cs}]/u.test(input.filename) || !attachmentTypes.has(input.mime_type) ||
      !integer(input.byte_size, 1, attachmentLimit) || !digestPattern.test(input.sha256_hex ?? '')) fail(400, 'review_invalid');
  const args = {
    target_scope: scopeId,
    target_comment: commentId,
    attachment_id,
    filename: input.filename,
    mime_type: input.mime_type,
    byte_size: input.byte_size,
    sha256_hex: input.sha256_hex,
  };
  const value = await db.rpc('attachment_reserve', args);
  if (value.id !== attachment_id || value.scope_id !== scopeId || value.comment_id !== commentId || value.path !== scopeId + '/' + attachment_id ||
      value.filename !== input.filename || value.mime_type !== input.mime_type || value.byte_size !== input.byte_size ||
      value.sha256_hex !== input.sha256_hex || !['reserved', 'committed'].includes(value.state)) fail(502, 'review_invalid_response');
  if (value.state === 'committed') return json({ attachment: value, committed: true });
  return json({ attachment: value, upload_url: prefix + '/attachments/' + attachment_id, committed: false }, 201);
}

async function sha256(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

function attachmentDisposition(filename) {
  const fallback = filename.replace(/[^a-z0-9_. -]/gi, '_');
  const unicode = encodeURIComponent(filename).replace(/['()*]/g, character => '%' + character.charCodeAt(0).toString(16));
  return 'attachment; filename="' + fallback + "\"; filename*=UTF-8''" + unicode;
}

function validateAttachment(value, id) {
  if (!object(value) || value.id !== id || !canonicalUuid(value.scope_id) || !canonicalUuid(value.comment_id) ||
      value.path !== value.scope_id + '/' + id || !attachmentTypes.has(value.mime_type) ||
      !integer(value.byte_size, 1, attachmentLimit) || !digestPattern.test(value.sha256_hex ?? '') ||
      !['reserved', 'committed'].includes(value.state)) fail(502, 'review_invalid_response');
  return value;
}

async function attachmentBytes(request, env, db, id) {
  const metadata = validateAttachment(await db.rpc('attachment_read', { target_attachment: id }), id);
  const storagePath = '/storage/v1/object/' + (request.method === 'GET' ? 'authenticated/' : '') + attachmentBucket + '/' + metadata.path;
  if (request.method === 'PUT') {
    if (request.headers.get('content-type')?.split(';', 1)[0].toLowerCase() !== metadata.mime_type) fail(400, 'review_invalid');
    const bytes = await boundedBody(request, metadata.byte_size);
    if (bytes.byteLength !== metadata.byte_size || await sha256(bytes) !== metadata.sha256_hex) fail(400, 'review_invalid');
    if (metadata.state === 'reserved') {
      const stored = await db.call(storagePath, { method: 'POST', headers: { 'content-type': metadata.mime_type, 'x-upsert': 'false' }, body: bytes });
      if (!stored.ok && stored.status !== 409) { await stored.body?.cancel(); fail(502, 'review_unavailable'); }
      await stored.body?.cancel();
    }
    const retained = await db.call('/storage/v1/object/authenticated/' + attachmentBucket + '/' + metadata.path);
    if (!retained.ok) { await retained.body?.cancel(); fail(retained.status === 404 ? 409 : 502, retained.status === 404 ? 'review_conflict' : 'review_unavailable'); }
    const retainedType = retained.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (retainedType !== metadata.mime_type) { await retained.body?.cancel(); fail(409, 'review_conflict'); }
    const retainedBytes = await boundedBody(retained, metadata.byte_size, new ReviewError(409, 'review_conflict'));
    if (retainedBytes.byteLength !== metadata.byte_size || await sha256(retainedBytes) !== metadata.sha256_hex) fail(409, 'review_conflict');
    if (metadata.state === 'committed') return json(metadata);
    const complete = validateAttachment(await db.rpc('attachment_complete', {
      target_attachment: id, verified_sha256_hex: metadata.sha256_hex, verified_byte_size: metadata.byte_size,
    }, { headers: { 'x-review-media-key': env.SETUP_WORKER_KEY } }), id);
    if (complete.state !== 'committed') fail(502, 'review_invalid_response');
    return json(complete);
  }
  if (metadata.state !== 'committed') fail(404, 'review_not_found');
  const stored = await db.call(storagePath);
  if (!stored.ok) { await stored.body?.cancel(); fail(stored.status === 404 ? 404 : 502, stored.status === 404 ? 'review_not_found' : 'review_unavailable'); }
  const bytes = await boundedBody(stored, metadata.byte_size, new ReviewError(409, 'review_conflict'));
  if (bytes.byteLength !== metadata.byte_size || await sha256(bytes) !== metadata.sha256_hex) fail(409, 'review_conflict');
  return new Response(bytes, { headers: { ...privateHeaders, 'content-type': metadata.mime_type, 'content-length': String(bytes.byteLength),
    'content-disposition': attachmentDisposition(metadata.filename), 'referrer-policy': 'no-referrer' } });
}

function validAgentCommit(body) {
  return object(body) && body.kind === 'media_inspection' && canonicalUuid(body.artifact_id) && canonicalUuid(body.commit_id) &&
    digestPattern.test(body.sha256 ?? '') && integer(body.byte_size, 1, mediaLimit) && object(body.probe) &&
    integer(body.issued_at) && integer(body.expires_at) && body.expires_at >= body.issued_at;
}

async function internalCommit(request, env) {
  let envelope;
  try { envelope = await inputJson(request, agentJsonLimit); } catch (error) {
    if (error instanceof ReviewError) throw error;
    fail(401, 'media_callback_invalid');
  }
  let body;
  try { body = await verifyAgentMessage(env, envelope, { allowExpired: true }); }
  catch (error) {
    if (error instanceof MediaProtocolError) fail(401, 'media_callback_invalid');
    throw error;
  }
  if (!validAgentCommit(body)) fail(400, 'media_callback_invalid');
  const now = Math.floor(Date.now() / 1000);
  if (now > body.expires_at) {
    const state = await database(env, null).rpc('media_expire', {
      target_artifact: body.artifact_id, commit_id: body.commit_id,
      verified_sha256_hex: body.sha256, verified_byte_size: body.byte_size,
    }, { headers: { 'x-review-media-key': env.SETUP_WORKER_KEY } });
    if (state.id !== body.artifact_id || state.media_commit_id !== body.commit_id || !['committed', 'expired'].includes(state.media_state)) {
      fail(502, 'review_invalid_response');
    }
    const committed = state.media_state === 'committed';
    return json({ acknowledgement: await signAgentMessage(env, {
      kind: 'media_commit_ack', state: committed ? 'committed' : 'expired', artifact_id: body.artifact_id, commit_id: body.commit_id,
      ...(committed ? { committed_at: state.media_committed_at } : {}),
    }) });
  }
  const committed = await database(env, null).rpc('media_commit', {
    target_artifact: body.artifact_id,
    commit_id: body.commit_id,
    verified_sha256_hex: body.sha256,
    verified_byte_size: body.byte_size,
    probe: body.probe,
  }, { headers: { 'x-review-media-key': env.SETUP_WORKER_KEY } });
  if (committed.id !== body.artifact_id || committed.media_state !== 'committed' || committed.media_commit_id !== body.commit_id ||
      typeof committed.media_committed_at !== 'string') fail(502, 'review_invalid_response');
  return json({ acknowledgement: await signAgentMessage(env, {
    kind: 'media_commit_ack', state: 'committed', artifact_id: body.artifact_id, commit_id: body.commit_id,
    committed_at: committed.media_committed_at,
  }) });
}

export async function reviewApi(request, env, url, actorToken, ctx) {
  if (env.APP_ENV !== 'UAT' && !(env.APP_ENV === 'PROD' && env.APP_MODULES === 'planner' &&
      env.WORKFLOWS_ENABLED === 'true' && env.REVIEW_ENABLED === 'true')) {
    return reviewErrorResponse(404, 'review_not_found');
  }
  try {
    if (url.pathname === internalCommitPath) {
      if (request.method !== 'POST') fail(404, 'review_not_found');
      return await internalCommit(request, env);
    }
    const db = database(env, actorToken);
    const method = request.method;
    const path = url.pathname.slice(prefix.length);
    if (path === '/resolve' && method === 'GET') {
      const params = url.searchParams;
      const target_project = uuid(params.get('project'));
      const target_submission = uuid(params.get('submission'));
      const stage = uuid(params.get('stage'));
      const artifact = uuid(params.get('artifact'));
      if (!target_project || !target_submission ||
          ['project', 'submission', 'stage', 'artifact'].some(key => params.getAll(key).length > 1) ||
          ((params.has('stage') || params.has('artifact')) && (!stage || !artifact))) fail(400, 'review_invalid');
      const result = await db.rpc('resolve', { target_project, target_submission });
      const state = validateScope(result, result?.scope?.id);
      if (state.scope.project_id !== target_project || state.scope.submission_id !== target_submission ||
          (stage && (state.scope.stage_id !== stage || state.scope.artifact_id !== artifact))) fail(404, 'review_not_found');
      return json(state);
    }
    if (path === '/media/reservations' && method === 'POST') return await mediaReservation(request, env, db);
    const attachmentMatch = /^\/attachments\/([^/]+)$/.exec(path);
    if (attachmentMatch && ['GET', 'PUT'].includes(method)) {
      const id = uuid(attachmentMatch[1]);
      if (!id) fail(400, 'review_invalid');
      return await attachmentBytes(request, env, db, id);
    }
    const match = /^\/scopes\/([^/]+)(?:\/(delta|hydrate|mutations|media-ticket|decision|fields))?$/.exec(path);
    if (match) {
      const scopeId = uuid(match[1]);
      if (!scopeId) fail(400, 'review_invalid');
      const action = match[2];
      if (!action && method === 'GET') return json(await snapshot(db, scopeId, url));
      if (action === 'delta' && method === 'GET') {
        const after_cursor = parseQueryInteger(url.searchParams, 'after', 0, 0);
        const page_size = parseQueryInteger(url.searchParams, 'limit', 100, 1, 200);
        return json(await db.rpc('delta', { target_scope: scopeId, after_cursor, page_size }));
      }
      if (action === 'hydrate' && method === 'POST') {
        const { ids } = await inputJson(request);
        if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100 || new Set(ids).size !== ids.length || ids.some(id => !canonicalUuid(id))) fail(400, 'review_invalid');
        return json(await db.rpc('hydrate', { target_scope: scopeId, ids }));
      }
      if (action === 'mutations' && method === 'POST') {
        const input = await inputJson(request);
        const requestId = uuid(input.request_id);
        if (!integer(input.version) || !mutationOperations.has(input.operation) || !object(input.payload) || !requestId) fail(400, 'review_invalid');
        const result = await db.rpc('mutate', { target_scope: scopeId, expected_version: input.version, operation: input.operation,
          payload: input.payload, mutation_request_id: requestId });
        if (!integer(result.scope_version) || result.scope_version < input.version || !integer(result.event_cursor) || !object(result.result)) fail(502, 'review_invalid_response');
        await notifyReviewCommitted(env, ctx, scopeId, result.event_cursor, result.scope_version);
        return json(result);
      }
      if (action === 'media-ticket' && method === 'POST') return await mediaTicket(request, env, db, scopeId);
      if (action === 'decision' && method === 'POST') return await decision(request, db, scopeId);
      if (action === 'fields' && method === 'POST') return await updateFields(request, db, scopeId, env, ctx);
    }
    const attachmentReserve = /^\/scopes\/([^/]+)\/comments\/([^/]+)\/attachments$/.exec(path);
    if (attachmentReserve && method === 'POST') {
      const scopeId = uuid(attachmentReserve[1]);
      const commentId = uuid(attachmentReserve[2]);
      if (!scopeId || !commentId) fail(400, 'review_invalid');
      return await attachmentReservation(request, db, scopeId, commentId);
    }
    fail(404, 'review_not_found');
  } catch (error) {
    if (error instanceof ReviewError) return reviewErrorResponse(error.status, error.message, error.details);
    if (error instanceof MediaProtocolError) return reviewErrorResponse(503, 'media_not_configured');
    return reviewErrorResponse(502, 'review_unavailable');
  }
}
