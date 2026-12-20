import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../worker.mjs';
import {syncHub} from '../sync-notifications.mjs';

const origin = 'https://uat.example.test';
const actor = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const sessionId = '33333333-3333-4333-8333-333333333333';
const reviewScope = '44444444-4444-4444-8444-444444444444';
const reviewProject = '55555555-5555-4555-8555-555555555555';
const reviewStage = '66666666-6666-4666-8666-666666666666';
const reviewSubmission = '77777777-7777-4777-8777-777777777777';
const reviewRound = '88888888-8888-4888-8888-888888888888';
const reviewArtifact = '99999999-9999-4999-8999-999999999999';
const jwt = claims => 'header.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature';
const token = jwt({ sub: actor, session_id: sessionId, exp: Math.floor(Date.now() / 1000) + 3600 });

function setup(t) {
  const sent = [], rooms = [], upstream = [];
  let fail = false, notificationFails = false, profileId = actor;
  const hub = {
    fetch(request) { sent.push({ connect: Object.fromEntries(request.headers) }); return new Response('connected', { status: 202 }); },
    invalidate(value) { sent.push({ invalidate: value }); if (notificationFails) throw new Error('offline'); },
    disconnect(value) { sent.push({ disconnect: value }); if (notificationFails) throw new Error('offline'); },
    invalidateReview(value) { sent.push({ invalidateReview: value }); if (notificationFails) throw new Error('offline'); },
  };
  const env = { APP_ENV: 'UAT', APP_MODULES: 'planner', SUPABASE_URL: 'https://project.example.test',
    SUPABASE_PUBLISHABLE_KEY: 'public', REVIEW_MEDIA_TICKET_KEY: 'ticket-secret-'.repeat(6),
    REVIEW_AGENT_MESSAGE_KEY: 'agent-secret-'.repeat(6), REVIEW_MEDIA_AGENT_ORIGIN: 'https://media.example.test',
    PLANNER_SYNC: { getByName(name) { rooms.push(name); return hub; } } };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const name = url.pathname.split('/').at(-1);
    upstream.push({ name, token: init.headers.authorization, body: init.body && JSON.parse(init.body) });
    if (fail) return Response.json({ message: 'forbidden' }, { status: 401 });
    if (name === 'uat_review_snapshot') return Response.json({ scope: { id: reviewScope, project_id: reviewProject,
      stage_id: reviewStage, submission_id: reviewSubmission, round_id: reviewRound, artifact_id: reviewArtifact,
      revision_number: 1, version: 2, event_cursor: 7, media: { id: reviewArtifact, storage_kind: 'lan', mime_type: 'video/mp4',
        byte_size: 10, sha256_hex: 'a'.repeat(64), media_state: 'committed', uploaded: true } },
      capabilities: { download: true }, roots: [] });
    if (name === 'uat_review_mutate') return Response.json({ scope_version: 3, event_cursor: 8, result: { comment: { id: other } } });
    return Response.json({ user_id: profileId, version: 2 });
  });
  const send = (path, method = 'GET', body, extraHeaders = {}) => worker.fetch(new Request(origin + path, {
    method, headers: { origin, cookie: '__Host-hamhang_session=' + token, ...extraHeaders },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env);
  return { send, env, sent, rooms, upstream, fail: value => fail = value,
    notificationFails: value => notificationFails = value, profileId: value => profileId = value };
}

test('sync upgrade requires exact origin, live profile and matching verified identity', async t => {
  const s = setup(t);
  assert.equal((await s.send('/api/sync', 'GET', undefined, { upgrade: 'websocket', origin: 'https://evil.example' })).status, 403);
  assert.equal((await s.send('/api/sync', 'GET', undefined, { upgrade: 'websocket', origin: '' })).status, 403);
  assert.equal((await s.send('/api/sync', 'GET', undefined, { upgrade: 'websocket', cookie: '' })).status, 401);
  assert.equal(s.sent.length, 0);
  assert.equal((await s.send('/api/sync')).status, 426);
  s.fail(true);
  assert.equal((await s.send('/api/sync', 'GET', undefined, { upgrade: 'websocket' })).status, 401);
  s.fail(false); s.profileId(other);
  assert.equal((await s.send('/api/sync', 'GET', undefined, { upgrade: 'websocket' })).status, 401);
  assert.equal(s.sent.length, 0);
  s.profileId(actor);
  assert.equal((await s.send('/api/sync?room=PROD&user=' + other, 'GET', undefined, { upgrade: 'websocket', 'x-sync-user': other })).status, 202);
  assert.equal(s.sent[0].connect['x-sync-user'], actor);
  assert.equal(s.sent[0].connect['x-sync-session'], sessionId);
  assert.equal(s.sent[0].connect.cookie, undefined);
  assert.equal(s.sent[0].connect.authorization, undefined);
  assert.deepEqual(s.rooms, ['hamhang:UAT:project.example.test']);
});

test('review sync upgrade authorizes one exact scope and forwards only verified attachment metadata', async t => {
  const s = setup(t);
  assert.equal((await s.send('/api/sync?area=review&scope=not-a-uuid', 'GET', undefined, { upgrade: 'websocket' })).status, 400);
  assert.equal((await s.send('/api/sync?area=review&scope=' + reviewScope, 'GET', undefined, { upgrade: 'websocket' })).status, 202);
  const connect = s.sent.at(-1).connect;
  assert.equal(connect['x-sync-area'], 'review');
  assert.equal(connect['x-sync-scope'], reviewScope);
  assert.equal(connect['x-sync-user'], actor);
  assert.equal(connect.cookie, undefined);
  assert.deepEqual(s.upstream.slice(-2).map(call => call.name), ['uat_profile', 'uat_review_snapshot']);
  s.fail(true);
  assert.equal((await s.send('/api/sync?area=review&scope=' + reviewScope, 'GET', undefined, { upgrade: 'websocket' })).status, 401);
});

test('committed review mutations invalidate only their authorized scope with a compact cursor', async t => {
  const s = setup(t);
  const response = await s.send('/api/review/scopes/' + reviewScope + '/mutations', 'POST', {
    version: 2,
    operation: 'root',
    request_id: sessionId,
    payload: { id: other, body: 'private body', frame_ms: 0, frame_index: 0, blocking: true },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(s.sent, [{ invalidateReview: { scopeId: reviewScope, cursor: 8, version: 3 } }]);
  assert.equal(JSON.stringify(s.sent).includes('private body'), false);
});

test('only committed planner writes broadcast, and delivery failure cannot fail a saved write', async t => {
  const s = setup(t);
  const body = { version: 1, tab: 'w', changes: { w: [{ id: 'sample', n: 'private title' }] } };
  assert.equal((await s.send('/api/planner', 'PUT', body)).status, 200);
  assert.deepEqual(s.sent, [{ invalidate: { areas: ['planner', 'tasks'] } }]);
  s.fail(true);
  assert.equal((await s.send('/api/planner', 'PUT', body)).status, 401);
  assert.equal(s.sent.length, 1);
  s.fail(false); s.notificationFails(true);
  assert.equal((await s.send('/api/planner', 'PUT', body)).status, 200);
});

test('personal and task state changes only invalidate actor; assignments target assignee', async t => {
  const s = setup(t);
  await s.send('/api/tasks/personal', 'POST', { title: 'private title' });
  await s.send('/api/tasks/check', 'POST', { id: 'w:sample', checked: true });
  await s.send('/api/tasks/plan', 'PUT', { id: 'w:sample', planned_on: '2026-11-16' });
  await s.send('/api/tasks', 'POST', { title: 'assigned', description: '', assignee_id: other, due_at: '2026-11-17T12:00:00Z' });
  assert.deepEqual(s.sent, [
    ...Array.from({ length: 3 }, () => ({ invalidate: { areas: ['tasks'], userIds: [actor] } })),
    { invalidate: { areas: ['tasks'], userIds: [other] } },
  ]);
});

test('logout only disconnects verified session; access changes close target users', async t => {
  const s = setup(t);
  s.fail(true);
  assert.equal((await s.send('/api/logout', 'POST')).status, 200);
  assert.equal(s.sent.length, 0);
  s.fail(false);
  await s.send('/api/logout', 'POST');
  assert.deepEqual(s.sent.shift(), { disconnect: { sessionId } });
  await s.send('/api/admin/users', 'PUT', { target_id: other, changes: { status: 'suspended' } });
  assert.deepEqual(s.sent.shift(), { disconnect: { userIds: [other] } });
  assert.deepEqual(s.sent.shift(), { invalidate: { areas: ['planner', 'tasks'] } });
  await s.send('/api/admin/users/bulk', 'PUT', { target_ids: [other], action: 'revoke_tabs', planner_tabs: ['w'] });
  assert.deepEqual(s.sent.shift(), { disconnect: { userIds: [other] } });
  assert.deepEqual(s.sent.shift(), { invalidate: { areas: ['planner', 'tasks'] } });
});

test('push room separates environment and fallback works without a binding', async t => {
  const s = setup(t);
  s.env.APP_ENV = 'PROD';
  // A local session must not grant access when production Hub SSO is absent.
  assert.equal((await s.send('/api/sync', 'GET', undefined, { upgrade: 'websocket' })).status, 503);
  assert.equal(s.rooms.length, 0);
  syncHub(s.env);
  assert.equal(s.rooms.shift(), 'hamhang:PROD:project.example.test');
  s.env.APP_ENV = 'UAT';
  await s.send('/api/sync', 'GET', undefined, { upgrade: 'websocket' });
  assert.equal(s.rooms[0], 'hamhang:UAT:project.example.test');
  delete s.env.PLANNER_SYNC;
  assert.equal((await s.send('/api/sync', 'GET', undefined, { upgrade: 'websocket' })).status, 503);
  assert.equal((await s.send('/api/planner', 'PUT', { version: 1, tab: 'w', changes: {} })).status, 200);
});

test('oversized streaming mutations promptly return 413 without a second body consumer', async t => {
  const s = setup(t);
  const request = new Request(origin + '/api/planner', {
    method: 'PUT', duplex: 'half', headers: { origin, cookie: '__Host-hamhang_session=fake.token.signature' },
    body: new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(1_500_001)); } }),
  });
  let timer;
  try {
    const response = await Promise.race([
      worker.fetch(request, s.env),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), 500); }),
    ]);
    assert.equal(response?.status, 413);
    assert.equal(s.upstream.length, 0);
    assert.equal(s.sent.length, 0);
  } finally { clearTimeout(timer); }
});

