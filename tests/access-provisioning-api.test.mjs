import assert from 'node:assert/strict';
import { timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import worker from '../worker.mjs';

const base = 'http://127.0.0.1:56533/api/access-provisioning';
const serviceToken = 'synthetic-connector-bearer';
const publishableKey = 'synthetic-publishable-key';
const backend = 'http://127.0.0.1:56541';
const env = {
  APP_ENV: 'UAT', APP_MODULES: 'planner', ACCESS_PROVISIONING_MANAGED: 'true',
  ACCESS_PROVISIONING_TOKEN: serviceToken, SUPABASE_URL: backend, SUPABASE_PUBLISHABLE_KEY: publishableKey,
};
const requestHeaders = { authorization: `Bearer ${serviceToken}` };
const subject = 'พนักงาน + 😀';
const targetId = '10000000-0000-4000-8000-000000000001';
const receiptId = '10000000-0000-4000-8000-000000000002';
const idempotencyKey = 'synthetic-request:1';
const command = { type: 'assign_role', externalSubject: subject, role: 'planner_tab_w', expectedVersion: 'opaque:1' };
const catalog = {
  applicationId: 'production',
  assignmentModel: 'multi_entitlement',
  capabilities: ['read_actual', 'assign_role', 'revoke_role', 'managed_mode_enforced'],
  entitlements: [
    { key: 'access', label: 'เข้าใช้ Production Line', risk: 'sensitive' },
    { key: 'co_admin', label: 'ผู้ดูแลร่วม Production Line', risk: 'privileged' },
    { key: 'planner_access', label: 'เข้าใช้ Planner', risk: 'sensitive' },
    { key: 'workflow_planner', label: 'สร้าง Workflow ผ่านคำขอ Creator', risk: 'sensitive' },
    { key: 'planner_admin', label: 'ผู้ดูแล Planner', risk: 'privileged' },
    { key: 'assign_tasks', label: 'มอบหมายงานทั่วไป', risk: 'sensitive' },
    { key: 'planner_tab_l', label: 'Planner · รายการ', risk: 'standard' },
    { key: 'planner_tab_c', label: 'Planner · ปฏิทิน', risk: 'standard' },
    { key: 'planner_tab_s', label: 'Planner · สรุปรายเดือน', risk: 'standard' },
    { key: 'planner_tab_d', label: 'Planner · เสร็จแล้ว', risk: 'standard' },
    { key: 'planner_tab_w', label: 'Planner · วางแผนงาน / Workflow / Review', risk: 'sensitive' },
    { key: 'planner_tab_e', label: 'Planner · แพลนงานตัด', risk: 'sensitive' },
    { key: 'planner_tab_ec', label: 'Planner · แพลนงานตัด (ปฏิทิน)', risk: 'sensitive' },
    { key: 'planner_tab_k', label: 'Planner · KPI ทีมงาน', risk: 'sensitive' },
    { key: 'planner_tab_tm', label: 'Planner · ทีมงานทั้งหมด', risk: 'sensitive' },
  ],
};

function request(path, options = {}, overrides = {}) {
  return worker.fetch(new Request(base + path, { headers: requestHeaders, ...options }), { ...env, ...overrides });
}

function post(payload, key = idempotencyKey, headers = {}, overrides = {}) {
  return request('/commands', {
    method: 'POST', headers: { ...requestHeaders, ...(key === null ? {} : { 'idempotency-key': key }), ...headers },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  }, overrides);
}

function source(t, reply) {
  return t.mock.method(globalThis, 'fetch', async (url, options) => {
    return reply(new URL(url), { ...options, headers: new Headers(options.headers), body: JSON.parse(options.body) });
  });
}

function cryptoShim(t) {
  // Node SubtleCrypto lacks the Workers extension. Use Node's native comparison in the direct Worker tests.
  Object.defineProperty(crypto.subtle, 'timingSafeEqual', {
    configurable: true, value: timingSafeEqual,
  });
  t.after(() => { delete crypto.subtle.timingSafeEqual; });
}

function securityHeaders(response) {
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('set-cookie'), null);
}

test('Worker serves the exact gated catalog after an independent database readiness check', async t => {
  cryptoShim(t);
  let readiness = Response.json({ managed: true });
  const ready = source(t, (url, options) => {
    assert.equal(url.href, backend + '/rest/v1/rpc/uat_access_provisioning_status');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.get('apikey'), publishableKey);
    assert.equal(options.headers.get('authorization'), `Bearer ${publishableKey}`);
    assert.equal(options.headers.get('x-access-provisioning-token'), serviceToken);
    assert.equal(options.headers.get('cookie'), null);
    assert.deepEqual(options.body, {});
    return readiness;
  });
  const response = await request('/catalog');
  assert.equal(response.status, 200);
  securityHeaders(response);
  assert.deepEqual(await response.json(), catalog);
  const unavailableStatuses = [
    ['unmanaged', Response.json({ managed: false })],
    ['malformed managed type', Response.json({ managed: 'true' })],
    ['failed HTTP status', Response.json({ managed: true }, { status: 503 })],
    ['database bearer rejection', Response.json({ code: 'PT403', message: 'internal status check' }, { status: 403 })],
  ];
  for (const [reason, unavailable] of unavailableStatuses) {
    readiness = unavailable;
    const rejected = await request('/catalog');
    assert.equal(rejected.status, 503, reason);
    securityHeaders(rejected);
    assert.deepEqual(await rejected.json(), { error: 'access_provisioning_unavailable' });
  }
  assert.equal(ready.mock.callCount(), 5);
});

test('managed configuration is mandatory and service credentials protect every route', async t => {
  cryptoShim(t);
  const upstream = source(t, () => Response.json({ managed: true }));
  for (const overrides of [
    { ACCESS_PROVISIONING_MANAGED: undefined }, { ACCESS_PROVISIONING_MANAGED: true },
    { ACCESS_PROVISIONING_TOKEN: undefined }, { SUPABASE_URL: undefined }, { SUPABASE_PUBLISHABLE_KEY: undefined },
  ]) {
    const response = await request('/catalog', {}, overrides);
    assert.equal(response.status, 503);
    securityHeaders(response);
  }
  for (const [path, method] of [['/catalog', 'GET'], ['/identities/alice', 'GET'], ['/commands', 'POST']]) {
    for (const authorization of [undefined, `Basic ${serviceToken}`, 'Bearer bad', `Bearer ${serviceToken}, Bearer ${serviceToken}`]) {
      const headers = { cookie: 'hamhang_dev_session=unrelated' };
      if (authorization) headers.authorization = authorization;
      const response = await request(path, { method, headers });
      assert.equal(response.status, 401);
      securityHeaders(response);
      assert((await response.text()).includes(serviceToken) === false);
    }
  }
  assert.equal(upstream.mock.callCount(), 0);
});

test('bearer verification compares fixed-size SHA-256 buffers even for an unequal-length token', async t => {
  cryptoShim(t);
  const buffers = [];
  Object.defineProperty(crypto.subtle, 'timingSafeEqual', {
    configurable: true,
    value: (provided, expected) => {
      buffers.push([provided.byteLength, expected.byteLength]);
      return timingSafeEqual(new Uint8Array(provided), new Uint8Array(expected));
    },
  });
  source(t, () => Response.json({ managed: true }));
  assert.equal((await request('/catalog', { headers: { authorization: 'Bearer x' } })).status, 401);
  assert.equal((await request('/catalog')).status, 200);
  assert.deepEqual(buffers, [[32, 32], [32, 32]]);
});

test('native Workerd accepts the configured bearer with its SubtleCrypto extension', async t => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: root,
    compatibilityDate: '2026-11-15',
    bindings: { ACCESS_PROVISIONING_MANAGED: 'true', ACCESS_PROVISIONING_TOKEN: serviceToken },
    modules: [
      { type: 'ESModule', path: join(root, 'access-provisioning-test-entry.mjs'), contents: `
        import { accessProvisioningApi } from './access-provisioning-api.mjs';
        const database = { status: () => ({ managed: true }) };
        export default { fetch(request, env) {
          return accessProvisioningApi(request, env, { pathname: new URL(request.url).pathname, database });
        } };
      ` },
      { type: 'ESModule', path: join(root, 'access-provisioning-api.mjs') },
    ],
  }));
  t.after(() => runtime.dispose());
  const nativeWorker = await runtime.getWorker();
  const rejected = await nativeWorker.fetch(base + '/catalog', { headers: { authorization: 'Bearer wrong' } });
  assert.equal(rejected.status, 401);
  const accepted = await nativeWorker.fetch(base + '/catalog', { headers: requestHeaders });
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), catalog);
});

test('identity readback decodes one canonical UTF-8 path segment and returns only public fields', async t => {
  cryptoShim(t);
  const lookup = source(t, (url, { body }) => {
    assert.equal(url.pathname, '/rest/v1/rpc/uat_access_provisioning_identity');
    assert.equal(body.external_subject, subject);
    return Response.json({ outcome: 'applied', sourceVersion: '19', entitlements: ['access', 'planner_tab_w'],
      userId: targetId, credential: serviceToken });
  });
  const response = await request('/identities/' + encodeURIComponent(subject));
  assert.equal(response.status, 200);
  securityHeaders(response);
  assert.deepEqual(await response.json(), { outcome: 'applied', entitlements: ['access', 'planner_tab_w'], sourceVersion: '19' });
  for (const invalid of ['', 'alice/extra', 'alice%2Fextra', '%61lice', 'alice%2b', 'alice%00', 'alice%7F', 'alice%C2%80',
    '%20alice', 'alice%20', '%C0%AF', '%E0%A4%A', '%ED%A0%80', 'a'.repeat(161)]) {
    const rejected = await request('/identities/' + invalid);
    assert.equal(rejected.status, 422, invalid);
    securityHeaders(rejected);
  }
  assert.equal(lookup.mock.callCount(), 1);
});

test('catalog and identity reject a GET body, and each known route rejects unsupported methods', async t => {
  cryptoShim(t);
  const upstream = source(t, () => Response.json({ managed: true }));
  for (const path of ['/catalog', '/identities/alice']) {
    assert.equal((await request(path, { headers: { ...requestHeaders, 'content-length': '1' } })).status, 422);
    // The JS Request constructor forbids GET bodies. Model an incoming stream as seen by the Worker.
    const incoming = new Request(base + path, { method: 'POST', headers: requestHeaders, body: 'x' });
    Object.defineProperty(incoming, 'method', { value: 'GET' });
    assert.equal((await worker.fetch(incoming, env)).status, 422);
    assert.equal((await request(path, { method: 'PUT' })).status, 405);
  }
  assert.equal((await request('/commands')).status, 405);
  assert.equal(upstream.mock.callCount(), 0);
});

test('command validation rejects invalid or extra fields, malformed JSON and invalid idempotency keys', async t => {
  cryptoShim(t);
  const upstream = source(t, () => Response.json({}));
  for (const invalid of [
    'null', '[]', '{', JSON.stringify(command).replace('"role":', '"role":"access","role":'),
    { ...command, extra: true }, { type: command.type },
    { ...command, type: 'rewrite_role' }, { ...command, role: 'planner_person_id' },
    { ...command, role: 'workflow_planner' }, { ...command, type: 'revoke_role', role: 'workflow_planner' },
    { ...command, externalSubject: 'staff/one' }, { ...command, externalSubject: 'staff\n' },
    { ...command, externalSubject: '.' }, { ...command, externalSubject: '..' },
    { ...command, externalSubject: ' staff' }, { ...command, externalSubject: '\ud800' },
    { ...command, externalSubject: '😀'.repeat(161) },
    { ...command, expectedVersion: 0 }, { ...command, expectedVersion: '' },
    { ...command, expectedVersion: 'x'.repeat(81) }, { ...command, expectedVersion: 'version\n' },
    { ...command, expectedVersion: 'ไทย' },
  ]) {
    assert.equal((await post(invalid)).status, 422, JSON.stringify(invalid));
  }
  for (const invalid of [null, 'a'.repeat(15), 'a'.repeat(129), 'synthetic/key:000', 'synthetic key:000']) {
    assert.equal((await post(command, invalid)).status, 422, invalid);
  }
  assert.equal(upstream.mock.callCount(), 0);
});

test('a revoke with canonical escaped characters and maximum-size fields reaches the adapter intact', async t => {
  cryptoShim(t);
  const externalSubject = 'a'.repeat(154) + String.raw`\" : x`;
  const expectedVersion = 'v'.repeat(80);
  const idempotencyKey = 'q'.repeat(128);
  source(t, (_url, { body }) => {
    assert.deepEqual(body, {
      command_type: 'revoke_role', external_subject: externalSubject, entitlement_key: 'co_admin',
      expected_version: expectedVersion, idempotency_key: idempotencyKey,
    });
    return Response.json({ outcome: 'applied', receiptId, sourceVersion: '11' });
  });
  const response = await post({ type: 'revoke_role', externalSubject, role: 'co_admin', expectedVersion }, idempotencyKey,
    { origin: 'https://hub.example.test' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { outcome: 'applied', receiptId, sourceVersion: '11' });
});

test('command body limit counts streamed UTF-8 bytes and checks oversized declarations', async t => {
  cryptoShim(t);
  const upstream = source(t, () => Response.json({ outcome: 'already_applied', receiptId, sourceVersion: '1', changed: false }));
  const payload = JSON.stringify(command);
  const padding = ' '.repeat(65536 - Buffer.byteLength(payload));
  assert.equal((await post(payload + padding)).status, 200);
  assert.equal((await post(payload + padding + ' ')).status, 413);
  assert.equal((await post(command, idempotencyKey, { 'content-length': '65537' })).status, 413);
  const chunk = new TextEncoder().encode('ก'.repeat(12_000));
  const body = new ReadableStream({ start(controller) {
    controller.enqueue(chunk);
    controller.enqueue(chunk);
    controller.close();
  } });
  assert.equal((await request('/commands', {
    method: 'POST', body, duplex: 'half', headers: { ...requestHeaders, 'idempotency-key': idempotencyKey },
  })).status, 413);
  assert.equal(upstream.mock.callCount(), 1);
});

test('command crosses the real Worker route without browser origin or cookie and disconnects only changed targets', async t => {
  cryptoShim(t);
  const states = [
    { outcome: 'applied', changed: true, disconnectUserId: targetId },
    { outcome: 'already_applied', changed: false, disconnectUserId: targetId },
    { outcome: 'applied', changed: false, disconnectUserId: targetId },
    { outcome: 'applied', changed: true, disconnectUserId: 'invalid-uuid' },
  ];
  source(t, (url, options) => {
    assert.equal(url.pathname, '/rest/v1/rpc/uat_access_provisioning_command');
    assert.equal(options.headers.get('x-access-provisioning-token'), serviceToken);
    assert.equal(options.headers.get('origin'), null);
    assert.deepEqual(options.body, { command_type: command.type, external_subject: subject,
      entitlement_key: command.role, expected_version: command.expectedVersion, idempotency_key: idempotencyKey });
    return Response.json({ ...states.shift(), receiptId, sourceVersion: '10', private: serviceToken });
  });
  const disconnected = [];
  const PLANNER_SYNC = { getByName: () => ({ disconnect: value => disconnected.push(value) }) };
  for (const outcome of ['applied', 'already_applied', 'applied', 'applied']) {
    const response = await post(command, idempotencyKey, {}, { PLANNER_SYNC });
    assert.equal(response.status, 200);
    securityHeaders(response);
    assert.deepEqual(await response.json(), { outcome, receiptId, sourceVersion: '10' });
  }
  assert.deepEqual(disconnected, [{ userIds: [targetId] }]);
});

test('source failures and unusable replies produce safe errors without leaking a token or PostgREST internals', async t => {
  cryptoShim(t);
  const rawMessage = `private query failed: ${serviceToken}`;
  const responses = [
    [403, () => Response.json({ code: 'PT403', message: rawMessage }, { status: 403 })],
    [404, () => Response.json({ code: 'PT404', message: rawMessage }, { status: 404 })],
    [409, () => Response.json({ code: 'PT409', message: rawMessage }, { status: 409 })],
    [422, () => Response.json({ code: 'PT422', message: rawMessage }, { status: 422 })],
    [503, () => Response.json({ code: 'PGRST202', message: rawMessage }, { status: 404 })],
    [503, () => Response.json({ code: 'PT503', message: rawMessage }, { status: 503 })],
    [503, () => Response.json({ managed: false, message: rawMessage })],
    [503, () => Response.json({ outcome: 'applied', entitlements: ['unsupported'], sourceVersion: '1' })],
    [503, () => { throw new Error(rawMessage); }],
  ];
  let reply;
  source(t, () => reply());
  const log = t.mock.method(console, 'error', () => {});
  const warn = t.mock.method(console, 'warn', () => {});
  for (const [index, [status, result]] of responses.entries()) {
    reply = result;
    const response = await request(index === 6 ? '/catalog' : '/identities/alice');
    assert.equal(response.status, status);
    securityHeaders(response);
    const payload = await response.text();
    assert.equal(payload.includes(serviceToken), false);
    assert.equal(payload.includes('private query'), false);
  }
  assert.equal(log.mock.callCount(), 0);
  assert.equal(warn.mock.callCount(), 0);
});

for (const status of [200, 409]) {
  test(`oversized streamed source reply with status ${status} is stopped and becomes a sanitized 503`, async t => {
    cryptoShim(t);
    let cancelled = false;
    source(t, () => {
      const fields = status === 200
        ? { outcome: 'applied', entitlements: ['access'], sourceVersion: '1' }
        : { code: 'PT409' };
      const encoder = new TextEncoder();
      const padding = encoder.encode('a'.repeat(40_000));
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(JSON.stringify(fields).slice(0, -1) + ',"private":"'));
          controller.enqueue(padding);
          controller.enqueue(padding);
          controller.enqueue(encoder.encode('"}'));
          controller.close();
        },
        cancel() { cancelled = true; },
      });
      return new Response(stream, { status });
    });
    const response = await request('/identities/alice');
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'access_provisioning_unavailable' });
    securityHeaders(response);
    assert.equal(cancelled, true);
  });
}

test('identity readback permits all distinct catalog keys and rejects repeated entitlement keys', async t => {
  cryptoShim(t);
  let entitlements = catalog.entitlements.map(({ key }) => key);
  source(t, () => Response.json({ outcome: 'applied', sourceVersion: '1', entitlements }));
  const valid = await request('/identities/alice');
  assert.equal(valid.status, 200);
  assert.deepEqual(await valid.json(), { outcome: 'applied', sourceVersion: '1', entitlements });
  for (const invalid of [['access', 'access'], [...entitlements, 'access']]) {
    entitlements = invalid;
    const response = await request('/identities/alice');
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'access_provisioning_unavailable' });
    securityHeaders(response);
  }
});
