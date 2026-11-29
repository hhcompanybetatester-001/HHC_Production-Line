import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  accessProvisioningFingerprint,
  createAccessProvisioningPersistenceSnapshot,
  runAccessProvisioningAcceptance,
  verifyAccessProvisioningPersistenceSnapshot,
} from '../tools/check-access-provisioning-live-uat.mjs';
import { localUat } from '../tools/hub-local-uat.mjs';

const local = localUat('56540', '56533');
const connectorToken = 'a'.repeat(64);
const secretPassword = 'fixture-password-that-must-not-be-logged';
const backend = {
  HHC_PRODUCTION_ACCESS_PROVISIONING_ORIGIN: local.origin,
  HHC_PRODUCTION_ACCESS_PROVISIONING_TOKEN: connectorToken,
};
const identities = {
  HUB_LOCAL_A_EMAIL: 'a@example.test', HUB_LOCAL_A_PASSWORD: secretPassword,
  HUB_LOCAL_B_EMAIL: 'b@example.test', HUB_LOCAL_B_PASSWORD: secretPassword,
  HUB_LOCAL_B_ID: '00000000-0000-4000-8000-000000000002',
};

function liveFixture({ failDeniedCreate = false, failCompleteOnce = false } = {}) {
  const original = ['access', 'assign_tasks', 'planner_tab_w'];
  const entitlements = new Set(original);
  let version = 1;
  let taskCompleted = false;
  let completionAttempts = 0;
  const calls = [];
  const reports = [];
  const response = (body, init) => Response.json(body, init);

  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url);
    const headers = new Headers(options.headers);
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ path: parsed.pathname, method: options.method || 'GET', headers, body });

    if (parsed.pathname === '/api/access-provisioning/identities/creative') {
      assert.equal(headers.get('authorization'), 'Bearer ' + connectorToken);
      return response({ outcome: 'applied', entitlements: [...entitlements], sourceVersion: String(version) });
    }
    if (parsed.pathname === '/api/access-provisioning/commands') {
      assert.equal(headers.get('authorization'), 'Bearer ' + connectorToken);
      if (body.expectedVersion !== String(version)) return response({ error: 'conflict' }, { status: 409 });
      const present = entitlements.has(body.role);
      const wanted = body.type === 'assign_role';
      if (present !== wanted) {
        wanted ? entitlements.add(body.role) : entitlements.delete(body.role);
        version++;
      }
      return response({ outcome: present === wanted ? 'already_applied' : 'applied',
        receiptId: '00000000-0000-4000-8000-000000000099', sourceVersion: String(version) });
    }
    if (parsed.pathname === '/api/login') {
      assert.equal(body.password, secretPassword);
      const session = body.identifier === identities.HUB_LOCAL_A_EMAIL ? 'session-a' : 'session-b';
      return response({ ok: true }, { headers: { 'set-cookie': 'hamhang_dev_session=' + session + '; Path=/; HttpOnly' } });
    }
    if (parsed.pathname === '/api/me') {
      return entitlements.has('access') ? response({ user_id: 'creative' }) : response({ error: 'sign_in_required' }, { status: 401 });
    }
    if (parsed.pathname === '/api/tasks' && options.method === 'POST') {
      if (!entitlements.has('access') || !entitlements.has('assign_tasks')) {
        return response({ error: 'forbidden' }, { status: failDeniedCreate ? 500 : 403 });
      }
      return response({ id: 'task:acceptance' }, { status: 201 });
    }
    if (parsed.pathname === '/api/tasks/complete') {
      assert.equal(headers.get('cookie'), 'hamhang_dev_session=session-b');
      completionAttempts++;
      if (failCompleteOnce && completionAttempts === 1) return response({ error: 'temporary' }, { status: 503 });
      taskCompleted = true;
      return response({ ok: true });
    }
    throw new Error('unexpected request ' + parsed.pathname);
  };

  return {
    original, entitlements, calls, reports,
    fetchImpl,
    report: line => reports.push(line),
    randomId: (() => { let value = 0; return () => 'acceptance-' + (++value); })(),
    taskCompleted: () => taskCompleted,
  };
}

test('live acceptance proves same-session revoke, version conflict, and restores the fixture', async () => {
  const fixture = liveFixture();
  await runAccessProvisioningAcceptance(local, backend, identities, fixture);

  assert.deepEqual([...fixture.entitlements].sort(), [...fixture.original].sort());
  assert.equal(fixture.taskCompleted(), true);
  const taskCreates = fixture.calls.filter(call => call.path === '/api/tasks');
  assert.equal(taskCreates.length, 2);
  assert.equal(taskCreates[0].headers.get('cookie'), taskCreates[1].headers.get('cookie'), 'retains one app session');
  const conflicts = fixture.calls.filter(call => call.path === '/api/access-provisioning/commands' &&
    call.body.type === 'assign_role' && ['planner_tab_l', 'planner_tab_s'].includes(call.body.role));
  assert.equal(conflicts.length, 2);
  assert.equal(conflicts[0].body.expectedVersion, conflicts[1].body.expectedVersion);
  const output = fixture.reports.join('\n');
  assert.doesNotMatch(output, new RegExp(connectorToken + '|' + secretPassword + '|session-[ab]'));
});

test('live acceptance restores roles and completes its task when a post-revoke assertion fails', async () => {
  const fixture = liveFixture({ failDeniedCreate: true });
  await assert.rejects(runAccessProvisioningAcceptance(local, backend, identities, fixture), /after revoke.*500/i);
  assert.deepEqual([...fixture.entitlements].sort(), [...fixture.original].sort());
  assert.equal(fixture.taskCompleted(), true);
  const output = fixture.reports.join('\n');
  assert.doesNotMatch(output, new RegExp(connectorToken + '|' + secretPassword + '|session-[ab]'));
});

test('live acceptance retries cleanup in finally after its first task completion fails', async () => {
  const fixture = liveFixture({ failCompleteOnce: true });
  await assert.rejects(runAccessProvisioningAcceptance(local, backend, identities, fixture), /cleanup.*503/i);
  assert.deepEqual([...fixture.entitlements].sort(), [...fixture.original].sort());
  assert.equal(fixture.taskCompleted(), true);
});

test('persistence fingerprint contains only canonical source state', () => {
  const identity = { outcome: 'applied', entitlements: ['access', 'planner_tab_w'], sourceVersion: '42' };
  const result = accessProvisioningFingerprint(identity);
  assert.deepEqual(result, {
    sourceVersion: '42',
    fingerprint: createHash('sha256').update(JSON.stringify({
      sourceVersion: '42', entitlements: ['access', 'planner_tab_w'],
    })).digest('hex'),
  });
  assert.doesNotMatch(JSON.stringify(result), /token|password|cookie/i);
});

test('persistence snapshot replays the exact no-op receipt after a fresh read', async () => {
  const fixture = liveFixture();
  const snapshot = await createAccessProvisioningPersistenceSnapshot(local, backend, {
    fetchImpl: fixture.fetchImpl, randomId: () => 'persistence-key-0001',
  });
  assert.equal(snapshot.idempotencyKey, 'persistence-key-0001');
  assert.equal(snapshot.receiptId, '00000000-0000-4000-8000-000000000099');
  await verifyAccessProvisioningPersistenceSnapshot(local, backend, snapshot, {
    fetchImpl: fixture.fetchImpl, randomId: () => 'unused-valid-key-0001',
  });
  const probes = fixture.calls.filter(call => call.path === '/api/access-provisioning/commands');
  assert.equal(probes.length, 2);
  assert.equal(probes[0].headers.get('idempotency-key'), probes[1].headers.get('idempotency-key'));
  assert.doesNotMatch(JSON.stringify(snapshot), /token|password|cookie/i);
});
