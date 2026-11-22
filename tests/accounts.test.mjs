import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { runInNewContext } from 'node:vm';
import { PGlite } from '@electric-sql/pglite';

const db = new PGlite();
const account = index => '00000000-0000-4000-8000-' + String(index).padStart(12, '0');
const admin = account(1);
const team = account(2);
const coAdmin = account(3);
const spare = account(4);
const migration = new URL('../supabase/migrations/20261115110119_uat_account_control.sql', import.meta.url);

async function call(role, actor, name, ...args) {
  const params = args.map((_, index) => '$' + (index + 1)).join(', ');
  return db.transaction(async tx => {
    await tx.exec('set local role ' + role);
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [actor ?? '']);
    const result = await tx.query('select public.' + name + '(' + params + ') as value', args);
    return result.rows[0].value;
  });
}

const rpc = (actor, name, ...args) => call('authenticated', actor, name, ...args);

before(async () => {
  await db.exec(`
    create schema auth;
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create table auth.users(id uuid primary key, email text not null unique);
    create function auth.uid() returns uuid language sql stable
      as 'select nullif(current_setting(''request.jwt.claim.sub'', true), '''')::uuid';
  `);
  await db.exec(await readFile(new URL('../supabase/clip-planner-uat.sql', import.meta.url), 'utf8'));
  await db.query('insert into auth.users values ($1,$2),($3,$4),($5,$6),($7,$8)', [
    admin, 'owner@example.test', team, 'member@example.test', coAdmin, 'delegate@example.test',
    spare, 'new@example.test'
  ]);
  await db.query(`
    insert into public.uat_members(user_id, full_name, department, planner_role, planner_person_id)
    values ($1,'Owner','Production','admin',null), ($2,'Member','Production','team','legacy-person')
  `, [admin, team]);
  await db.exec(await readFile(migration, 'utf8'));
  await db.query(`
    insert into public.uat_members(user_id, username, full_name, department, system_role)
    values ($1,'delegate','Delegate','Production','co_admin')
  `, [coAdmin]);
});

after(() => db.close());

test('bootstrap reserves one admin and conceals username-to-email resolution from app users', async () => {
  const profile = await rpc(admin, 'uat_profile');
  assert.equal(profile.username, 'admin');
  assert.equal(profile.system_role, 'admin');
  assert.equal((await rpc(team, 'uat_profile')).username, 'legacy-person');
  for (const role of ['anon', 'authenticated']) {
    await assert.rejects(call(role, team, 'uat_username_email', 'admin'), { code: '42501' });
  }
  assert.equal(await call('service_role', null, 'uat_username_email', ' ADMIN '), 'owner@example.test');
  await assert.rejects(rpc(team, 'uat_admin_users'), { code: '42501' });
  assert.ok((await rpc(coAdmin, 'uat_admin_users')).some(user => user.username === 'admin'));
});

test('co-admin manages permissions but cannot replace, demote or suspend the protected admin', async () => {
  for (const changes of [{ status: 'suspended' }, { status: 'deleted' }, { system_role: 'user' },
    { planner_role: 'none' }, { username: 'other-owner' }]) {
    await assert.rejects(rpc(coAdmin, 'uat_admin_update_user', admin, changes), { code: '42501' });
    await assert.rejects(rpc(admin, 'uat_admin_update_user', admin, changes), { code: '42501' });
  }
  await assert.rejects(rpc(coAdmin, 'uat_admin_update_user', team, { system_role: 'admin' }), { code: '42501' });
  await assert.rejects(rpc(coAdmin, 'uat_admin_update_user', team, { username: 'ADMIN' }), { code: '42501' });
  const updated = await rpc(coAdmin, 'uat_admin_update_user', team, { can_assign_tasks: true });
  assert.equal(updated.planner_person_id, 'legacy-person');
  assert.equal((await rpc(team, 'uat_profile')).can_assign_tasks, true);
  await assert.rejects(rpc(coAdmin, 'uat_admin_update_user', team, { planner_person_id: 'does-not-exist' }),
    { code: '22023', message: 'account_invalid_person' });
  assert.equal((await rpc(coAdmin, 'uat_admin_people'))[0].id, 'team-uat');
  const promoted = await rpc(coAdmin, 'uat_admin_update_user', team, {
    planner_person_id: 'team-uat', system_role: 'co_admin',
  });
  assert.equal(promoted.system_role, 'co_admin');
  await rpc(team, 'uat_admin_users');
});

test('only the account service registers new identities and existing sessions lose access on suspension', async () => {
  const args = [coAdmin, spare, 'new-user', 'New User', 'Production'];
  await assert.rejects(rpc(coAdmin, 'uat_account_register', ...args), { code: '42501' });
  assert.equal(await rpc(coAdmin, 'uat_account_creation_check', 'new-user'), coAdmin);
  const created = await call('service_role', null, 'uat_account_register', ...args);
  assert.equal(created.username, 'new-user');
  assert.equal(created.email, 'new@example.test');
  assert.equal(created.system_role, 'user');
  assert.equal(created.planner_role, 'none');
  await assert.rejects(rpc(spare, 'uat_account_creation_check', 'unprivileged'), { code: '42501' });
  await assert.rejects(rpc(coAdmin, 'uat_account_creation_check', 'new-user'),
    { code: 'PT409', message: 'account_username_taken' });
  await assert.rejects(rpc(coAdmin, 'uat_admin_update_user', spare, {
    planner_role: 'team', planner_person_id: 'team-uat',
  }), { code: 'PT409', message: 'account_person_taken' });
  const suspended = await rpc(admin, 'uat_admin_update_user', team, { status: 'suspended' });
  assert.equal(suspended.active, false);
  for (const procedure of ['uat_profile', 'uat_planner_read', 'uat_admin_users']) {
    await assert.rejects(rpc(team, procedure), { code: '42501' });
  }
  assert.equal(await call('service_role', null, 'uat_username_email', suspended.username), null);
  assert.equal((await rpc(coAdmin, 'uat_admin_update_user', team, { status: 'active' })).active, true);
  assert.equal(await call('service_role', null, 'uat_username_email', suspended.username), 'member@example.test');
  assert.equal((await rpc(team, 'uat_profile')).user_id, team);
  const deleted = await rpc(coAdmin, 'uat_admin_update_user', spare, { status: 'deleted' });
  assert.equal(deleted.user_id, spare);
  assert.equal(deleted.full_name, 'New User');
  assert.equal(deleted.active, false);
  assert.ok(deleted.deleted_at);
  await assert.rejects(rpc(spare, 'uat_profile'), { code: '42501' });
  await assert.rejects(rpc(coAdmin, 'uat_admin_update_user', spare, { status: 'active' }),
    { code: '22023', message: 'account_deleted' });
});

async function edge(fetch) {
  let handler;
  const env = {
    SUPABASE_URL: 'https://accounts.example.test',
    SUPABASE_PUBLISHABLE_KEYS: '{"default":"sb_publishable_fixture"}',
    SUPABASE_SECRET_KEYS: '{"default":"sb_secret_fixture"}',
  };
  const source = await readFile(new URL('../supabase/functions/uat-accounts/index.ts', import.meta.url), 'utf8');
  runInNewContext(stripTypeScriptTypes(source), {
    Deno: { env: { get: name => env[name] }, serve: value => { handler = value; } },
    URL, Headers, Response, TextEncoder, TextDecoder, crypto, fetch, console,
  });
  return (body, token, extra = {}) => handler(new Request('https://edge.example.test', {
    method: 'POST',
    headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...extra },
    body: JSON.stringify(body),
  }));
}

const setupWorkerHeaders = {
  'x-hamhang-setup-key': 'b'.repeat(64),
  'x-hamhang-setup-source': 'a'.repeat(64),
};
const setupWorkerDigest = createHash('sha256').update(setupWorkerHeaders['x-hamhang-setup-key']).digest('hex');

test('the alias sign-in uses the service credential privately and returns only session fields', async () => {
  const calls = [];
  const handler = await edge((url, { headers, body }) => {
    const payload = JSON.parse(body);
    calls.push(url.pathname);
    if (url.pathname.endsWith('/uat_username_email')) {
      assert.equal(headers.get('apikey'), 'sb_secret_fixture');
      assert.equal(headers.get('authorization'), null);
      return Response.json(payload.login_username === 'admin' ? 'owner@example.test' : null);
    }
    if (url.pathname === '/auth/v1/token') {
      return payload.email === 'owner@example.test'
        ? Response.json({ access_token: 'test.access.token', expires_in: 3600, user: { email: payload.email } })
        : Response.json({ message: 'Invalid login credentials' }, { status: 400 });
    }
    assert.equal(headers.get('authorization'), 'Bearer test.access.token');
    return Response.json({ system_role: 'admin' });
  });
  const response = await handler({ action: 'login', username: ' ADMIN ', password: 'fixture-password' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { access_token: 'test.access.token', expires_in: 3600 });
  const missing = await handler({ action: 'login', username: 'unknown', password: 'fixture-password' });
  assert.equal(missing.status, 401);
  assert.deepEqual(await missing.json(), { error: 'invalid_credentials' });
  assert.equal(calls.filter(path => path === '/auth/v1/token').length, 2);
});

test('edge creation checks the caller before provisioning and never rolls back an ambiguous result', async () => {
  const calls = [];
  let outcome = 403;
  const handler = await edge((url, { method, body }) => {
    calls.push(method + ' ' + url.pathname);
    if (url.pathname.endsWith('/uat_account_creation_check')) {
      return outcome === 403 ? Response.json({}, { status: 403 }) : Response.json(admin);
    }
    if (url.pathname === '/auth/v1/admin/users') {
      const account = JSON.parse(body);
      assert.equal(account.email_confirm, true);
      assert.match(account.email, /^uat-[a-f0-9-]+@hamhang-uat\.example$/);
      assert.notEqual(account.password, 'fixture-password');
      return Response.json({ id: spare }, { status: 201 });
    }
    if (url.pathname.endsWith('/uat_account_register_activation')) {
      assert.equal(JSON.parse(body).actor_id, admin);
      return outcome === 409
        ? Response.json({ code: 'PT409' }, { status: 409 })
        : Response.json({}, { status: 502 });
    }
    return Response.json({});
  });
  const input = {
    action: 'create', username: 'new-user',
    full_name: 'New User', department: 'Production', password: 'fixture-password',
  };
  assert.equal((await handler(input, 'test.access.token')).status, 403);
  assert.deepEqual(calls.splice(0), ['POST /rest/v1/rpc/uat_account_creation_check']);
  outcome = 502;
  assert.equal((await handler(input, 'test.access.token')).status, 502);
  assert.ok(!calls.splice(0).some(call => call.startsWith('DELETE')));
  outcome = 409;
  assert.equal((await handler(input, 'test.access.token')).status, 409);
  assert.equal(calls.at(-1), 'DELETE /auth/v1/admin/users/' + spare);
});

test('activation code is validated privately and the Edge Function discloses no authenticated token', async () => {
  const code = 'HHC-0123456789ABCDEF01234567';
  const requests = [];
  const handler = await edge((url, { headers, body }) => {
    assert.equal(headers.get('apikey'), 'sb_secret_fixture');
    assert.equal(headers.get('authorization'), null);
    const input = JSON.parse(body);
    requests.push(input);
    if (url.pathname.endsWith('/uat_account_setup_admit_worker')) return Response.json(0);
    if (url.pathname.endsWith('/uat_account_setup_probe')) return Response.json(input.supplied_code === code);
    assert.match(url.pathname, /\/uat_account_setup_finish$/);
    return Response.json({ ok: true });
  });
  const setup = { identifier: ' New-User ', activation_code: code };
  for (const data of [
    { ...setup, action:'setup_probe' },
    { ...setup, action:'setup_complete', new_password:'Abc123!x' },
  ]) {
    const response = await handler(data, undefined, setupWorkerHeaders);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), data.action === 'setup_probe' ? { setup_required: true } : { ok: true });
  }
  assert.deepEqual(requests, [
    { login_identifier: 'new-user', attempt_kind: 'probe', source_hash: 'a'.repeat(64), worker_digest: setupWorkerDigest, supplied_code: code },
    { login_identifier: 'new-user', supplied_code: code },
    { login_identifier: 'new-user', attempt_kind: 'complete', source_hash: 'a'.repeat(64), worker_digest: setupWorkerDigest, supplied_code: code },
    { login_identifier: 'new-user', supplied_code: code, chosen_password: 'Abc123!x' },
  ]);
});

test('Edge setup rejects requests without Worker credentials before contacting the database', async () => {
  const handler = await edge(() => assert.fail('no upstream request expected'));
  for (const action of ['setup_probe', 'setup_complete']) {
    const response = await handler({
      action, identifier: 'new-user',
      activation_code: 'HHC-0123456789ABCDEF01234567', new_password: 'Abc123!x',
    });
    assert.equal(response.status, 403);
  }
});

test('authenticated Worker setup requests stop at the shared limiter when over budget', async () => {
  const paths = [];
  const handler = await edge((url, { body }) => {
    paths.push(url.pathname);
    assert.equal(JSON.parse(body).source_hash, 'a'.repeat(64));
    return Response.json(195);
  });
  const response = await handler({
    action: 'setup_complete', identifier: 'new-user',
    activation_code: 'HHC-0123456789ABCDEF01234567', new_password: 'Abc123!x',
  }, undefined, setupWorkerHeaders);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '195');
  assert.deepEqual(await response.json(), { error: 'try_again_later' });
  assert.deepEqual(paths, ['/rest/v1/rpc/uat_account_setup_admit_worker']);
});

