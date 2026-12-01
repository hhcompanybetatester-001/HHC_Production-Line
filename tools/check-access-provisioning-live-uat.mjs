import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAccessProvisioningCheck } from './check-access-provisioning-uat.mjs';
import { envPath, isAccessProvisioningToken, localUat, readEnv } from './hub-local-uat.mjs';

const profile = localUat('56540', '56533');
const routes = '/api/access-provisioning';
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const version = /^[\x20-\x7e]{1,80}$/;
const idempotencyKey = /^[A-Za-z0-9._:-]{16,128}$/;
const raceRoles = ['planner_tab_l', 'planner_tab_s', 'planner_tab_e', 'planner_tab_ec', 'planner_tab_k', 'planner_tab_tm'];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertProfile(local) {
  assert(local.base === profile.base && local.workerPort === profile.workerPort && local.origin === profile.origin,
    'The live access acceptance requires isolated profile 56540/56533.');
}

function validateInputs(local, backend, identities) {
  assertProfile(local);
  assert(backend.HHC_PRODUCTION_ACCESS_PROVISIONING_ORIGIN === profile.origin,
    'The backend handoff must name the exact isolated Worker origin.');
  assert(isAccessProvisioningToken(backend.HHC_PRODUCTION_ACCESS_PROVISIONING_TOKEN),
    'A valid backend connector credential is required.');
  assert(typeof identities.HUB_LOCAL_A_EMAIL === 'string' && identities.HUB_LOCAL_A_EMAIL &&
    typeof identities.HUB_LOCAL_A_PASSWORD === 'string' && identities.HUB_LOCAL_A_PASSWORD &&
    typeof identities.HUB_LOCAL_B_EMAIL === 'string' && identities.HUB_LOCAL_B_EMAIL &&
    typeof identities.HUB_LOCAL_B_PASSWORD === 'string' && identities.HUB_LOCAL_B_PASSWORD &&
    uuid.test(identities.HUB_LOCAL_B_ID || ''), 'Valid synthetic fixture identities are required.');
}

function client(local, backend, { fetchImpl, randomId, timeoutSignal }) {
  const token = backend.HHC_PRODUCTION_ACCESS_PROVISIONING_TOKEN;

  async function request(url, label, options = {}) {
    try {
      return await fetchImpl(url, { ...options, redirect: 'error', signal: timeoutSignal(10_000) });
    } catch {
      throw new Error(label + ' request failed.');
    }
  }

  async function connector(path, label, options = {}) {
    const response = await request(local.origin + routes + path, label, {
      ...options,
      headers: { authorization: 'Bearer ' + token, ...options.headers },
    });
    let value = null;
    try { value = await response.json(); } catch {}
    return { response, value };
  }

  async function identity() {
    const { response, value } = await connector('/identities/creative', 'Creative identity');
    assert(response.ok, 'Creative identity returned HTTP ' + response.status + '.');
    assert(value?.outcome === 'applied' && version.test(value.sourceVersion || '') &&
      Array.isArray(value.entitlements) && new Set(value.entitlements).size === value.entitlements.length &&
      value.entitlements.every(role => typeof role === 'string'), 'Creative identity returned invalid readback.');
    return value;
  }

  async function command(type, role, expectedVersion, key = randomId()) {
    return connector('/commands', type + ' ' + role, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify({ type, externalSubject: 'creative', role, expectedVersion }),
    });
  }

  async function setRole(role, present) {
    const before = await identity();
    if (before.entitlements.includes(role) === present) return before;
    const action = present ? 'assign_role' : 'revoke_role';
    const { response } = await command(action, role, before.sourceVersion);
    assert(response.ok, action + ' ' + role + ' returned HTTP ' + response.status + '.');
    const after = await identity();
    assert(after.entitlements.includes(role) === present, action + ' ' + role + ' was not confirmed by readback.');
    return after;
  }

  async function login(identifier, password, label) {
    const response = await request(local.origin + '/api/login', label + ' login', {
      method: 'POST', headers: { origin: local.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ identifier, password }),
    });
    assert(response.ok, label + ' login returned HTTP ' + response.status + '.');
    const cookie = (response.headers.get('set-cookie') || '').split(';', 1)[0];
    assert(/^(?:__Host-hamhang_|hamhang_dev_)session=/.test(cookie), label + ' login did not issue an app session.');
    return cookie;
  }

  function app(cookie, path, label, options = {}) {
    return request(local.origin + path, label, {
      ...options,
      headers: { origin: local.origin, cookie,
        ...(options.body ? { 'content-type': 'application/json' } : {}), ...options.headers },
    });
  }

  return { app, command, identity, login, setRole };
}

function safeFailure(error) {
  return error instanceof Error && error.message ? error.message : 'Unknown live acceptance failure.';
}

export function accessProvisioningFingerprint(identity) {
  assert(identity?.outcome === 'applied' && version.test(identity.sourceVersion || '') &&
    Array.isArray(identity.entitlements) && identity.entitlements.every(role => typeof role === 'string'),
  'Cannot fingerprint invalid identity readback.');
  const state = { sourceVersion: identity.sourceVersion, entitlements: identity.entitlements };
  return { sourceVersion: identity.sourceVersion,
    fingerprint: createHash('sha256').update(JSON.stringify(state)).digest('hex') };
}

export async function runAccessProvisioningAcceptance(local, backend, identities, {
  fetchImpl = fetch, report = console.log, randomId = randomUUID, timeoutSignal = AbortSignal.timeout,
} = {}) {
  validateInputs(local, backend, identities);
  const api = client(local, backend, { fetchImpl, randomId, timeoutSignal });
  const original = await api.identity();
  assert(!original.entitlements.includes('co_admin'),
    'Creative must not inherit assign_tasks from co_admin during the acceptance check.');
  const originalRoles = new Set(original.entitlements);
  const candidates = raceRoles.filter(role => !originalRoles.has(role));
  assert(candidates.length >= 2, 'Creative needs two absent Planner tabs for the concurrency check.');

  let taskId = null;
  let taskCompleted = false;
  let taskTitle = null;
  let taskDescription = null;
  let failure = null;
  const cleanupFailures = [];
  try {
    await api.setRole('access', true);
    await api.setRole('assign_tasks', true);
    const cookieA = await api.login(identities.HUB_LOCAL_A_EMAIL, identities.HUB_LOCAL_A_PASSWORD, 'Creative');
    assert((await api.app(cookieA, '/api/me', 'Creative profile')).ok,
      'Creative normal session could not read its profile.');

    const taskMarker = randomId();
    taskTitle = 'Access acceptance ' + taskMarker;
    taskDescription = 'Synthetic Local UAT access acceptance [' + taskMarker + ']';
    const create = await api.app(cookieA, '/api/tasks', 'Task creation before revoke', {
      method: 'POST', body: JSON.stringify({
        title: taskTitle, description: taskDescription, assignee_id: identities.HUB_LOCAL_B_ID,
        due_at: new Date(Date.now() + 86_400_000).toISOString(),
      }),
    });
    assert(create.status === 201, 'Task creation before revoke returned HTTP ' + create.status + '.');
    let created = null;
    try { created = await create.json(); } catch {}
    assert(typeof created?.id === 'string' && created.id, 'Task creation did not return its source ID.');
    taskId = created.id;

    const cookieB = await api.login(identities.HUB_LOCAL_B_EMAIL, identities.HUB_LOCAL_B_PASSWORD, 'Executive');
    const complete = await api.app(cookieB, '/api/tasks/complete', 'Synthetic task cleanup', {
      method: 'POST', body: JSON.stringify({ id: taskId, done: true }),
    });
    assert(complete.ok, 'Synthetic task cleanup returned HTTP ' + complete.status + '.');
    taskCompleted = true;
    report('PASS native task creation before assign_tasks revoke');

    await api.setRole('assign_tasks', false);
    const denied = await api.app(cookieA, '/api/tasks', 'Task creation after revoke', {
      method: 'POST', body: JSON.stringify({
        title: 'Denied access acceptance ' + randomId(), description: 'Must remain denied',
        assignee_id: identities.HUB_LOCAL_B_ID, due_at: new Date(Date.now() + 86_400_000).toISOString(),
      }),
    });
    assert(denied.status === 403, 'Task creation after revoke returned HTTP ' + denied.status + '.');
    report('PASS same session denied after assign_tasks revoke');

    const race = await api.identity();
    const [first, second] = await Promise.all([
      api.command('assign_role', candidates[0], race.sourceVersion),
      api.command('assign_role', candidates[1], race.sourceVersion),
    ]);
    const statuses = [first.response.status, second.response.status].sort((a, b) => a - b);
    assert(statuses[0] === 200 && statuses[1] === 409,
      'Concurrent version check returned HTTP ' + statuses.join('/') + '.');
    const afterRace = await api.identity();
    assert(candidates.slice(0, 2).filter(role => afterRace.entitlements.includes(role)).length === 1,
      'Concurrent version check applied an unexpected number of changes.');
    report('PASS one concurrent expectedVersion command applied');

    await api.setRole('access', false);
    const deniedProfile = await api.app(cookieA, '/api/me', 'Profile after access revoke');
    assert(deniedProfile.status === 403,
      'Profile after access revoke returned HTTP ' + deniedProfile.status + ' instead of the definitive 403 denial.');
    report('PASS same session denied after access revoke');
  } catch (error) {
    failure = safeFailure(error);
  } finally {
    if (taskTitle && taskDescription && !taskCompleted) {
      try {
        const cookieB = await api.login(identities.HUB_LOCAL_B_EMAIL, identities.HUB_LOCAL_B_PASSWORD, 'Executive');
        let cleanupId = taskId;
        if (!cleanupId) {
          const list = await api.app(cookieB, '/api/tasks?active=1', 'Synthetic task recovery');
          assert(list.ok, 'Synthetic task recovery returned HTTP ' + list.status + '.');
          let value = null;
          try { value = await list.json(); } catch {}
          assert(Array.isArray(value?.tasks), 'Synthetic task recovery returned invalid task data.');
          const matches = value.tasks.filter(task => task?.title === taskTitle && task?.description === taskDescription);
          assert(matches.length <= 1, 'Synthetic task recovery found duplicate exact markers.');
          if (matches.length === 1) {
            assert(typeof matches[0].id === 'string' && matches[0].id,
              'Synthetic task recovery found an invalid task ID.');
            cleanupId = matches[0].id;
          }
        }
        if (cleanupId) {
          const complete = await api.app(cookieB, '/api/tasks/complete', 'Synthetic task cleanup', {
            method: 'POST', body: JSON.stringify({ id: cleanupId, done: true }),
          });
          assert(complete.ok, 'Synthetic task cleanup returned HTTP ' + complete.status + '.');
        }
      } catch (error) { cleanupFailures.push(safeFailure(error)); }
    }
    for (const role of [...candidates.slice(0, 2), 'assign_tasks', 'access']) {
      try { await api.setRole(role, originalRoles.has(role)); }
      catch (error) { cleanupFailures.push(safeFailure(error)); }
    }
  }

  if (failure || cleanupFailures.length) {
    throw new Error((failure || 'Live acceptance cleanup failed.') +
      (cleanupFailures.length ? ' Cleanup: ' + cleanupFailures.join(' ') : ''));
  }
  const restored = await api.identity();
  assert(restored.entitlements.length === original.entitlements.length &&
    original.entitlements.every(role => restored.entitlements.includes(role)),
  'Final identity readback did not restore the fixture.');
  report('PASS live acceptance restored the original fixture entitlements');
}

export async function readAccessProvisioningFingerprint(local, backend, {
  fetchImpl = fetch, randomId = randomUUID, timeoutSignal = AbortSignal.timeout,
} = {}) {
  validateInputs(local, backend, {
    HUB_LOCAL_A_EMAIL: 'unused', HUB_LOCAL_A_PASSWORD: 'unused', HUB_LOCAL_B_EMAIL: 'unused',
    HUB_LOCAL_B_PASSWORD: 'unused', HUB_LOCAL_B_ID: '00000000-0000-4000-8000-000000000000',
  });
  const api = client(local, backend, { fetchImpl, randomId, timeoutSignal });
  return accessProvisioningFingerprint(await api.identity());
}

export async function createAccessProvisioningPersistenceSnapshot(local, backend, {
  fetchImpl = fetch, randomId = randomUUID, timeoutSignal = AbortSignal.timeout,
} = {}) {
  const fixture = {
    HUB_LOCAL_A_EMAIL: 'unused', HUB_LOCAL_A_PASSWORD: 'unused', HUB_LOCAL_B_EMAIL: 'unused',
    HUB_LOCAL_B_PASSWORD: 'unused', HUB_LOCAL_B_ID: '00000000-0000-4000-8000-000000000000',
  };
  validateInputs(local, backend, fixture);
  const api = client(local, backend, { fetchImpl, randomId, timeoutSignal });
  const identity = await api.identity();
  assert(identity.entitlements.includes('access'), 'Creative must have access for the persistence receipt probe.');
  const key = randomId();
  assert(idempotencyKey.test(key), 'Persistence probe could not create a valid idempotency key.');
  const { response, value } = await api.command('assign_role', 'access', identity.sourceVersion, key);
  assert(response.ok && value?.outcome === 'already_applied' && uuid.test(value.receiptId || '') &&
    value.sourceVersion === identity.sourceVersion, 'Persistence receipt probe returned an invalid result.');
  return { ...accessProvisioningFingerprint(identity), idempotencyKey: key, receiptId: value.receiptId };
}

export async function verifyAccessProvisioningPersistenceSnapshot(local, backend, before, {
  fetchImpl = fetch, randomId = randomUUID, timeoutSignal = AbortSignal.timeout,
} = {}) {
  assert(before && version.test(before.sourceVersion || '') && /^[a-f\d]{64}$/i.test(before.fingerprint || '') &&
    idempotencyKey.test(before.idempotencyKey || '') && uuid.test(before.receiptId || ''),
  'The pre-restart persistence snapshot is invalid.');
  const fixture = {
    HUB_LOCAL_A_EMAIL: 'unused', HUB_LOCAL_A_PASSWORD: 'unused', HUB_LOCAL_B_EMAIL: 'unused',
    HUB_LOCAL_B_PASSWORD: 'unused', HUB_LOCAL_B_ID: '00000000-0000-4000-8000-000000000000',
  };
  validateInputs(local, backend, fixture);
  const api = client(local, backend, { fetchImpl, randomId, timeoutSignal });
  const identity = await api.identity();
  const after = accessProvisioningFingerprint(identity);
  assert(before.sourceVersion === after.sourceVersion && before.fingerprint === after.fingerprint,
    'Access provisioning identity changed across the isolated restart.');
  const { response, value } = await api.command('assign_role', 'access', before.sourceVersion, before.idempotencyKey);
  assert(response.ok && value?.outcome === 'already_applied' && value.receiptId === before.receiptId &&
    value.sourceVersion === before.sourceVersion, 'Access provisioning receipt changed across the isolated restart.');
}

async function main() {
  const local = localUat(process.env.HHC_HUB_LOCAL_PORT, process.env.HHC_HUB_LOCAL_WORKER_PORT);
  assertProfile(local);
  const backend = await readEnv(envPath(local, 'access-provisioning')).catch(() => {
    throw new Error('Could not read the isolated backend handoff.');
  });
  const mode = process.argv[2] || 'acceptance';
  const persistenceFile = join(local.stateDir, 'access-provisioning-persistence.json');
  await runAccessProvisioningCheck(local, backend);
  if (mode === 'acceptance') {
    const identities = await readEnv(envPath(local, 'identities')).catch(() => {
      throw new Error('Could not read the isolated synthetic identities.');
    });
    await runAccessProvisioningAcceptance(local, backend, identities);
    return;
  }
  if (mode === 'snapshot') {
    const snapshot = await createAccessProvisioningPersistenceSnapshot(local, backend);
    await writeFile(persistenceFile, JSON.stringify(snapshot) + '\n', { mode: 0o600 });
    console.log('Access provisioning persistence snapshot saved without credentials.');
    return;
  }
  if (mode === 'verify') {
    let before;
    try { before = JSON.parse(await readFile(persistenceFile, 'utf8')); }
    catch { throw new Error('Could not read the pre-restart persistence snapshot.'); }
    await verifyAccessProvisioningPersistenceSnapshot(local, backend, before);
    console.log('Access provisioning persistence readback matches the pre-restart snapshot.');
    return;
  }
  throw new Error('Use acceptance, snapshot, or verify.');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { await main(); }
  catch (error) {
    console.error('Live access provisioning check failed. ' + safeFailure(error));
    process.exitCode = 1;
  }
}
