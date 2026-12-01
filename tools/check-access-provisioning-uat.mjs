import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { envPath, isAccessProvisioningToken, localUat, readEnv } from './hub-local-uat.mjs';

const profile = localUat('56540', '56533');
const routes = '/api/access-provisioning';
const capabilities = ['read_actual', 'assign_role', 'revoke_role', 'managed_mode_enforced'];
const entitlements = ['access', 'co_admin', 'planner_access', 'planner_admin', 'assign_tasks',
  ...['l', 'c', 's', 'd', 'w', 'e', 'ec', 'k', 'tm'].map(tab => 'planner_tab_' + tab)];
const validVersion = version => typeof version === 'string' && /^[\x20-\x7e]{1,80}$/.test(version);
const validReceipt = receipt => typeof receipt === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(receipt);
const haveSameValues = (actual, expected) => Array.isArray(actual) && actual.length === expected.length &&
  expected.every(key => actual.includes(key));

function assertProfile(local) {
  if (local.base !== profile.base || local.workerPort !== profile.workerPort || local.origin !== profile.origin) {
    throw new Error('The access checker requires isolated profile 56540/56533.');
  }
}

export async function runAccessProvisioningCheck(local, backend, {
  fetchImpl = fetch, report = console.log, timeoutSignal = AbortSignal.timeout,
} = {}) {
  assertProfile(local);
  const origin = backend.HHC_PRODUCTION_ACCESS_PROVISIONING_ORIGIN;
  if (origin !== profile.origin) throw new Error('The backend handoff must name the exact isolated Worker origin.');
  const token = backend.HHC_PRODUCTION_ACCESS_PROVISIONING_TOKEN;
  if (!isAccessProvisioningToken(token)) throw new Error('A valid backend connector credential is required.');

  async function call(path, label, input, idempotencyKey) {
    const headers = { authorization: 'Bearer ' + token };
    if (input) {
      headers['content-type'] = 'application/json';
      headers['idempotency-key'] = idempotencyKey;
    }
    let response;
    try {
      response = await fetchImpl(origin + routes + path, {
        method: input ? 'POST' : 'GET', headers, body: input ? JSON.stringify(input) : undefined,
        redirect: 'error', signal: timeoutSignal(path === '/catalog' ? 30_000 : 10_000),
      });
    } catch {
      throw new Error(label + ' request failed.');
    }
    if (!response.ok) throw new Error(label + ' returned HTTP ' + response.status + '.');
    try {
      return await response.json();
    } catch {
      throw new Error(label + ' returned invalid JSON.');
    }
  }

  async function readIdentity(subject) {
    const value = await call('/identities/' + encodeURIComponent(subject), 'Identity ' + subject);
    const keys = value?.entitlements;
    if (value?.outcome !== 'applied' || !validVersion(value.sourceVersion) || !Array.isArray(keys) ||
        new Set(keys).size !== keys.length || !keys.every(key => entitlements.includes(key))) {
      throw new Error('Invalid identity readback for ' + subject + '.');
    }
    return value;
  }

  const catalog = await call('/catalog', 'Catalog');
  if (catalog?.applicationId !== 'production' || catalog.assignmentModel !== 'multi_entitlement' ||
      !haveSameValues(catalog.capabilities, capabilities) || !Array.isArray(catalog.entitlements) ||
      !catalog.entitlements.every(entry => typeof entry?.label === 'string' && entry.label.trim() &&
        ['standard', 'sensitive', 'privileged'].includes(entry.risk)) ||
      !haveSameValues(catalog.entitlements.map(entry => entry.key), entitlements)) {
    throw new Error('Unexpected Production Line access provisioning catalog.');
  }
  const creative = await readIdentity('creative');
  await readIdentity('executive');
  if (!creative.entitlements.includes('access')) {
    throw new Error('Identity creative must already have access for the no-op check.');
  }
  const input = { type: 'assign_role', externalSubject: 'creative', role: 'access', expectedVersion: creative.sourceVersion };
  const idempotencyKey = randomUUID();
  const result = await call('/commands', 'Access no-op', input, idempotencyKey);
  if (result?.outcome !== 'already_applied' || !validReceipt(result.receiptId) || result.sourceVersion !== creative.sourceVersion) {
    throw new Error('Access command did not confirm a no-op.');
  }
  const replay = await call('/commands', 'Access idempotency replay', input, idempotencyKey);
  if (replay?.outcome !== result.outcome || replay.receiptId !== result.receiptId || replay.sourceVersion !== result.sourceVersion) {
    throw new Error('Access command idempotency replay changed the recorded result.');
  }
  const fresh = await readIdentity('creative');
  if (fresh.sourceVersion !== creative.sourceVersion || !haveSameValues(fresh.entitlements, creative.entitlements)) {
    throw new Error('Fresh creative identity readback did not confirm unchanged access.');
  }
  report('Access provisioning check passed on ' + origin + ' for creative and executive.');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const local = localUat(process.env.HHC_HUB_LOCAL_PORT, process.env.HHC_HUB_LOCAL_WORKER_PORT);
    assertProfile(local);
    const backend = await readEnv(envPath(local, 'access-provisioning')).catch(() => {
      throw new Error('Could not read the isolated backend handoff.');
    });
    await runAccessProvisioningCheck(local, backend);
  } catch (error) {
    console.error('Access provisioning check failed. ' + error.message);
    process.exitCode = 1;
  }
}
