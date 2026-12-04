import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../worker.mjs';

const origin = 'https://uat.example.test';

test('task views and personal creation use the actor session and bounded paging', async (t) => {
  const env = { SUPABASE_URL: 'https://supabase.example.test', SUPABASE_PUBLISHABLE_KEY: 'test' };
  const headers = { origin, cookie: '__Host-hamhang_session=test.jwt.token' };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.headers.authorization, 'Bearer test.jwt.token');
    calls.push([url.pathname.split('/').at(-1), JSON.parse(options.body)]);
    return Response.json({});
  });

  const request = (path, init = {}) => worker.fetch(new Request(origin + path, { headers, ...init }), env);
  for (const path of ['/api/tasks', '/api/tasks?active=1', '/api/tasks/completed', '/api/tasks/completed?page=2']) {
    assert.equal((await request(path)).status, 200, path);
  }
  for (const page of ['0', '-1', '1.5', '2foo', '2147483648']) {
    assert.equal((await request(`/api/tasks/completed?page=${page}`)).status, 400, page);
  }
  const create = (body) => request('/api/tasks/personal', { method: 'POST', body: JSON.stringify(body) });
  assert.equal((await create({ title: 'Private', owner_id: 'other-user' })).status, 201);
  assert.equal((await create({ title: 'Dated', description: 'Notes', planned_on: '2026-11-16' })).status, 201);
  assert.equal((await create({ title: 'Malformed date', planned_on: 'tomorrow' })).status, 400);
  assert.equal((await request('/api/tasks/completed', { headers: {} })).status, 401);
  assert.equal((await request('/api/tasks/personal', { headers: { origin }, method: 'POST' })).status, 401);
  assert.deepEqual(calls, [
    ['uat_tasks', {}], ['uat_tasks_active', {}], ['uat_tasks_completed', { requested_page: 1 }],
    ['uat_tasks_completed', { requested_page: 2 }],
    ['uat_personal_task_create', { task_title: 'Private', task_description: '', scheduled_date: null }],
    ['uat_personal_task_create', { task_title: 'Dated', task_description: 'Notes', scheduled_date: '2026-11-16' }],
  ]);
});

test('private API requires a session and browser posts require the same origin', async () => {
  const planner = await worker.fetch(new Request(origin + '/api/planner'), {});
  assert.equal(planner.status, 401);
  assert.equal(planner.headers.get('cache-control'), 'no-store');
  const crossSite = await worker.fetch(new Request(origin + '/api/login', {
    method: 'POST', headers: { origin: 'https://forms.example.test' }
  }), {});
  assert.equal(crossSite.status, 403);
});

test('logout revokes the current server session before clearing its cookie', async t => {
  const env = { APP_ENV: 'UAT', SUPABASE_URL: 'https://supabase.example.test', SUPABASE_PUBLISHABLE_KEY: 'test' };
  const cookie = '__Host-hamhang_session=test.jwt.token';
  const logout = (headers = { origin, cookie }) => worker.fetch(new Request(origin + '/api/logout', {
    method: 'POST', headers,
  }), env);
  let available = false;
  const upstream = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.pathname, '/rest/v1/rpc/uat_revoke_current_session');
    assert.equal(options.headers.authorization, 'Bearer test.jwt.token');
    assert.deepEqual(JSON.parse(options.body), {});
    return available ? Response.json(null) : Response.json({}, { status: 503 });
  });
  assert.equal((await logout({ origin: 'https://other.example.test', cookie })).status, 403);
  assert.equal(upstream.mock.callCount(), 0);
  const failed = await logout();
  assert.equal(failed.status, 502);
  assert.equal(failed.headers.has('set-cookie'), false);
  available = true;
  const done = await logout();
  assert.equal(done.status, 200);
  assert.match(done.headers.get('set-cookie'), /__Host-hamhang_session=;.*Max-Age=0/);
  assert.equal((await logout({ origin })).status, 200);
  assert.equal(upstream.mock.callCount(), 2);
});

test('Production without Hub SSO fails closed and legacy credential routes stay closed', async t => {
  const upstream = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Production legacy credential route reached Supabase');
  });
  const cookie = '__Host-hamhang_session=test.jwt.token';
  for (const environment of ['PROD', undefined, 'STAGING']) {
    const env = {
      ...(environment ? { APP_ENV: environment } : {}), APP_MODULES: 'planner', ACCOUNT_ACTIVATION_ENABLED: 'false',
      SUPABASE_URL: 'https://supabase-prod.example.test', SUPABASE_PUBLISHABLE_KEY: 'prod-test',
    };
    const logout = await worker.fetch(new Request(origin + '/api/logout', {
      method: 'POST', headers: { origin, cookie },
    }), env);
    assert.equal(logout.status, environment === 'PROD' ? 503 : 200, `logout ${environment ?? 'missing APP_ENV'}`);
    if (environment !== 'PROD') assert.match(logout.headers.get('set-cookie'), /__Host-hamhang_session=;.*Max-Age=0/);
    for (const [method, path, body] of [
      ['POST', '/api/login/activation', {}],
      ['POST', '/api/login/setup', {}],
      ['POST', '/api/login/credential', {}],
      ['GET', '/api/admin/users/password-history'],
      ['POST', '/api/admin/users/password-reset', {}],
    ]) {
      const response = await worker.fetch(new Request(origin + path, {
        method, headers: { origin, cookie }, ...(body ? { body: JSON.stringify(body) } : {}),
      }), env);
      assert.equal(response.status, environment === 'PROD' ? 503 : 404, `${environment ?? 'missing APP_ENV'} ${path}`);
    }
  }
  assert.equal(upstream.mock.callCount(), 0);
});

test('planner-only UAT closes the cash routes and still requires a planner session', async () => {
  const env = { APP_MODULES: 'planner' };
  for (const path of ['/cash', '/cash.html', '/cash.js', '/api/cash', '/api/cash/123/receipt']) {
    const response = await worker.fetch(new Request(origin + path), env);
    assert.equal(response.status, 404, path);
  }
  const planner = await worker.fetch(new Request(origin + '/api/planner'), env);
  assert.equal(planner.status, 401);
});

test('a production sheet poll is authenticated by the production database', async (t) => {
  const productionOrigin = 'https://planner.example.test';
  const env = {
    APP_ENV: 'PROD', APP_MODULES: 'planner', SUPABASE_URL: 'https://supabase-prod.example.test',
    SUPABASE_PUBLISHABLE_KEY: 'prod-fixture'
  };
  const token = 'a'.repeat(64);
  let configured = false;
  const poll = (authorization = '', config = env) => worker.fetch(new Request(
    productionOrigin + '/api/internal/task-sheet', {
      method: 'POST', headers: { authorization }, body: '{"after_event":5}'
    }
  ), config);
  const upstream = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.href, 'https://supabase-prod.example.test/rest/v1/rpc/uat_task_sheet_feed');
    assert.equal(options.headers.apikey, 'prod-fixture');
    assert.equal(options.headers.authorization, undefined);
    assert.deepEqual(JSON.parse(options.body), { sync_token: token, after_event: 5 });
    if (!configured) return Response.json({ code: 'PT401', message: 'task_sheet_forbidden' }, { status: 401 });
    return Response.json({ rows: [], events: [], last_event: 5 });
  });
  assert.equal((await poll()).status, 401);
  assert.equal((await poll('Bearer ' + token, { ...env, APP_MODULES: '' })).status, 503);
  assert.equal(upstream.mock.callCount(), 0);
  const unconfigured = await poll('Bearer ' + token);
  assert.equal(unconfigured.status, 401);
  assert.deepEqual(await unconfigured.json(), { error: 'task_sheet_forbidden' });
  configured = true;
  const authorized = await poll('Bearer ' + token);
  assert.equal(authorized.status, 200);
  assert.deepEqual(await authorized.json(), { rows: [], events: [], last_event: 5 });
});

test('planner exposes a hosted PostgREST conflict as HTTP 409', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    code: 'PT409', message: 'planner_conflict'
  }, { status: 409 }));
  const response = await worker.fetch(new Request(origin + '/api/planner', {
    method: 'PUT',
    headers: { origin, cookie: '__Host-hamhang_session=test.jwt.token' },
    body: JSON.stringify({ version: 0, tab: 'w', changes: { w: { upsert: [], remove: [] } } })
  }), { SUPABASE_URL: 'https://supabase.example.test', SUPABASE_PUBLISHABLE_KEY: 'test' });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: 'planner_conflict' });
});

test('username and email sign-in both set the same HTTP-only UAT session', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url.pathname, JSON.parse(options.body)]);
    if (url.pathname.endsWith('/uat_profile')) return Response.json({ username: 'admin', system_role: 'admin' });
    return Response.json({ access_token: 'test.session.token', expires_in: 60 });
  });
  const env = { SUPABASE_URL: 'https://supabase.example.test', SUPABASE_PUBLISHABLE_KEY: 'test' };
  for (const identifier of ['AdMiN', 'qa@example.test']) {
    const response = await worker.fetch(new Request(origin + '/api/login', {
      method: 'POST', headers: { origin }, body: JSON.stringify({ identifier, password: 'fixture' })
    }), env);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('set-cookie'), /__Host-hamhang_session=test\.session\.token;.*HttpOnly;.*Secure/);
  }
  assert.deepEqual(calls[0], ['/functions/v1/uat-accounts', { action: 'login', username: 'admin', password: 'fixture' }]);
  assert.deepEqual(calls[2], ['/auth/v1/token', { email: 'qa@example.test', password: 'fixture' }]);
});

test('activation login and password setup create no authenticated session', async (t) => {
  const secret = 'b'.repeat(64);
  const env = { APP_ENV: 'UAT', SUPABASE_URL: 'https://supabase.example.test', SUPABASE_PUBLISHABLE_KEY: 'test', SETUP_WORKER_KEY: secret };
  const code = 'HHC-0123456789ABCDEF01234567';
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.pathname, '/functions/v1/uat-accounts');
    assert.equal(options.headers['x-hamhang-setup-key'], secret);
    assert.match(options.headers['x-hamhang-setup-source'], /^[a-f0-9]{64}$/);
    const body = JSON.parse(options.body);
    calls.push(body);
    return Response.json(body.action === 'setup_probe' ? { setup_required: true } : { ok: true });
  });
  for (const [path, input, output] of [
    ['/api/login/activation', { identifier: ' Staff-uat ', activation_code: code }, { setup_required: true }],
    ['/api/login/setup', { identifier: 'Staff-uat', activation_code: code, new_password: 'Abc123!x' }, { ok: true }],
  ]) {
    const response = await worker.fetch(new Request(origin + path, {
      method: 'POST', headers: { origin, 'x-hamhang-setup-key': 'caller key', 'x-hamhang-setup-source': 'caller IP' }, body: JSON.stringify(input)
    }), env);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('set-cookie'), null);
    assert.deepEqual(await response.json(), output);
  }
  assert.deepEqual(calls, [
    { action: 'setup_probe', identifier: 'staff-uat', activation_code: code },
    { action: 'setup_complete', identifier: 'staff-uat', activation_code: code, new_password: 'Abc123!x' },
  ]);
});

test('first-password requests are throttled before reaching Supabase and preserve upstream retry time', async t => {
  const env = {
    APP_ENV: 'UAT', APP_MODULES: 'planner',
    SUPABASE_URL: 'https://supabase.example.test', SUPABASE_PUBLISHABLE_KEY: 'test',
    SETUP_WORKER_KEY: 'b'.repeat(64),
    SETUP_RATE_LIMIT: { limit: async ({ key }) => {
      assert.equal(key, '192.0.2.10');
      return { success: allowed };
    } },
  };
  let allowed = false;
  const upstream = t.mock.method(globalThis, 'fetch', async () => Response.json({ error: 'try_again_later' }, {
    status: 429, headers: { 'retry-after': '83' },
  }));
  const code = 'HHC-0123456789ABCDEF01234567';
  const request = (path, data) => worker.fetch(new Request(origin + path, {
    method: 'POST', headers: { origin, 'cf-connecting-ip': '192.0.2.10' }, body: JSON.stringify(data),
  }), env);

  const denied = await request('/api/login/setup', { identifier: 'staff-uat', activation_code: code, new_password: 'Abc123!x' });
  assert.equal(denied.status, 429);
  assert.equal(denied.headers.get('retry-after'), '60');
  const probe = await request('/api/login/activation', { identifier: 'staff-uat', activation_code: code });
  assert.equal(probe.status, 429);
  assert.equal(upstream.mock.callCount(), 0);

  allowed = true;
  const edged = await request('/api/login/activation', { identifier: 'staff-uat', activation_code: code });
  assert.equal(edged.status, 429);
  assert.equal(edged.headers.get('retry-after'), '83');
  assert.deepEqual(await edged.json(), { error: 'try_again_later' });
  assert.equal(upstream.mock.callCount(), 1);
});

test('password sign-in and activation use independent limits regardless of credential shape', async t => {
  const initialCode = 'HHC-0123456789ABCDEF01234567';
  const password = 'hHc-0123456789AbCdEf01234567';
  const rateChecks = [];
  let loginAllowed = true;
  let activationAllowed = false;
  const env = {
    APP_ENV: 'UAT', APP_MODULES: 'planner',
    SUPABASE_URL: 'https://supabase.example.test', SUPABASE_PUBLISHABLE_KEY: 'test',
    SETUP_WORKER_KEY: 'b'.repeat(64),
    LOGIN_RATE_LIMIT: { limit: async ({ key }) => {
      rateChecks.push(['login', key]);
      return { success: loginAllowed };
    } },
    SETUP_RATE_LIMIT: { limit: async ({ key }) => {
      rateChecks.push(['activation', key]);
      return { success: activationAllowed };
    } },
  };
  const upstream = t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    if (url.pathname.endsWith('/uat_profile')) return Response.json({ username: 'staff-uat' });
    const data = JSON.parse(body);
    if (data.action === 'setup_probe') return Response.json({ setup_required: true });
    assert.equal(data.password, password);
    return Response.json({ access_token: 'test.session.token' });
  });
  const request = (path, input) => worker.fetch(new Request(origin + path, {
    method: 'POST', headers: { origin, 'cf-connecting-ip': '192.0.2.10' }, body: JSON.stringify(input),
  }), env);
  const login = () => request('/api/login', { identifier: 'staff-uat', password });
  const activation = () => request('/api/login/activation', { identifier: 'staff-uat', activation_code: initialCode });

  assert.equal((await activation()).status, 429);
  assert.match((await login()).headers.get('set-cookie'), /__Host-hamhang_session=/);
  loginAllowed = false;
  activationAllowed = true;
  const denied = await login();
  assert.equal(denied.status, 429);
  assert.equal(denied.headers.get('retry-after'), '60');
  const verified = await activation();
  assert.deepEqual(await verified.json(), { setup_required: true });
  assert.equal(verified.headers.get('set-cookie'), null);
  assert.deepEqual(rateChecks, ['activation','login','login','activation'].map(mode => [mode,'192.0.2.10']));
  assert.equal(upstream.mock.callCount(), 3);
});

test('password reset and its history use the actor session and the protected database procedures', async (t) => {
  const target = '00000000-0000-4000-8000-000000000002';
  const calls = [];
  const env = { APP_ENV: 'UAT', APP_MODULES: 'planner', SUPABASE_URL: 'https://supabase.example.test',
    SUPABASE_PUBLISHABLE_KEY: 'test', SETUP_WORKER_KEY: 'a'.repeat(64), SETUP_RATE_LIMIT: { limit: () => ({ success: true }) } };
  const headers = { origin, cookie: '__Host-hamhang_session=test.jwt.token' };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.headers.authorization, 'Bearer test.jwt.token');
    calls.push([url.pathname, JSON.parse(options.body)]);
    return Response.json({});
  });
  const reset = await worker.fetch(new Request(origin + '/api/admin/users/password-reset', {
    method: 'POST', headers, body: JSON.stringify({ target_id: target })
  }), env);
  assert.equal(reset.status, 200);
  assert.equal((await worker.fetch(new Request(origin + '/api/admin/users/password-history', { headers }), env)).status, 200);
  assert.deepEqual(calls, [
    ['/rest/v1/rpc/uat_account_reset_password', { target_id: target }],
    ['/rest/v1/rpc/uat_admin_password_history', {}],
  ]);
});

test('an admin cannot revoke credentials when the activation path is unavailable', async t => {
  const target = '00000000-0000-4000-8000-000000000002';
  const headers = { origin, cookie: '__Host-hamhang_session=test.jwt.token' };
  const base = { APP_ENV: 'UAT', APP_MODULES: 'planner', SUPABASE_URL: 'https://supabase.example.test',
    SUPABASE_PUBLISHABLE_KEY: 'test', SETUP_RATE_LIMIT: { limit: () => ({ success: true }) } };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url.pathname);
    return Response.json(url.pathname.endsWith('uat_profile') ? { system_role: 'admin' } : {});
  });
  for (const config of [{}, { SETUP_WORKER_KEY: 'a'.repeat(64), ACCOUNT_ACTIVATION_ENABLED: 'false' },
    { SETUP_WORKER_KEY: 'a'.repeat(64), SETUP_RATE_LIMIT: undefined }]) {
    const env = { ...base, ...config };
    const reset = await worker.fetch(new Request(origin + '/api/admin/users/password-reset', {
      method: 'POST', headers, body: JSON.stringify({ target_id: target })
    }), env);
    assert.equal(reset.status, 503);
    assert.deepEqual(await reset.json(), { error: 'account_unavailable' });
    const profile = await worker.fetch(new Request(origin + '/api/me', { headers }), env);
    assert.equal((await profile.json()).can_reset_password, false);
  }
  const configured = { ...base, SETUP_WORKER_KEY: 'a'.repeat(64) };
  const profile = await worker.fetch(new Request(origin + '/api/me', { headers }), configured);
  assert.equal((await profile.json()).can_reset_password, true);
  assert.deepEqual(calls, Array(4).fill('/rest/v1/rpc/uat_profile'));
});

test('the user control page is available only with an administrator session', async (t) => {
  const assetPaths = [];
  const env = {
    SUPABASE_URL: 'https://supabase.example.test', SUPABASE_PUBLISHABLE_KEY: 'test',
    ASSETS: { fetch: request => {
      assetPaths.push(new URL(request.url).pathname);
      return new Response('User controls');
    } }
  };
  const paths = ['/admin', '/admin.html', '/admin/', '/admin/index', '/admin/index.html'];
  for (const path of paths) {
    const guest = await worker.fetch(new Request(origin + path), env);
    assert.equal(guest.status, 303, path);
    assert.equal(guest.headers.get('location'), origin + '/', path);
    assert.equal(guest.headers.get('cache-control'), 'no-store', path);
  }
  assert.deepEqual(assetPaths, []);
  let systemRole = 'user';
  t.mock.method(globalThis, 'fetch', async () => Response.json({ system_role: systemRole }));
  const request = path => new Request(origin + path, { headers: { cookie: '__Host-hamhang_session=fixture' } });
  for (const path of paths) {
    const ordinary = await worker.fetch(request(path), env);
    assert.equal(ordinary.status, 303, path);
    assert.equal(ordinary.headers.get('location'), origin + '/', path);
  }
  assert.deepEqual(assetPaths, []);
  systemRole = 'co_admin';
  for (const path of paths) {
    const allowed = await worker.fetch(request(path), env);
    assert.equal(allowed.status, 200, path);
    assert.equal(allowed.headers.get('cache-control'), 'no-store', path);
    assert.match(await allowed.text(), /id="account-list"/, path);
  }
  assert.deepEqual(assetPaths, []);
  const head = await worker.fetch(new Request(origin + '/admin', {
    method: 'HEAD', headers: { cookie: '__Host-hamhang_session=fixture' }
  }), env);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('cache-control'), 'no-store');
  assert.equal((await head.arrayBuffer()).byteLength, 0);
});

test('planner routes forward the requested tab and surface server denials', async (t) => {
  const forwarded = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    forwarded.push([url.pathname.split('/').at(-1), JSON.parse(options.body).active_tab]);
    return Response.json({ code: '42501', message: 'planner_tab_forbidden' }, { status: 403 });
  });
  const env = { SUPABASE_URL: 'https://supabase.example.test', SUPABASE_PUBLISHABLE_KEY: 'test' };
  const headers = { origin, cookie: '__Host-hamhang_session=test.jwt.token' };
  for (const [path, init] of [
    ['/api/planner?tab=k&from=2026-11-16&to=2026-11-22', { headers }],
    ['/api/planner/export?tab=k&from=2026-11-16&to=2026-11-22&table=w', { headers }],
    ['/api/planner', { headers, method: 'PUT', body: JSON.stringify({ version: 0, changes: { w: { upsert: [], remove: [] } }, tab: 'k' }) }],
  ]) {
    const response = await worker.fetch(new Request(origin + path, init), env);
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'planner_tab_forbidden' });
  }
  assert.deepEqual(forwarded, [
    ['uat_planner_slice','k'], ['uat_planner_slice','k'], ['uat_planner_patch','k']
  ]);
});

test('planner export only delivers the permitted collection for the requested window', async (t) => {
  const work = [{ id: 'shared-work' }];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.pathname, '/rest/v1/rpc/uat_planner_slice');
    assert.deepEqual(JSON.parse(options.body), {
      active_tab: 'w', starts_on: '2026-11-16', ends_on: '2026-11-22',
    });
    return Response.json({ state: { w: work }, export_tables: ['w'] });
  });
  const env = { SUPABASE_URL: 'https://supabase.example.test', SUPABASE_PUBLISHABLE_KEY: 'test' };
  const headers = { cookie: '__Host-hamhang_session=test.jwt.token' };
  const path = origin + '/api/planner/export?tab=w&from=2026-11-16&to=2026-11-22&table=';
  const allowed = await worker.fetch(new Request(path + 'w', { headers }), env);
  assert.equal(allowed.status, 200);
  assert.deepEqual(await allowed.json(), { state: { w: work }, context: { channels: [], people: [], templates: [] } });
  assert.equal((await worker.fetch(new Request(path + 'o', { headers }), env)).status, 403);
  assert.equal((await worker.fetch(new Request(origin + '/api/planner', { headers }), env)).status, 400);
});

test('bulk account updates forward the actor’s session and requested changes to one RPC', async (t) => {
  const user = '00000000-0000-4000-8000-000000000002';
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.match(url.pathname, /\/uat_admin_bulk_planner_access$/);
    assert.equal(options.headers.authorization, 'Bearer test.jwt.token');
    assert.deepEqual(JSON.parse(options.body), {
      target_ids: [user], access_action: 'revoke_tabs', requested_tabs: ['k']
    });
    return Response.json({ updated_count: 1 });
  });
  const response = await worker.fetch(new Request(origin + '/api/admin/users/bulk', {
    method: 'PUT',
    headers: { origin, cookie: '__Host-hamhang_session=test.jwt.token' },
    body: JSON.stringify({ target_ids: [user], action: 'revoke_tabs', planner_tabs: ['k'] })
  }), { SUPABASE_URL: 'https://supabase.example.test', SUPABASE_PUBLISHABLE_KEY: 'test' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { updated_count: 1 });
});

test('Hub-managed access denies every legacy mutation before reading the body or calling upstream', async t => {
  const upstream = t.mock.method(globalThis, 'fetch', () => {
    throw new Error('legacy account upstream called');
  });
  const env = { ACCESS_PROVISIONING_MANAGED: 'true' };
  let bodyReads = 0;
  for (const [method, path] of [
    ['POST', '/api/admin/users'],
    ['PUT', '/api/admin/users'],
    ['PUT', '/api/admin/users/bulk'],
  ]) {
    for (const actor of ['primary-admin', 'co-admin']) {
      const request = new Request(origin + path, {
        method, headers: { origin, cookie: '__Host-hamhang_session=' + actor },
        body: 'invalid JSON',
      });
      const stream = request.body;
      Object.defineProperty(request, 'body', { get() { bodyReads++; return stream; } });
      const response = await worker.fetch(request, env);
      assert.equal(response.status, 403, method + ' ' + path + ' (' + actor + ')');
      assert.deepEqual(await response.json(), { error: 'access_managed_by_hub' });
    }
  }
  assert.equal(bodyReads, 0);
  assert.equal(upstream.mock.callCount(), 0);
});

test('unmanaged legacy account mutations retain their actor, upstream payloads and response', async t => {
  const target = '00000000-0000-4000-8000-000000000002';
  const env = { ACCESS_PROVISIONING_MANAGED: 'TRUE', SUPABASE_URL: 'https://supabase.example.test',
    SUPABASE_PUBLISHABLE_KEY: 'test' };
  const headers = { origin, cookie: '__Host-hamhang_session=test.jwt.token' };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url.pathname, options.headers.authorization, JSON.parse(options.body)]);
    return Response.json({ fixture: true });
  });
  const create = { username: 'synthetic', full_name: 'Synthetic user', department: 'Fixture' };
  const update = { target_id: target, changes: { can_assign_tasks: true } };
  const bulk = { target_ids: [target], action: 'revoke_tabs', planner_tabs: ['k'] };
  for (const [method, suffix, payload, status] of [
    ['POST', '', create, 201], ['PUT', '', update, 200], ['PUT', '/bulk', bulk, 200],
  ]) {
    const response = await worker.fetch(new Request(origin + '/api/admin/users' + suffix, {
      method, headers, body: JSON.stringify(payload),
    }), env);
    assert.equal(response.status, status);
    assert.equal(await response.text(), '{"fixture":true}');
  }
  assert.deepEqual(calls, [
    ['/functions/v1/uat-accounts', 'Bearer test.jwt.token', { ...create, action: 'create' }],
    ['/rest/v1/rpc/uat_admin_update_user', 'Bearer test.jwt.token', update],
    ['/rest/v1/rpc/uat_admin_bulk_planner_access', 'Bearer test.jwt.token',
      { target_ids: [target], access_action: 'revoke_tabs', requested_tabs: ['k'] }],
  ]);
});

test('managed access preserves roster, credential recovery and team-group routes', async t => {
  const target = '00000000-0000-4000-8000-000000000002';
  const group = '00000000-0000-4000-8000-000000000003';
  const env = { ACCESS_PROVISIONING_MANAGED: 'true', APP_ENV: 'UAT', APP_MODULES: 'planner',
    SUPABASE_URL: 'https://supabase.example.test', SUPABASE_PUBLISHABLE_KEY: 'test',
    SETUP_WORKER_KEY: 'a'.repeat(64), SETUP_RATE_LIMIT: { limit: () => ({ success: true }) } };
  const headers = { origin, cookie: '__Host-hamhang_session=test.jwt.token' };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.headers.authorization, 'Bearer test.jwt.token');
    calls.push([url.pathname.split('/').at(-1), JSON.parse(options.body)]);
    return Response.json({});
  });
  for (const [method, path, payload, status] of [
    ['GET', '/users', undefined, 200],
    ['GET', '/people', undefined, 200],
    ['GET', '/users/password-history', undefined, 200],
    ['POST', '/users/password-reset', { target_id: target }, 200],
    ['GET', '/team-groups', undefined, 200],
    ['POST', '/team-groups', { name: 'Synthetic group', member_ids: [target] }, 201],
    ['PUT', '/team-groups', { id: group, name: 'Renamed group', member_ids: [] }, 200],
    ['DELETE', '/team-groups', { id: group }, 200],
  ]) {
    const response = await worker.fetch(new Request(origin + '/api/admin' + path, {
      method, headers, body: JSON.stringify(payload),
    }), env);
    assert.equal(response.status, status, method + ' ' + path);
  }
  assert.deepEqual(calls, [
    ['uat_admin_users', {}],
    ['uat_admin_people', {}],
    ['uat_admin_password_history', {}],
    ['uat_account_reset_password', { target_id: target }],
    ['uat_admin_team_groups', {}],
    ['uat_admin_save_team_group', { target_id: null, group_name: 'Synthetic group', member_ids: [target] }],
    ['uat_admin_save_team_group', { target_id: group, group_name: 'Renamed group', member_ids: [] }],
    ['uat_admin_delete_team_group', { target_id: group }],
  ]);
});

test('the session profile exposes the managed-mode boolean without provisioning configuration', async t => {
  const profile = { user_id: 'synthetic', system_role: 'co_admin' };
  t.mock.method(globalThis, 'fetch', async () => Response.json(profile));
  const env = { SUPABASE_URL: 'https://supabase.example.test', SUPABASE_PUBLISHABLE_KEY: 'test',
    ACCESS_PROVISIONING_TOKEN: 'fixture-connector-token' };
  const request = () => new Request(origin + '/api/me', {
    headers: { cookie: '__Host-hamhang_session=test.jwt.token' },
  });
  for (const configured of ['true', 'false', undefined]) {
    const response = await worker.fetch(request(), { ...env, ACCESS_PROVISIONING_MANAGED: configured });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ...profile, access_managed: configured === 'true', can_reset_password: false });
  }
});

