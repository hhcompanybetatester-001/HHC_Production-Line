import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../worker.mjs';

const origin = 'https://uat.example.test';
const headers = { origin, cookie: '__Host-hamhang_session=test.jwt.token' };
const env = { SUPABASE_URL: 'https://supabase.example.test', SUPABASE_PUBLISHABLE_KEY: 'test', BRIEF_DRIVE_FOLDER_URL: 'https://drive.google.com/drive/folders/test-folder' };
const task = { id: 'clip:template:2026-11-23:1', source: 'clip', title: 'Assigned clip' };
const profile = { user_id: 'actor', planner_person_id: 'p1', planner_role: 'team', planner_tabs: ['tm'] };
const slice = { version: 12, state: { t: [{ id: 'template', st: 'Editing', chs: ['ch1'], ded: ['p1'], eh: 2 }], o: [{ tid: 'template', k: '2026-11-23', n: 1, note: 'Preserve me' }], st: [{ n: 'Editing' }, { n: 'Ready' }, { n: 'Published', adm: 1 }], ch: [{ id: 'ch1', s: 'TikTok', on: true }] }, directory: { people: [{ id: 'p1', n: 'Editor' }] } };
const request = (path, init = {}, overrides = {}) => worker.fetch(new Request(origin + path, { headers, ...init }), { ...env, ...overrides });

function mockRpc(t, replies) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.headers.authorization, 'Bearer test.jwt.token');
    const name = url.pathname.split('/').at(-1).replace(/^uat_/, '');
    const body = JSON.parse(options.body);
    calls.push({ name, body });
    const value = replies[name];
    if (value instanceof Response) return value.clone();
    assert.notEqual(value, undefined, name);
    return Response.json(value);
  });
  return calls;
}

test('brief folder is only disclosed after a valid profile check', async t => {
  mockRpc(t, { profile });
  const anonymous = await request('/api/resources/briefs', { headers: {} });
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get('location'), null);
  const allowed = await request('/api/resources/briefs');
  assert.equal(allowed.status, 303);
  assert.equal(allowed.headers.get('location'), env.BRIEF_DRIVE_FOLDER_URL);
  assert.equal(allowed.headers.get('cache-control'), 'no-store');
  assert.equal(allowed.headers.get('referrer-policy'), 'no-referrer');
  for (const value of ['', 'http://drive.google.com/drive/folders/x', 'https://evil.test/x', 'https://drive.google.com.evil.test/drive/folders/x']) {
    const response = await request('/api/resources/briefs', {}, { BRIEF_DRIVE_FOLDER_URL: value });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('location'), null);
  }
});

test('invalid session cannot open the brief folder', async t => {
  mockRpc(t, { profile: new Response(JSON.stringify({code: '42501'}), {status: 403}) });
  const response = await request('/api/resources/briefs');
  assert.equal(response.status, 403);
  assert.equal(response.headers.get('location'), null);
});

test('task detail only reads planner context for a task assigned to the actor', async t => {
  const calls = mockRpc(t, { tasks: { tasks: [task] }, profile, planner_slice: slice });
  const denied = await request('/api/tasks/detail?id=clip:other:2026-11-23:1');
  assert.equal(denied.status, 404);
  assert.equal(calls.filter(c => c.name === 'planner_slice').length, 0);
  const response = await request('/api/tasks/detail?id=' + encodeURIComponent(task.id));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.status, 'Editing');
  assert.deepEqual(result.channels, ['TikTok']);
  assert.deepEqual(result.assignees, ['Editor']);
  assert.deepEqual(result.statuses, ['Editing', 'Ready']);
  assert.equal(result.version, 12);
});

test('clip status preserves unrelated fields and uses optimistic version and original permissions', async t => {
  const calls = mockRpc(t, { tasks: { tasks: [task] }, profile, planner_slice: slice, planner_patch: {version:13} });
  const save = data => request('/api/tasks/status', { method: 'PUT', body: JSON.stringify({id:task.id,version:12,...data}) });
  assert.equal((await save({status:'Ready',version:11})).status, 409);
  assert.equal((await save({status:'Published'})).status, 403);
  assert.equal(calls.filter(c => c.name === 'planner_patch').length, 0);
  assert.equal((await save({status:'Ready'})).status, 200);
  const patch = calls.find(c => c.name === 'planner_patch').body;
  assert.deepEqual(patch, {expected_version:12,active_tab:'tm',changes:{o:{upsert:[{...slice.state.o[0],st:'Ready'}],remove:[]}}});
});

test('read-only planner tabs show context without offering an unusable status editor', async t => {
  const calls = mockRpc(t, { tasks: { tasks: [task] }, profile: { ...profile, planner_tabs: ['s'] }, planner_slice: slice });
  const detail = await (await request('/api/tasks/detail?id=' + encodeURIComponent(task.id))).json();
  assert.equal(detail.status, 'Editing');
  assert.deepEqual(detail.statuses, []);
  const save = await request('/api/tasks/status', { method: 'PUT', body: JSON.stringify({id:task.id,version:12,status:'Ready'}) });
  assert.equal(save.status, 403);
  assert.equal(calls.some(c => c.name === 'planner_patch'), false);
});
