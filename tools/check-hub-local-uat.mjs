import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { envPath, hubBindingsEnv, localUat } from './hub-local-uat.mjs';

const local = localUat(process.env.HHC_HUB_LOCAL_PORT, process.env.HHC_HUB_LOCAL_WORKER_PORT);
const action = process.argv[2] ?? 'read';
if (!['save', 'read', 'bindings', 'rotation'].includes(action)) throw new Error('Use save, read, bindings or rotation.');
const readCredentials = async () => parseEnv(await readFile(envPath(local, 'identities'), 'utf8'));
const credentials = await readCredentials();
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

const accountInput = (values, actor) => ({
  identifier: values['HUB_LOCAL_' + actor + '_EMAIL'],
  password: values['HUB_LOCAL_' + actor + '_PASSWORD'],
});

async function login(actor, values = credentials) {
  const { result, value } = await request('/api/login', { method: 'POST', body: accountInput(values, actor) });
  assert.equal(value.user_id, values['HUB_LOCAL_' + actor + '_ID']);
  const cookie = result.headers.getSetCookie().find(entry => entry.startsWith('hamhang_dev_session='));
  assert.ok(cookie?.includes('HttpOnly') && cookie.includes('SameSite=Strict'));
  const session = cookie.split(';')[0];
  const { value: profile } = await request('/api/me', { cookie: session });
  assert.equal(profile.user_id, value.user_id);
  return { cookie: session, token: session.slice('hamhang_dev_session='.length), profile };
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

async function bootstrap(action) {
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error('Run this check through npm.');
  const child = spawn(process.execPath, [npm, 'run', 'hub-local', '--', action], { stdio: 'inherit', windowsHide: true });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error('Bootstrap exited with ' + code)));
  });
}

async function checkPasswordRotation() {
  const actors = ['A', 'B', 'ADMIN'];
  const original = new Map();
  for (const actor of actors) original.set(actor, await login(actor));
  const member = original.get('B').profile;
  const scopedTabs = member.planner_tabs.filter(tab => tab !== 'w');
  assert.ok(member.planner_tabs.includes('w'), 'Fixture B needs Work access before the check.');
  const setTabs = (cookie, planner_tabs) => request('/api/admin/users', {
    method: 'PUT', cookie, body: { target_id: member.user_id, changes: { planner_tabs } },
  });
  await setTabs(original.get('ADMIN').cookie, scopedTabs);
  try {
    await bootstrap('db');
    assert.deepEqual((await login('B')).profile.planner_tabs, scopedTabs);
    await bootstrap('reset-passwords');
    const changed = await readCredentials();
    for (const actor of actors) {
      const prefix = 'HUB_LOCAL_' + actor;
      assert.equal(changed[prefix + '_ID'], credentials[prefix + '_ID']);
      assert.ok(changed[prefix + '_PASSWORD'] !== credentials[prefix + '_PASSWORD'], actor + ' password did not change.');
      await request('/api/login', { method: 'POST', body: accountInput(credentials, actor), status: 401 });
      await request('/api/me', { cookie: original.get(actor).cookie, status: 401 });
      const signedIn = await login(actor, changed);
      if (actor === 'B') assert.deepEqual(signedIn.profile.planner_tabs, scopedTabs);
    }
    console.log('All three fixture accounts rejected their previous password and session. UUIDs and the Work access revocation survived re-seeding and rotation.');
  } finally {
    const admin = await login('ADMIN', await readCredentials());
    await setTabs(admin.cookie, member.planner_tabs);
  }
}

if (action === 'rotation') {
  await checkPasswordRotation();
} else if (action === 'bindings') {
  const [userA, userB] = await Promise.all(['A', 'B'].map(actor => login(actor)));
  const filename = envPath(local, 'hub-bindings');
  await writeFile(filename, hubBindingsEnv(local, { A: userA.token, B: userB.token }), { mode: 0o600 });
  console.log('Fresh temporary backend bindings written to ' + filename);
} else {
  await request('/api/me', { status: 401 });
  const sessions = await Promise.all(['A', 'B', 'ADMIN'].map(actor => login(actor)));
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
