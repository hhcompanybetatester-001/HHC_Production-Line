import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../worker.mjs';

const origin = 'http://127.0.0.1:56420';
const actorA = '10000000-0000-4000-8000-000000000001';
const actorB = '10000000-0000-4000-8000-000000000002';
const code = 'C'.repeat(43);
const active = { id: 'task:current', source: 'general', title: 'งานปัจจุบัน', description: '',
  assigned_by: 'หัวหน้า', assigned_at: '2026-11-28T01:00:00Z', due_at: null, done: false,
  planned_on: null, my_checked: null, my_checked_at: null };

function fixture(t, hubUiOrigin = 'http://localhost:56419', appEnv = 'UAT', enabled = true) {
  let record = null;
  let task = active;
  let consumed = 0;
  let revoked = 0;
  const hub = {
    issueHubLaunch(value) {
      record = structuredClone(value);
      return { code, expiresAt: Date.now() + 60_000 };
    },
    peekHubLaunch({ code: received }) { return received === code && record ? structuredClone(record) : null; },
    consumeHubLaunch({ code: received, actorId, taskId, entry }) {
      if (received !== code || !record) return { ok: false, reason: 'not_found' };
      if (record.actorId !== actorId) return { ok: false, reason: 'identity_mismatch' };
      if (record.taskId !== taskId) return { ok: false, reason: 'task_mismatch' };
      if (record.entry !== entry) return { ok: false, reason: 'task_mismatch' };
      consumed++;
      const href = record.href;
      record = null;
      return { ok: true, href };
    },
  };
  t.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    const url = new URL(input);
    const name = url.pathname.split('/').at(-1).replace(/^uat_/, '');
    const authorization = options.headers.authorization;
    if (name === 'profile') return revoked ? Response.json({ message: 'revoked' }, { status: revoked }) : Response.json({ user_id: authorization === 'Bearer token-b' ? actorB : actorA });
    if (name === 'tasks') return Response.json({ tasks: [task] });
    if (name === 'tasks_completed') return Response.json({ page: 1, page_size: 50, total: task.my_checked ? 1 : 0,
      tasks: task.my_checked ? [{ ...task, completed_at: task.my_checked_at, can_reopen: true }] : [] });
    if (name === 'workflow_list') return Response.json({ projects: [], tasks: [], notifications: [], has_more: false, next_cursor: null });
    return Response.json({ message: 'unexpected' }, { status: 500 });
  });
  const env = {
    APP_ENV: appEnv, APP_MODULES: 'planner', HUB_SOURCE_API_ENABLED: enabled ? 'true' : 'false',
    ...(appEnv === 'PROD' ? { WORKFLOWS_ENABLED: 'true' } : {}),
    HUB_UI_ORIGIN: hubUiOrigin,
    SUPABASE_URL: 'http://127.0.0.1:56421', SUPABASE_PUBLISHABLE_KEY: 'local-publishable-key',
    PLANNER_SYNC: { getByName() { return hub; } },
  };
  const call = (path, init = {}) => worker.fetch(new Request(origin + path, init), env);
  return { call, get record() { return record; }, get consumed() { return consumed; },
    complete() { task = { ...task, my_checked: true, my_checked_at: '2026-11-28T04:00:00Z' }; }, revoke(status = 401) { revoked = status; } };
}

test('personal entry binds active identity without a task and rechecks it at redemption', async t => {
  const state = fixture(t);
  const issued = await state.call('/api/hub/entry/personal-tasks/launch', { method: 'POST', headers: { authorization: 'Bearer token-a' } });
  assert.equal(issued.status, 200);
  assert.deepEqual(state.record, { actorId: actorA, entry: 'personal-tasks', href: '/' });
  assert.equal((await state.call('/hub/task/launch/' + code)).status, 303);
  assert.equal((await state.call('/hub/task/launch/' + code, { headers: { cookie: 'hamhang_dev_session=token-b' } })).status, 403);
  const opened = await state.call('/hub/task/launch/' + code, { headers: { cookie: 'hamhang_dev_session=token-a' } });
  assert.equal(opened.status, 303);
  assert.equal(opened.headers.get('location'), origin + '/');
  assert.equal((await state.call('/hub/task/launch/' + code)).status, 404);
  const next = await state.call('/api/hub/entry/personal-tasks/launch', { method: 'POST', headers: { authorization: 'Bearer token-a' } });
  assert.equal(next.status, 200);
  state.revoke();
  const denied = await state.call('/hub/task/launch/' + code, { headers: { cookie: 'hamhang_dev_session=token-a' } });
  assert.equal(denied.status, 303);
  assert.equal(state.consumed, 1);
});

test('personal entry rejects a nonempty body', async t => {
  const state = fixture(t);
  const rejected = await state.call('/api/hub/entry/personal-tasks/launch', { method: 'POST', headers: { authorization: 'Bearer token-a' }, body: '{}' });
  assert.equal(rejected.status, 400);
  assert.equal(state.record, null);
});

test('personal entry is closed when the Hub source flag is disabled', async t => {
  const state = fixture(t, 'http://localhost:56419', 'PROD', false);
  const response = await state.call('/api/hub/entry/personal-tasks/launch', { method: 'POST', headers: { authorization: 'Bearer token-a' } });
  assert.equal(response.status, 404);
  assert.equal(state.record, null);
});

test('personal entry denies access when source membership is revoked after issue', async t => {
  const state = fixture(t);
  assert.equal((await state.call('/api/hub/entry/personal-tasks/launch', { method: 'POST', headers: { authorization: 'Bearer token-a' } })).status, 200);
  state.revoke(403);
  const denied = await state.call('/hub/task/launch/' + code, { headers: { cookie: 'hamhang_dev_session=token-a' } });
  assert.equal(denied.status, 403);
  assert.equal(state.consumed, 0);
});

test('Hub launch issuance stores no bearer and an anonymous redeem returns through normal login', async t => {
  const state = fixture(t);
  const issued = await state.call('/api/hub/tasks/' + encodeURIComponent('task:current') + '/launch', {
    method: 'POST', headers: { authorization: 'Bearer token-a' },
  });
  assert.equal(issued.status, 200);
  assert.deepEqual(await issued.json(), { url: origin + '/hub/task/launch/' + code });
  assert.deepEqual(state.record, { actorId: actorA, taskId: 'task:current', href: '/?task=task%3Acurrent' });
  const anonymous = await state.call('/hub/task/launch/' + code, { redirect: 'manual' });
  assert.equal(anonymous.status, 303);
  assert.equal(anonymous.headers.get('location'), origin + '/?hubLaunch=' + code);
  assert.equal(state.consumed, 0);
});

test('Hub redeem denies a different signed-in identity without switching or consuming it', async t => {
  const state = fixture(t);
  await state.call('/api/hub/tasks/' + encodeURIComponent('task:current') + '/launch', {
    method: 'POST', headers: { authorization: 'Bearer token-a' },
  });
  const response = await state.call('/hub/task/launch/' + code, { headers: { cookie: 'hamhang_dev_session=token-b' } });
  assert.equal(response.status, 403);
  assert.match(response.headers.get('content-type'), /^text\/html/);
  const body = await response.text();
  assert.match(body, /บัญชี Production Line ไม่ตรงกับผู้รับงาน/);
  assert.match(body, /http:\/\/localhost:56419/);
  assert.match(body, /ไปหน้าหลักเพื่อออกจากระบบ/);
  assert.equal(state.consumed, 0);
  assert(state.record);
});

test('Hub mismatch return accepts the isolated combined Hub loopback alias only', async t => {
  const state = fixture(t, 'http://127.0.0.2:56960');
  await state.call('/api/hub/tasks/' + encodeURIComponent('task:current') + '/launch', {
    method: 'POST', headers: { authorization: 'Bearer token-a' },
  });
  const response = await state.call('/hub/task/launch/' + code, { headers: { cookie: 'hamhang_dev_session=token-b' } });
  assert.equal(response.status, 403);
  assert.match(await response.text(), /http:\/\/127\.0\.0\.2:56960/);

  const remote = fixture(t, 'https://hub.example.test');
  await remote.call('/api/hub/tasks/' + encodeURIComponent('task:current') + '/launch', {
    method: 'POST', headers: { authorization: 'Bearer token-a' },
  });
  const denied = await remote.call('/hub/task/launch/' + code, { headers: { cookie: 'hamhang_dev_session=token-b' } });
  assert.doesNotMatch(await denied.text(), /hub\.example\.test/);

  const production = fixture(t, 'http://127.0.0.2:56960', 'PROD');
  await production.call('/api/hub/tasks/' + encodeURIComponent('task:current') + '/launch', {
    method: 'POST', headers: { authorization: 'Bearer token-a' },
  });
  const unchanged = await production.call('/hub/task/launch/' + code, { headers: { cookie: 'hamhang_dev_session=token-b' } });
  assert.doesNotMatch(await unchanged.text(), /127\.0\.0\.2:56960/);
});

test('Hub redeem revalidates current state, consumes once, and opens the exact source detail', async t => {
  const state = fixture(t);
  await state.call('/api/hub/tasks/' + encodeURIComponent('task:current') + '/launch', {
    method: 'POST', headers: { authorization: 'Bearer token-a' },
  });
  const response = await state.call('/hub/task/launch/' + code, { redirect: 'manual', headers: { cookie: 'hamhang_dev_session=token-a' } });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), origin + '/?task=task%3Acurrent');
  assert.equal(state.consumed, 1);
  assert.equal((await state.call('/hub/task/launch/' + code)).status, 404);
});

test('Hub redeem leaves a code unconsumed when assignment status changed after issuance', async t => {
  const state = fixture(t);
  await state.call('/api/hub/tasks/' + encodeURIComponent('task:current') + '/launch', {
    method: 'POST', headers: { authorization: 'Bearer token-a' },
  });
  state.complete();
  const response = await state.call('/hub/task/launch/' + code, { headers: { cookie: 'hamhang_dev_session=token-a' } });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: 'launch_stale' });
  assert.equal(state.consumed, 0);
  assert(state.record);
});
