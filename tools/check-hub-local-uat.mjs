import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { envPath, hubBindingsEnv, localUat } from './hub-local-uat.mjs';

const local = localUat(process.env.HHC_HUB_LOCAL_PORT, process.env.HHC_HUB_LOCAL_WORKER_PORT);
const action = process.argv[2] ?? 'read';
if (!['save', 'read', 'bindings'].includes(action)) throw new Error('Use save, read or bindings.');
const credentials = parseEnv(await readFile(envPath(local, 'identities'), 'utf8'));
const receiptFile = envPath(local, 'planner-receipt') + '.json';
const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Bangkok', dateStyle: 'short' }).format(new Date());
const work = {
  id: 'hub-local-restart-check', n: 'Hub Local UAT Planner persistence', src: 'team',
  a: ['hub-uat-a'], s: today, e: today, h: 2, note: 'Synthetic Local UAT',
};

async function request(path, { method = 'GET', cookie, body, status = 200 } = {}) {
  const headers = { origin: local.origin };
  if (cookie) headers.cookie = cookie;
  if (body) headers['content-type'] = 'application/json';
  const result = await fetch(local.origin + path, {
    method, headers, body: body && JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(15_000),
  });
  const value = await result.json();
  assert.equal(result.status, status, `${method} ${path} returned ${result.status} (${value.error || value.code || 'unknown'})`);
  return { result, value };
}

async function login(actor) {
  const prefix = 'HUB_LOCAL_' + actor;
  const { result, value } = await request('/api/login', { method: 'POST', body: {
    identifier: credentials[prefix + '_EMAIL'], password: credentials[prefix + '_PASSWORD'],
  } });
  assert.equal(value.user_id, credentials[prefix + '_ID']);
  const cookie = result.headers.getSetCookie().find(entry => entry.startsWith('hamhang_dev_session='));
  assert.ok(cookie?.includes('HttpOnly') && cookie.includes('SameSite=Strict'));
  const session = cookie.split(';')[0];
  const { value: profile } = await request('/api/me', { cookie: session });
  assert.equal(profile.user_id, credentials[prefix + '_ID']);
  return { cookie: session, token: session.slice('hamhang_dev_session='.length) };
}

function pathFor(row) {
  return `/api/planner?tab=w&from=${row.s}&to=${row.e}`;
}

async function planner(cookie, row) {
  return (await request(pathFor(row), { cookie })).value;
}

async function saveWork(cookie, version, row, status = 200) {
  return (await request('/api/planner', { method: 'PUT', cookie, status, body: {
    tab: 'w', version, changes: { w: { upsert: [row], remove: [] } },
  } })).value;
}

if (action === 'bindings') {
  const [userA, userB] = await Promise.all(['A', 'B'].map(login));
  const filename = envPath(local, 'hub-bindings');
  await writeFile(filename, hubBindingsEnv(local, { A: userA.token, B: userB.token }), { mode: 0o600 });
  console.log('Fresh temporary backend bindings written to ' + filename);
} else {
  await request('/api/me', { status: 401 });
  const sessions = await Promise.all(['A', 'B', 'ADMIN'].map(login));
  const expected = action === 'read' ? JSON.parse(await readFile(receiptFile, 'utf8')) : { work };
  if (action === 'save') {
    const [{ cookie }] = sessions;
    const current = await planner(cookie, work);
    const saved = await saveWork(cookie, current.version, work);
    expected.version = saved.version;
    await writeFile(receiptFile, JSON.stringify(expected, null, 2));
  }
  const [assigned, outsider, owner] = await Promise.all(sessions.map(({ cookie }) => planner(cookie, expected.work)));
  await saveWork(sessions[1].cookie, outsider.version, { ...expected.work, n: 'Unexpected out-of-scope edit' }, 403);
  const matchingWork = slice => slice.state.w.find(row => row.id === expected.work.id);
  assert.ok(assigned.version >= expected.version);
  assert.deepEqual(matchingWork(assigned), expected.work);
  assert.deepEqual(matchingWork(owner), expected.work);
  const taskId = 'work:' + expected.work.id;
  const [taskA, taskB] = await Promise.all(sessions.slice(0, 2).map(async ({ cookie }) => {
    const { value } = await request('/api/tasks', { cookie });
    return value.tasks.find(task => task.id === taskId);
  }));
  assert.equal(taskA?.title, expected.work.n);
  assert.equal(taskB, undefined);
  console.log(`Local UAT ${action}: real account sessions and scoped Work persisted at version ${assigned.version}.`);
}
