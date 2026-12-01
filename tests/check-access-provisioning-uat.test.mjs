import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { runAccessProvisioningCheck } from '../tools/check-access-provisioning-uat.mjs';
import { localUat } from '../tools/hub-local-uat.mjs';

const local = localUat('56540', '56533');
const token = createHash('sha256').update(randomUUID()).digest('hex');
const prefix = '/api/access-provisioning';
const receiptId = randomUUID();
const entitlements = ['access', 'co_admin', 'planner_access', 'planner_admin', 'assign_tasks',
  ...['l', 'c', 's', 'd', 'w', 'e', 'ec', 'k', 'tm'].map(tab => 'planner_tab_' + tab)];
const catalog = {
  applicationId: 'production', assignmentModel: 'multi_entitlement',
  capabilities: ['read_actual', 'assign_role', 'revoke_role', 'managed_mode_enforced'],
  entitlements: entitlements.map(key => ({ key, label: key, risk: 'sensitive' })),
};
const identity = { outcome: 'applied', entitlements: ['access', 'planner_access'], sourceVersion: 'version-1' };
const backend = {
  HHC_PRODUCTION_ACCESS_PROVISIONING_ORIGIN: local.origin,
  HHC_PRODUCTION_ACCESS_PROVISIONING_TOKEN: token,
};

function mockSource(t, responses, options = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, local.origin);
    assert.equal(options.redirect, 'error');
    assert.ok(new Headers(options.headers).get('authorization') === 'Bearer ' + token, 'authenticates as the backend connector');
    calls.push({ path: parsed.pathname, method: options.method, headers: new Headers(options.headers),
      body: options.body && JSON.parse(options.body) });
    assert.ok(responses.length, 'no unexpected requests');
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next instanceof Response ? next : Response.json(next);
  };
  const reports = [];
  return { calls, reports, verify: () => runAccessProvisioningCheck(local, backend, {
    fetchImpl, report: line => reports.push(line), ...options,
  }) };
}

test('the access checker uses Worker routes, tests command idempotency, and confirms unchanged current access', async t => {
  const command = { outcome: 'already_applied', receiptId, sourceVersion: identity.sourceVersion };
  const { calls, reports, verify } = mockSource(t, [catalog, identity, identity, command, command, identity]);
  await verify();
  assert.deepEqual(calls.map(({ method, path }) => [method, path]), [
    ['GET', prefix + '/catalog'], ['GET', prefix + '/identities/creative'], ['GET', prefix + '/identities/executive'],
    ['POST', prefix + '/commands'], ['POST', prefix + '/commands'], ['GET', prefix + '/identities/creative'],
  ]);
  assert.deepEqual(calls[3].body, { type: 'assign_role', externalSubject: 'creative', role: 'access', expectedVersion: identity.sourceVersion });
  assert.deepEqual(calls[4].body, calls[3].body);
  assert.match(calls[3].headers.get('idempotency-key'), /^[A-Za-z0-9._:-]{16,128}$/);
  assert.equal(calls[4].headers.get('idempotency-key'), calls[3].headers.get('idempotency-key'));
  assert.ok(reports.length && !reports.join('\n').includes(token), 'reports no connector credential');
});

test('the checker contacts only the exact isolated Worker from the backend handoff', async () => {
  let requests = 0;
  const fetchImpl = () => { requests++; };
  for (const origin of ['https://example.test', 'http://localhost:56533', 'http://127.0.0.1:56420', local.origin + '/']) {
    await assert.rejects(runAccessProvisioningCheck(local, { ...backend, HHC_PRODUCTION_ACCESS_PROVISIONING_ORIGIN: origin }, { fetchImpl }), /origin/i);
  }
  await assert.rejects(runAccessProvisioningCheck(localUat(), backend, { fetchImpl }), /isolated/i);
  await assert.rejects(runAccessProvisioningCheck(local, { ...backend, HHC_PRODUCTION_ACCESS_PROVISIONING_TOKEN: 'invalid' }, { fetchImpl }), /credential/i);
  assert.equal(requests, 0);
});

test('the checker fails closed on unmanaged catalog, missing mapping, or unconfirmed no-op', async t => {
  const missing = Response.json({ details: token }, { status: 404 });
  const command = { outcome: 'already_applied', receiptId, sourceVersion: identity.sourceVersion };
  const failures = [
    [[{ ...catalog, capabilities: catalog.capabilities.slice(0, 3) }], /catalog/i, 1],
    [[catalog, missing], /creative.*404/i, 2],
    [[catalog, { ...identity, entitlements: [] }, identity], /creative.*access/i, 3],
    [[catalog, identity, identity, { ...command, outcome: 'applied' }], /no-op/i, 4],
    [[catalog, identity, identity, command, { ...command, receiptId: randomUUID() }], /idempotency/i, 5],
    [[catalog, identity, identity, command, command, { ...identity, entitlements: ['access'] }], /readback/i, 6],
    [[new Error(token)], /catalog/i, 1],
  ];
  for (const [responses, message, count] of failures) {
    const { calls, reports, verify } = mockSource(t, responses);
    await assert.rejects(verify(), error => {
      assert.match(error.message, message);
      assert.ok(!String(error).includes(token) && !error.cause, 'omits credential and source error details');
      return true;
    });
    assert.equal(calls.length, count);
    assert.deepEqual(reports, []);
  }
});

test('the checker gives only the cold catalog request a bounded 30 second window', async t => {
  const command = { outcome: 'already_applied', receiptId, sourceVersion: identity.sourceVersion };
  const timeouts = [];
  const timeoutSignal = milliseconds => {
    timeouts.push(milliseconds);
    return AbortSignal.abort();
  };
  const { verify } = mockSource(t, [catalog, identity, identity, command, command, identity], { timeoutSignal });
  await verify();
  assert.deepEqual(timeouts, [30_000, 10_000, 10_000, 10_000, 10_000, 10_000]);
});
