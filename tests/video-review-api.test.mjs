import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../worker.mjs';
import { signAgentMessage, verifyAgentMessage, verifyMediaTicket } from '../review-media-protocol.mjs';

const origin = 'https://uat.example.test';
const project = '10000000-0000-4000-8000-000000000001';
const stage = '10000000-0000-4000-8000-000000000002';
const artifact = '10000000-0000-4000-8000-000000000003';
const scope = '10000000-0000-4000-8000-000000000004';
const submission = '10000000-0000-4000-8000-000000000005';
const round = '10000000-0000-4000-8000-000000000006';
const slot = '10000000-0000-4000-8000-000000000007';
const requestId = '10000000-0000-4000-8000-000000000008';
const commitId = '10000000-0000-4000-8000-000000000009';
const comment = '10000000-0000-4000-8000-000000000010';
const attachment = '10000000-0000-4000-8000-000000000011';
const sha256 = 'a'.repeat(64);
const token = 'synthetic.jwt.token';
const env = {
  APP_ENV: 'UAT',
  APP_MODULES: 'planner',
  SUPABASE_URL: 'https://db.example.test',
  SUPABASE_PUBLISHABLE_KEY: 'publishable-test',
  SETUP_WORKER_KEY: 'b'.repeat(64),
  REVIEW_MEDIA_TICKET_KEY: 'ticket-secret-'.repeat(6),
  REVIEW_AGENT_MESSAGE_KEY: 'agent-secret-'.repeat(6),
  REVIEW_MEDIA_AGENT_ORIGIN: 'https://media.uat.example.test:9443',
};
const baseHeaders = { origin, cookie: '__Host-hamhang_session=' + token };
const scopeSnapshot = {
  scope: {
    id: scope,
    project_id: project,
    stage_id: stage,
    submission_id: submission,
    round_id: round,
    artifact_id: artifact,
    revision_number: 2,
    status: 'pending',
    version: 3,
    event_cursor: 8,
    media: {
      id: artifact,
      project_id: project,
      stage_id: stage,
      owner_id: project,
      filename: 'draft-v2.mp4',
      mime_type: 'video/mp4',
      byte_size: 4096,
      sha256_hex: sha256,
      storage_kind: 'lan',
      media_state: 'committed',
      uploaded: true,
    },
  },
  capabilities: { create_root: true, reply: true, react: true, complete_root: true, decide: true, download: true },
  roots: [],
  has_more_roots: false,
  next_root_after: null,
  unread_count: 0,
  read_cursor: 8,
  decision: { slot_id: slot, project_version: 11, blocking_count: 0 },
};

function request(path, method = 'GET', body, overrides = {}, headers = baseHeaders) {
  return worker.fetch(new Request(origin + path, {
    method,
    headers,
    body: body === undefined ? undefined : typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body),
  }), { ...env, ...overrides }, { waitUntil() {} });
}

function mock(t, handlers) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    const url = new URL(input);
    const name = url.pathname.split('/').at(-1);
    const isRpc = url.pathname.startsWith('/rest/v1/rpc/');
    const body = isRpc && typeof options.body === 'string' ? JSON.parse(options.body) : options.body;
    calls.push({ path: url.pathname, name, body, options });
    const handler = handlers[isRpc ? name : url.pathname];
    assert.notEqual(handler, undefined, 'unexpected upstream ' + url.pathname);
    const value = typeof handler === 'function' ? await handler(body, options, calls) : handler;
    return value instanceof Response ? value : Response.json(value);
  });
  return calls;
}

test('review routes require the existing session, origin and separate Production capability', async t => {
  const calls = mock(t, { uat_review_resolve: scopeSnapshot });
  assert.equal((await request('/api/review/resolve?project=' + project + '&submission=' + submission)).status, 200);
  assert.equal((await request('/api/review/resolve?project=' + project + '&submission=' + submission, 'GET', undefined, {}, {})).status, 401);
  assert.equal((await request('/api/review/scopes/' + scope + '/mutations', 'POST', {
    version: 3, operation: 'root', request_id: requestId, payload: { id: comment },
  }, {}, { ...baseHeaders, origin: 'https://other.example.test' })).status, 403);
  for (const path of ['/api/review/resolve?project=' + project + '&submission=' + submission, '/review.html', '/review.js', '/review.css']) {
    assert.equal((await request(path, 'GET', undefined, { APP_ENV: 'PROD' }, {})).status, 404, path);
  }
  assert.equal(calls.length, 1);
  assert.equal((await request('/api/review/resolve?project=' + project + '&submission=' + submission, 'GET', undefined, {
    APP_ENV: 'PROD', WORKFLOWS_ENABLED: 'true', REVIEW_ENABLED: 'true'
  })).status, 200);
  assert.equal(calls.length, 2);
});

test('snapshot, delta, hydration and mutations map bounded input to actor-scoped RPCs', async t => {
  const mutation = { scope_version: 4, event_cursor: 9, result: { comment: { id: comment } } };
  const calls = mock(t, {
    uat_review_snapshot: scopeSnapshot,
    uat_review_delta: { events: [], has_more: false, next_cursor: 8, scope_version: 3, event_cursor: 8 },
    uat_review_hydrate: { comments: [{ id: comment }], scope_version: 3, event_cursor: 8 },
    uat_review_mutate: mutation,
  });
  assert.equal((await request('/api/review/scopes/' + scope + '?after=4&limit=25&replies=3')).status, 200);
  assert.equal((await request('/api/review/scopes/' + scope + '/delta?after=8&limit=200')).status, 200);
  assert.equal((await request('/api/review/scopes/' + scope + '/hydrate', 'POST', { ids: [comment] })).status, 200);
  const response = await request('/api/review/scopes/' + scope + '/mutations', 'POST', {
    version: 3,
    operation: 'root',
    request_id: requestId,
    payload: { id: comment, body: 'แก้เฟรมนี้', frame_ms: 1000, frame_index: 30, blocking: true },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), mutation);
  assert.deepEqual(calls.map(call => [call.name, call.body]), [
    ['uat_review_snapshot', { target_scope: scope, root_after: 4, root_limit: 25, reply_limit: 3 }],
    ['uat_review_delta', { target_scope: scope, after_cursor: 8, page_size: 200 }],
    ['uat_review_hydrate', { target_scope: scope, ids: [comment] }],
    ['uat_review_mutate', {
      target_scope: scope,
      expected_version: 3,
      operation: 'root',
      payload: { id: comment, body: 'แก้เฟรมนี้', frame_ms: 1000, frame_index: 30, blocking: true },
      mutation_request_id: requestId,
    }],
  ]);
  assert(calls.every(call => call.options.headers.authorization === 'Bearer ' + token));
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('malformed pagination, identities, operations and oversized JSON fail before a database call', async t => {
  const calls = mock(t, {});
  for (const path of [
    '/api/review/scopes/not-a-uuid',
    '/api/review/scopes/' + scope + '?limit=201',
    '/api/review/scopes/' + scope + '?after=-1',
    '/api/review/scopes/' + scope + '/delta?limit=0',
    '/api/review/resolve?project=' + project + '&submission=bad',
  ]) assert.equal((await request(path)).status, 400, path);
  assert.equal((await request('/api/review/scopes/' + scope + '/hydrate', 'POST', { ids: [] })).status, 400);
  assert.equal((await request('/api/review/scopes/' + scope + '/mutations', 'POST', {
    version: 3, operation: 'sql', request_id: requestId, payload: {},
  })).status, 400);
  assert.equal((await request('/api/review/scopes/' + scope + '/mutations', 'POST', 'x'.repeat(70_000))).status, 413);
  assert.equal(calls.length, 0);
});

test('LAN reservation returns a short-lived upload ticket without routing MP4 bytes through the Worker', async t => {
  const metadata = {
    id: artifact,
    project_id: project,
    stage_id: stage,
    owner_id: project,
    path: 'lan/' + project + '/' + artifact,
    filename: 'draft-v2.mp4',
    mime_type: 'video/mp4',
    byte_size: 4096,
    sha256_hex: null,
    storage_kind: 'lan',
    media_state: 'reserved',
    uploaded: false,
    can_upload: true,
  };
  const calls = mock(t, { uat_review_media_reserve: metadata });
  const response = await request('/api/review/media/reservations', 'POST', {
    project_id: project,
    stage_id: stage,
    id: artifact,
    filename: metadata.filename,
    byte_size: metadata.byte_size,
  });
  assert.equal(response.status, 201);
  const result = await response.json();
  assert.equal(result.agent_origin, env.REVIEW_MEDIA_AGENT_ORIGIN);
  assert.equal(result.artifact.media_state, 'reserved');
  const claims = await verifyMediaTicket(env, result.ticket, { action: 'upload', artifact_id: artifact });
  assert.equal(claims.max_bytes, 4096);
  assert.equal(claims.scope_id, null);
  assert.equal(claims.sha256, null);
  assert.deepEqual(calls.map(call => [call.name, call.body]), [[
    'uat_review_media_reserve',
    { target_project: project, target_stage: stage, artifact_id: artifact, filename: metadata.filename, byte_size: 4096, sha256_hex: null },
  ]]);
});

test('retrying the same LAN reservation returns authoritative committed state without issuing another upload ticket', async t => {
  const metadata = {
    id: artifact, project_id: project, stage_id: stage, owner_id: project,
    path: 'lan/' + project + '/' + artifact, filename: 'draft-v2.mp4', mime_type: 'video/mp4',
    byte_size: 4096, sha256_hex: sha256, storage_kind: 'lan', media_state: 'committed', uploaded: true,
  };
  mock(t, { uat_review_media_reserve: metadata });
  const response = await request('/api/review/media/reservations', 'POST', {
    project_id: project, stage_id: stage, id: artifact, filename: metadata.filename, byte_size: metadata.byte_size,
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.committed, true);
  assert.equal(result.artifact.sha256_hex, sha256);
  assert.equal(result.ticket, undefined);
});

test('an asynchronously expired reservation returns a terminal state without minting another upload ticket', async t => {
  const metadata = {
    id: artifact, project_id: project, stage_id: stage, owner_id: project,
    path: 'lan/' + project + '/' + artifact, filename: 'draft-v2.mp4', mime_type: 'video/mp4',
    byte_size: 4096, sha256_hex: sha256, storage_kind: 'lan', media_state: 'expired', uploaded: false,
  };
  mock(t, { uat_review_media_reserve: metadata });
  const response = await request('/api/review/media/reservations', 'POST', {
    project_id: project, stage_id: stage, id: artifact, filename: metadata.filename, byte_size: metadata.byte_size,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { artifact: metadata, expired: true });
});

test('stream, poster and download tickets are minted only from the authoritative scoped snapshot', async t => {
  const calls = mock(t, { uat_review_snapshot: scopeSnapshot });
  for (const action of ['stream', 'poster', 'download']) {
    const response = await request('/api/review/scopes/' + scope + '/media-ticket', 'POST', { action });
    assert.equal(response.status, 200);
    const result = await response.json();
    const claims = await verifyMediaTicket(env, result.ticket, { action, scope_id: scope, artifact_id: artifact });
    assert.equal(claims.submission_id, submission);
    assert.equal(claims.round_id, round);
    assert.equal(result.agent_origin, env.REVIEW_MEDIA_AGENT_ORIGIN);
  }
  assert(calls.every(call => call.name === 'uat_review_snapshot'));
});

test('workflow decisions derive stage and round from the scope instead of trusting browser scope fields', async t => {
  const result = { id: project, version: 12 };
  const calls = mock(t, { uat_review_snapshot: scopeSnapshot, uat_workflow_command: result });
  const response = await request('/api/review/scopes/' + scope + '/decision', 'POST', {
    project_version: 11,
    slot_id: slot,
    decision: 'approve',
    reason: '',
    request_id: requestId,
    stage_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), result);
  assert.deepEqual(calls.at(-1).body, {
    target_project: project,
    expected_version: 11,
    action: 'decide',
    payload: { stage_id: stage, round_id: round, slot_id: slot, decision: 'approve', reason: '' },
    request_id: requestId,
  });
});

test('return decisions require a scope-owned root and keep the audit reference separate from the reason', async t => {
  const result = { id: project, version: 12 };
  const calls = mock(t, { uat_review_snapshot: scopeSnapshot, uat_review_hydrate: { comments: [{ id: comment }] }, uat_workflow_command: result });
  const missing = await request('/api/review/scopes/' + scope + '/decision', 'POST', {
    decision: 'return', reason: 'แก้ตามคอมเมนต์', request_id: requestId,
  });
  assert.equal(missing.status, 400);
  assert.equal(calls.length, 0);
  const response = await request('/api/review/scopes/' + scope + '/decision', 'POST', {
    decision: 'return', reason: 'แก้ตามคอมเมนต์', root_id: comment, request_id: requestId,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(calls.map(call => call.name), ['uat_review_snapshot', 'uat_review_hydrate', 'uat_workflow_command']);
  assert.equal(calls.at(-1).body.payload.slot_id, slot);
  assert.equal(calls.at(-1).body.payload.reason, 'แก้ตามคอมเมนต์');
  assert.deepEqual(calls.at(-1).body.payload.review_thread_ids, [comment]);
});

test('review resolution requires both canonical hints to match the authorized submission scope', async t => {
  const calls = mock(t, { uat_review_resolve: scopeSnapshot });
  const path = '/api/review/resolve?project=' + project + '&submission=' + submission;
  assert.equal((await request(path + '&stage=' + stage + '&artifact=' + artifact)).status, 200);
  assert.equal((await request(path + '&stage=' + stage)).status, 400);
  assert.equal((await request(path + '&stage=' + round + '&artifact=' + artifact)).status, 404);
  assert.equal((await request(path + '&stage=' + stage + '&artifact=' + round)).status, 404);
  assert.equal(calls.length, 3);
});

test('planner Fields updates are bounded, versioned, idempotent and announced to realtime listeners', async t => {
  const updated = { scope_version: 4, event_cursor: 9, result: { fields: { campaign: 'Holiday', channel: 'TikTok' } } };
  const calls = mock(t, { uat_review_fields_update: updated });
  const response = await request('/api/review/scopes/' + scope + '/fields', 'POST', {
    version: 3, fields: updated.result.fields, request_id: requestId,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), updated);
  assert.deepEqual(calls[0].body, { target_scope: scope, expected_version: 3, fields: updated.result.fields, mutation_request_id: requestId });
  assert.equal((await request('/api/review/scopes/' + scope + '/fields', 'POST', {
    version: 3, fields: { unsafe: { nested: true } }, request_id: requestId,
  })).status, 400);
});

test('comment attachment reservation is scope-bound and exposes only a same-origin upload URL', async t => {
  const metadata = {
    id: attachment,
    scope_id: scope,
    comment_id: comment,
    owner_id: project,
    path: scope + '/' + attachment,
    filename: 'reference.png',
    mime_type: 'image/png',
    byte_size: 128,
    sha256_hex: sha256,
    state: 'reserved',
  };
  const calls = mock(t, { uat_review_attachment_reserve: metadata });
  const response = await request('/api/review/scopes/' + scope + '/comments/' + comment + '/attachments', 'POST', {
    id: attachment,
    filename: metadata.filename,
    mime_type: metadata.mime_type,
    byte_size: metadata.byte_size,
    sha256_hex: sha256,
  });
  assert.equal(response.status, 201);
  const result = await response.json();
  assert.equal(result.upload_url, '/api/review/attachments/' + attachment);
  assert.equal(JSON.stringify(result).includes('service_role'), false);
  assert.deepEqual(calls[0].body, {
    target_scope: scope,
    target_comment: comment,
    attachment_id: attachment,
    filename: metadata.filename,
    mime_type: 'image/png',
    byte_size: 128,
    sha256_hex: sha256,
  });
});

test('a committed matching attachment reservation is an idempotent completed retry', async t => {
  const metadata = {
    id: attachment, scope_id: scope, comment_id: comment, owner_id: project,
    path: scope + '/' + attachment, filename: 'reference.png', mime_type: 'image/png',
    byte_size: 128, sha256_hex: sha256, state: 'committed',
  };
  mock(t, { uat_review_attachment_reserve: metadata });
  const response = await request('/api/review/scopes/' + scope + '/comments/' + comment + '/attachments', 'POST', {
    id: attachment, filename: metadata.filename, mime_type: metadata.mime_type, byte_size: metadata.byte_size, sha256_hex: sha256,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { attachment: metadata, committed: true });
});

test('attachment upload retries attest retained private bytes before completion and scoped download', async t => {
  const bytes = new TextEncoder().encode('review attachment bytes');
  const attachmentDigest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), value => value.toString(16).padStart(2, '0')).join('');
  const metadata = {
    id: attachment,
    scope_id: scope,
    comment_id: comment,
    owner_id: project,
    path: scope + '/' + attachment,
    filename: 'reference.txt',
    mime_type: 'text/plain',
    byte_size: bytes.byteLength,
    sha256_hex: attachmentDigest,
    state: 'reserved',
  };
  const uploadPath = '/storage/v1/object/uat-review-attachments/' + metadata.path;
  const readPath = '/storage/v1/object/authenticated/uat-review-attachments/' + metadata.path;
  const replies = {
    uat_review_attachment_read: metadata,
    uat_review_attachment_complete: { ...metadata, state: 'committed' },
    [uploadPath]: new Response(null, { status: 409 }),
    [readPath]: () => new Response(bytes, { headers: { 'content-type': 'text/plain' } }),
  };
  const calls = mock(t, replies);
  let response = await request('/api/review/attachments/' + attachment, 'PUT', bytes, {}, { ...baseHeaders, 'content-type': 'text/plain' });
  assert.equal(response.status, 200);
  assert.deepEqual(calls.map(call => call.path), [
    '/rest/v1/rpc/uat_review_attachment_read', uploadPath, readPath, '/rest/v1/rpc/uat_review_attachment_complete',
  ]);
  replies.uat_review_attachment_read = { ...metadata, state: 'committed' };
  calls.length = 0;
  response = await request('/api/review/attachments/' + attachment, 'PUT', bytes, {}, { ...baseHeaders, 'content-type': 'text/plain' });
  assert.equal(response.status, 200);
  assert.deepEqual(calls.map(call => call.path), ['/rest/v1/rpc/uat_review_attachment_read', readPath]);
  calls.length = 0;
  response = await request('/api/review/attachments/' + attachment);
  assert.equal(response.status, 200);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
  assert.match(response.headers.get('content-disposition'), /attachment/);
});

test('attachment completion stops when a retained retry has different bytes or MIME', async t => {
  const bytes = new TextEncoder().encode('review attachment bytes');
  const attachmentDigest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), value => value.toString(16).padStart(2, '0')).join('');
  const metadata = {
    id: attachment, scope_id: scope, comment_id: comment, owner_id: project,
    path: scope + '/' + attachment, filename: 'reference.txt', mime_type: 'text/plain',
    byte_size: bytes.byteLength, sha256_hex: attachmentDigest, state: 'reserved',
  };
  const uploadPath = '/storage/v1/object/uat-review-attachments/' + metadata.path;
  const readPath = '/storage/v1/object/authenticated/uat-review-attachments/' + metadata.path;
  const calls = mock(t, {
    uat_review_attachment_read: metadata,
    [uploadPath]: new Response(null, { status: 409 }),
    [readPath]: new Response(new Uint8Array(bytes.byteLength), { headers: { 'content-type': 'application/pdf' } }),
  });
  const response = await request('/api/review/attachments/' + attachment, 'PUT', bytes, {}, { ...baseHeaders, 'content-type': 'text/plain' });
  assert.equal(response.status, 409);
  assert.equal(calls.some(call => call.name === 'uat_review_attachment_complete'), false);
});

test('Agent commit callbacks accept only a signed bounded envelope and replay byte-identical signed acknowledgements', async t => {
  const now = Math.floor(Date.now() / 1000);
  const body = {
    kind: 'media_inspection',
    artifact_id: artifact,
    commit_id: commitId,
    sha256,
    byte_size: 4096,
    probe: { container: 'mp4', video_codec: 'h264', audio_codec: 'aac', width: 1080, height: 1920, fps_num: 30, fps_den: 1, constant_frame_rate: true, duration_ms: 12_000 },
    issued_at: now,
    expires_at: now + 300,
  };
  const envelope = await signAgentMessage(env, body);
  const committed = { id: artifact, media_state: 'committed', media_commit_id: commitId, media_committed_at: '2026-11-28T04:00:00Z' };
  const calls = mock(t, { uat_review_media_commit: committed });
  const post = () => request('/api/internal/review-media/commit', 'POST', envelope, {}, {});
  const first = await post();
  const firstText = await first.text();
  const second = await post();
  const secondText = await second.text();
  assert.equal(first.status, 200);
  assert.equal(firstText, secondText);
  const acknowledgement = JSON.parse(firstText).acknowledgement;
  const ackBody = await verifyAgentMessage(env, acknowledgement, { now });
  assert.deepEqual(ackBody, {
    kind: 'media_commit_ack',
    state: 'committed',
    artifact_id: artifact,
    commit_id: commitId,
    committed_at: committed.media_committed_at,
  });
  assert.equal(calls.length, 2);
  assert(calls.every(call => call.options.headers.authorization === 'Bearer ' + env.SUPABASE_PUBLISHABLE_KEY));
  assert(calls.every(call => call.options.headers['x-review-media-key'] === env.SETUP_WORKER_KEY));

  const tampered = { ...envelope, signature: envelope.signature.slice(1) };
  assert.equal((await request('/api/internal/review-media/commit', 'POST', tampered, {}, {})).status, 401);
  assert.equal(calls.length, 2);
});

test('expired signed Agent callbacks atomically confirm cloud state before granting deletion authority', async t => {
  const now = Math.floor(Date.now() / 1000);
  const envelope = await signAgentMessage(env, {
    kind: 'media_inspection', artifact_id: artifact, commit_id: commitId, sha256, byte_size: 1, probe: {},
    issued_at: now - 120, expires_at: now - 1,
  });
  const calls = mock(t, { uat_review_media_expire: { id: artifact, media_state: 'expired', media_commit_id: commitId } });
  const response = await request('/api/internal/review-media/commit', 'POST', envelope, {}, {});
  assert.equal(response.status, 200);
  const acknowledgement = (await response.json()).acknowledgement;
  assert.equal((await verifyAgentMessage(env, acknowledgement, { now })).state, 'expired');
  assert.deepEqual(calls.map(call => call.name), ['uat_review_media_expire']);

  const committed = { id: artifact, media_state: 'committed', media_commit_id: commitId, media_committed_at: '2026-11-28T04:00:00Z' };
  calls.length = 0;
  globalThis.fetch.mock.mockImplementationOnce(async () => Response.json(committed));
  const retry = await request('/api/internal/review-media/commit', 'POST', envelope, {}, {});
  const retriedAck = await verifyAgentMessage(env, (await retry.json()).acknowledgement, { now });
  assert.equal(retriedAck.state, 'committed');
  assert.equal(retriedAck.committed_at, committed.media_committed_at);
});

test('oversized upstream snapshots fail closed before entering Worker memory without exposing private details', async t => {
  mock(t, { uat_review_snapshot: () => Response.json({ scope: scopeSnapshot.scope, private: 'x'.repeat(4 * 1024 * 1024) }) });
  const response = await request('/api/review/scopes/' + scope);
  assert.equal(response.status, 502);
  const body = await response.text();
  assert.match(body, /review_invalid_response/);
  assert.doesNotMatch(body, /xxxxx/);
});
