import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

const db = new PGlite({ extensions: { pgcrypto } });
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [admin, coAdmin, legacy, newUser, inactive, deleted] = [1, 2, 3, 4, 5, 6].map(id);
const [oldSession, otherSession, newSession] = [31, 32, 33].map(id);
const oldPassword = 'Existing1!';
const newPassword = 'Member-new1!';
const signInRequired = { code: 'PT401', message: 'sign_in_required' };
const primaryAdminSession = id(34);
const defaultSession = new Map([[admin, primaryAdminSession], [coAdmin, otherSession], [legacy, oldSession]]);

async function asRole(role, actor, sessionId, operation) {
  return db.transaction(async tx => {
    await tx.exec(`set local role ${role}`);
    await tx.query("select set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ sub: actor, session_id: sessionId })
    ]);
    return operation(tx);
  });
}

function call(role, actor, sessionId, procedure, ...args) {
  const params = args.map((_, index) => `$${index + 1}`).join(', ');
  return asRole(role, actor, sessionId, async tx =>
    (await tx.query(`select public.${procedure}(${params}) as value`, args)).rows[0].value);
}

const service = (procedure, ...args) => call('service_role', null, null, procedure, ...args);
const member = (actor, procedure, ...args) => call('authenticated', actor, defaultSession.get(actor), procedure, ...args);
const reset = (actor, target) => member(actor, 'uat_account_reset_password', target);
const probe = (login, code) => service('uat_account_setup_probe', login, code);
const finish = (login, code, password) => service('uat_account_setup_finish', login, code, password);
const profile = (actor, sessionId) => call('authenticated', actor, sessionId, 'uat_profile');

async function acceptsPassword(user, password) {
  const result = await db.query(`
    select extensions.crypt($2, encrypted_password) = encrypted_password as matches
    from auth.users where id = $1
  `, [user, password]);
  return result.rows[0].matches;
}

before(async () => {
  await db.exec(`
    create schema auth;
    create schema extensions;
    create schema storage;
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create role supabase_auth_admin;
    create extension pgcrypto with schema extensions;
    create table auth.users(id uuid primary key, email text unique, encrypted_password text, deleted_at timestamptz);
    create table auth.sessions(id uuid primary key, user_id uuid references auth.users on delete cascade);
    create table auth.refresh_tokens(id bigint primary key, session_id uuid references auth.sessions on delete cascade);
    grant usage on schema auth to supabase_auth_admin;
    grant select, update on auth.users to supabase_auth_admin;
    create function auth.jwt() returns jsonb language sql stable
      as 'select nullif(current_setting(''request.jwt.claims'', true), '''')::jsonb';
    create function auth.uid() returns uuid language sql stable as 'select (auth.jwt()->>''sub'')::uuid';
    create table storage.buckets(id text primary key, name text, public boolean,
      file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects(bucket_id text, name text);
    alter table storage.objects enable row level security;
  `);
  const directory = new URL('../supabase/migrations/', import.meta.url);
  const files = (await readdir(directory)).filter(name => name.endsWith('.sql')).sort();
  // Receipt permission is tested here with the cash module enabled.
  for (const file of files.filter(file => !file.endsWith('_uat_disable_cash_api.sql'))) {
    await db.exec(await readFile(new URL(file, directory), 'utf8'));
  }
  for (const [userId, username, role, active, deletedAt] of [
    [admin, 'admin', 'admin', true, null],
    [coAdmin, 'delegate', 'co_admin', true, null],
    [legacy, 'legacy', 'user', true, null],
    [newUser, 'newcomer', null, true, null],
    [inactive, 'suspended', 'user', false, null],
    [deleted, 'deleted', 'user', false, '2026-11-01T12:00:00Z']
  ]) {
    await db.query(`
      insert into auth.users (id, email, encrypted_password)
      values ($1, $2, extensions.crypt($3, extensions.gen_salt('bf', 10)))
    `, [userId, `${username}@example.test`, oldPassword]);
    if (role) await db.query(`
      insert into public.uat_members (user_id, username, full_name, department, system_role, active, deleted_at)
      values ($1, $2, $2, 'Test', $3, $4, $5)
    `, [userId, username, role, active, deletedAt]);
  }
  await db.query('insert into auth.sessions values ($1,$2),($3,$4)', [
    primaryAdminSession, admin, otherSession, coAdmin
  ]);
});

after(() => db.close());

test('service-only registration returns one code and leaves the new member awaiting activation', async () => {
  const argumentsFor = actor => [actor, newUser, 'newcomer', 'New User', 'Test'];
  await assert.rejects(member(admin, 'uat_account_register_activation', ...argumentsFor(admin)), { code: '42501' });
  await assert.rejects(service('uat_account_register', ...argumentsFor(admin)), { code: '42501' });
  await assert.rejects(service('uat_account_register_activation', ...argumentsFor(legacy)), { code: '42501' });
  const created = await service('uat_account_register_activation', ...argumentsFor(coAdmin));
  assert.equal(created.username, 'newcomer');
  assert.equal(created.email, 'newcomer@example.test');
  assert.match(created.activation_code, /^HHC-[A-F0-9]{24}$/);
  assert.ok(Math.abs(Date.parse(created.activation_expires_at) - Date.now() - 86_400_000) < 10_000);
  assert.equal(await acceptsPassword(newUser, oldPassword), false);
  assert.equal(await acceptsPassword(newUser, created.activation_code), false);
  await assert.rejects(profile(newUser, null), signInRequired);
  const { rows: [{ digest }] } = await db.query(`
    select encode(activation_digest, 'hex') as digest from uat_private.account_credential where user_id = $1
  `, [newUser]);
  assert.equal(digest, createHash('sha256').update(created.activation_code).digest('hex'));

  const rosterEntry = (await member(coAdmin, 'uat_admin_users')).find(user => user.user_id === newUser);
  assert.ok(rosterEntry);
  for (const name of ['password', 'encrypted_password', 'activation_code', 'code_digest']) {
    assert.equal(Object.hasOwn(rosterEntry, name), false);
  }
  assert.deepEqual(await member(coAdmin, 'uat_admin_password_history'), []);

  await assert.rejects(member(newUser, 'uat_account_setup_probe', 'newcomer', created.activation_code), { code: '42501' });
  await assert.rejects(member(newUser, 'uat_account_setup_finish', 'newcomer', created.activation_code, newPassword), { code: '42501' });
  assert.equal(await probe('different-user', created.activation_code), false);
  assert.equal(await probe('newcomer', 'HHC-FFFFFFFFFFFFFFFFFFFFFFFF'), false);
  assert.equal(await probe(' NEWCOMER ', created.activation_code), true);
  assert.equal(await probe('Newcomer@Example.Test', created.activation_code), true);

  for (const password of [null, 'Ab1!aaa', 'alllower1!', 'ALLUPPER1!', 'NoDigit!!',
    'NoSpecial1é', 'NoAsciiDigit!१', 'Valid1!' + 'é'.repeat(33)]) {
    await assert.rejects(finish('newcomer', created.activation_code, password), {
      code: '22023', message: 'account_password_policy'
    });
  }
  assert.equal(await probe('newcomer', created.activation_code), true);
  assert.deepEqual(await finish('newcomer', created.activation_code, newPassword), { ok: true });
  assert.equal(await acceptsPassword(newUser, newPassword), true);
  assert.equal(await probe('newcomer', created.activation_code), false);
  await assert.rejects(finish('newcomer', created.activation_code, 'Second1!!'), {
    code: '42501', message: 'account_invalid_activation'
  });
  assert.equal(await acceptsPassword(newUser, newPassword), true);
});

test('current session logout revokes team, admin and co-admin tokens while preserving other sessions', async () => {
  for (const [offset, actor] of [legacy, admin, coAdmin].entries()) {
    const current = id(70 + offset * 2);
    const other = id(71 + offset * 2);
    await db.query('insert into auth.sessions values ($1,$2),($3,$2)', [current, actor, other]);
    await db.query('insert into auth.refresh_tokens values ($1,$2),($3,$4)', [70 + offset * 2, current, 71 + offset * 2, other]);
    assert.equal((await profile(actor, current)).user_id, actor);
    await call('authenticated', actor, current, 'uat_revoke_current_session');
    await call('authenticated', actor, current, 'uat_revoke_current_session');
    await assert.rejects(profile(actor, current), signInRequired);
    await assert.rejects(profile(actor, null), signInRequired);
    assert.equal((await profile(actor, other)).user_id, actor);
    assert.deepEqual((await db.query('select session_id from auth.refresh_tokens where session_id in ($1,$2)', [current, other])).rows,
      [{ session_id: other }]);
    await db.query('delete from auth.sessions where id = $1', [other]);
  }
});

test('setup shares account and source limits across aliases and counts only authenticated and admitted attempts', async () => {
  const keyDigest = 'e'.repeat(64);
  const sources = ['a', 'b', 'c', 'd'].map(char => char.repeat(64));
  await db.query('insert into uat_private.account_setup_worker (id, key_digest) values (true, $1)', [keyDigest]);
  const wrongCode = 'HHC-000000000000000000000000';
  const admit = (alias, source, digest = keyDigest, code = wrongCode) =>
    service('uat_account_setup_admit_worker', alias, 'complete', source, digest, code);
  await assert.rejects(member(admin, 'uat_account_setup_admit_worker', 'legacy', 'complete', sources[0], keyDigest, wrongCode), { code: '42501' });
  assert.equal(await admit('legacy', sources[0], 'f'.repeat(64)), -1);
  assert.deepEqual(await Promise.all([
    admit('legacy', sources[0]), admit(' LEGACY@EXAMPLE.TEST ', sources[0]),
  ]), [0, 0]);
  for (let i = 0; i < 3; i++) assert(await admit('legacy', sources[0]) > 0);
  assert.equal(await admit('legacy', sources[1]), 0);
  assert.equal(await admit('legacy', sources[1]), 0);
  assert.equal(await admit('legacy', sources[2]), 0);
  assert(await admit('legacy', sources[3]) > 0);
  await db.exec("update uat_private.account_setup_rate set window_started = now() - interval '6 minutes'");
  assert.equal(await admit('legacy', sources[0]), 0);
});

test('admin reset revokes old sessions and records the actor, target and time', async () => {
  await assert.rejects(profile(legacy, null), signInRequired);
  assert.equal(await acceptsPassword(legacy, oldPassword), true);
  await db.query('insert into auth.sessions values ($1,$2)', [oldSession, legacy]);
  assert.equal((await profile(legacy, oldSession)).user_id, legacy);
  await db.query('insert into auth.refresh_tokens values (1,$1),(2,$2)', [oldSession, otherSession]);
  await db.query("update public.uat_members set cash_role = 'requester' where user_id = $1", [legacy]);
  const { id: requestId } = await member(legacy, 'uat_cash_save', id(41), 'Test evidence', 100);
  const receiptPath = `${legacy}/${requestId}/evidence.pdf`;
  const canUploadReceipt = session =>
    call('authenticated', legacy, session, 'uat_receipt_allowed', receiptPath, true);
  assert.equal(await canUploadReceipt(oldSession), true);

  await assert.rejects(reset(legacy, newUser), { code: '42501' });
  await assert.rejects(reset(coAdmin, coAdmin), { code: '42501', message: 'account_protected' });
  await assert.rejects(reset(admin, admin), { code: '42501', message: 'account_protected' });
  await assert.rejects(reset(coAdmin, admin), { code: '42501', message: 'account_protected' });
  await assert.rejects(reset(coAdmin, id(99)), { code: 'PT404' });
  for (const target of [inactive, deleted]) {
    await assert.rejects(reset(coAdmin, target), { code: '22023', message: 'account_inactive' });
  }
  assert.deepEqual(await member(admin, 'uat_admin_password_history'), []);

  const first = await reset(coAdmin, legacy);
  assert.equal(first.username, 'legacy');
  assert.equal(await acceptsPassword(legacy, oldPassword), false);
  const { rows: remainingSessions } = await db.query('select id from auth.sessions order by id');
  assert.deepEqual(remainingSessions.map(row => row.id), [otherSession, primaryAdminSession]);
  const { rows: remainingTokens } = await db.query('select session_id from auth.refresh_tokens');
  assert.deepEqual(remainingTokens.map(row => row.session_id), [otherSession]);
  await assert.rejects(profile(legacy, oldSession), signInRequired);
  await assert.rejects(profile(legacy, otherSession), signInRequired);
  assert.equal(await canUploadReceipt(oldSession), false);
  assert.equal(await probe('legacy', first.activation_code), true);

  const second = await reset(admin, legacy);
  assert.notEqual(second.activation_code, first.activation_code);
  assert.equal(await probe('legacy', first.activation_code), false);
  await assert.rejects(finish('legacy', first.activation_code, newPassword), { code: '42501' });
  await db.query('insert into auth.sessions values ($1,$2)', [oldSession, legacy]);
  await assert.rejects(profile(legacy, oldSession), signInRequired);
  assert.deepEqual(await finish('legacy', second.activation_code, newPassword), { ok: true });
  await assert.rejects(profile(legacy, oldSession), signInRequired);
  await assert.rejects(profile(legacy, otherSession), signInRequired);
  await assert.rejects(profile(legacy, 'invalid-session-id'), signInRequired);
  assert.equal(await canUploadReceipt(oldSession), false);
  await db.query('insert into auth.sessions values ($1,$2)', [newSession, legacy]);
  assert.equal((await profile(legacy, newSession)).user_id, legacy);
  assert.equal(await canUploadReceipt(newSession), true);
  await assert.rejects(call('authenticated', legacy, newSession, 'uat_admin_password_history'), { code: '42501' });

  const history = await member(coAdmin, 'uat_admin_password_history');
  assert.equal(history.length, 2);
  assert.deepEqual(history.map(({ actor_username, target_username }) => [actor_username, target_username]),
    [['admin', 'legacy'], ['delegate', 'legacy']]);
  for (const event of history) {
    assert.deepEqual(Object.keys(event).sort(), ['actor_username', 'reset_at', 'target_username']);
    assert.ok(Math.abs(Date.parse(event.reset_at) - Date.now()) < 10_000);
  }
});

test('registration rolls back the roster entry if activation cannot be issued', async () => {
  const deletedAuthId = id(7);
  await db.query('insert into auth.users(id, email, deleted_at) values ($1, $2, now())', [
    deletedAuthId, 'unavailable@example.test'
  ]);
  await assert.rejects(service('uat_account_register_activation', admin, deletedAuthId, 'unavailable',
    'Unavailable', 'Test'), { code: '22023', message: 'account_inactive' });
  const roster = await member(admin, 'uat_admin_users');
  assert.equal(roster.some(user => user.user_id === deletedAuthId), false);
});

test('setup validates expiration and activity when the password is submitted', async () => {
  const resetResult = await reset(admin, newUser);
  assert.equal(await probe('newcomer', resetResult.activation_code), true);
  await member(admin, 'uat_admin_update_user', newUser, { status: 'suspended' });
  assert.equal(await probe('newcomer', resetResult.activation_code), false);
  await assert.rejects(finish('newcomer', resetResult.activation_code, newPassword), { code: '42501' });
  await member(admin, 'uat_admin_update_user', newUser, { status: 'active' });
  await db.query("update uat_private.account_credential set activation_expires_at = now() - interval '1 second' where user_id = $1",
    [newUser]);
  assert.equal(await probe('newcomer', resetResult.activation_code), false);
  await assert.rejects(finish('newcomer', resetResult.activation_code, newPassword), { code: '42501' });
});

test('the auth password guard rejects ordinary changes and allows owner recovery', async () => {
  const directUpdate = user => asRole('supabase_auth_admin', null, null, tx =>
    tx.query('update auth.users set encrypted_password = $2 where id = $1', [user, 'fixture-other-hash']));
  for (const target of [coAdmin, legacy, newUser]) {
    await assert.rejects(directUpdate(target), { code: '42501', message: 'account_password_managed' });
  }
  await directUpdate(admin);
  await asRole('supabase_auth_admin', null, null, tx =>
    tx.query('update auth.users set deleted_at = now(), encrypted_password = null where id = $1', [deleted]));
});

test('verified activation keeps working when the invalid-code account quota is full and has its own cap', async () => {
  const code = (await reset(admin, newUser)).activation_code;
  const wrongCode = 'HHC-000000000000000000000000';
  const admit = (alias, source, suppliedCode, kind = 'complete') =>
    service('uat_account_setup_admit_worker', alias, kind, source.repeat(64), 'e'.repeat(64), suppliedCode);
  for (const source of ['a', 'a', 'b', 'b', 'c']) {
    assert.equal(await admit('newcomer', source, wrongCode), 0);
  }
  assert(await admit('newcomer@example.test', 'd', wrongCode) > 0);
  assert.equal(await admit('newcomer@example.test', 'a', code, 'probe'), 0);
  assert.equal(await admit('newcomer', 'a', code), 0);
  assert.equal(await admit('newcomer@example.test', 'a', code), 0);
  assert(await admit('newcomer', 'a', code) > 0);
  assert.equal(await admit('newcomer', 'b', code), 0);
  assert.deepEqual(await finish('newcomer', code, newPassword), { ok: true });
});

test('employee PIN rollout gates legacy sessions and handles enrollment, reset and privileged roles', async () => {
  const key = '4'.repeat(64);
  const digest = createHash('sha256').update(key).digest('hex');
  const rpc = (operation, input = {}, actor, session, capability = key) =>
    asRole(actor ? 'authenticated' : 'anon', actor, session, async tx => {
      await tx.query("select set_config('request.headers',$1,true)",
        [JSON.stringify({ 'x-hamhang-setup-key': capability })]);
      return (await tx.query('select public.uat_employee_pin_worker($1,$2) as value',
        [operation, input])).rows[0].value;
    });
  const pinSecret = 'a'.repeat(64) + 'Aa1!';
  const newPinSecret = 'b'.repeat(64) + 'Aa1!';
  const source_hash = 'd'.repeat(64);
  await db.query('update uat_private.account_setup_worker set key_digest=$1, employee_pin_enabled=true', [digest]);
  await db.query('insert into auth.sessions values ($1,$2)', [id(51), legacy]);
  await assert.rejects(profile(legacy, id(51)), signInRequired);
  assert.equal((await profile(coAdmin, otherSession)).system_role, 'co_admin');
  assert.equal((await profile(admin, primaryAdminSession)).system_role, 'admin');
  await assert.rejects(rpc('begin', { identifier: 'legacy' }, null, null, '0'.repeat(64)), { code: '42501' });
  assert.equal((await rpc('begin', { identifier: 'legacy' })).mode, 'password');
  for (let count = 0; count < 5; count++) {
    const alias = count % 2 ? 'legacy' : 'legacy@example.test';
    assert.equal((await rpc('begin', { identifier: alias })).retry_after, undefined);
  }
  assert.ok((await rpc('begin', { identifier: 'legacy' })).retry_after > 0);
  await assert.rejects(rpc('transition_finish', { credential: pinSecret }, legacy, id(51)), signInRequired);
  assert.equal((await rpc('verified', { user_id: legacy, mode: 'password' }, legacy, id(51))).required, 'pin');
  await rpc('transition_finish', { credential: pinSecret }, legacy, id(51));
  assert.equal(await acceptsPassword(legacy, pinSecret), true);
  assert.equal(await acceptsPassword(legacy, oldPassword), false);
  {
    await db.query('insert into auth.sessions values ($1,$2)', [id(52), legacy]);
    await assert.rejects(profile(legacy, id(52)), signInRequired);
    assert.equal((await rpc('verified', { user_id: legacy, mode: 'pin' }, legacy, id(52))).required, null);
    assert.equal((await profile(legacy, id(52))).system_role, 'user');
  }

  // Issue a fresh code and check the new/reset activation path, including the
  // legacy setup boundary exposed through the existing Edge Function.
  const code = (await reset(coAdmin, newUser)).activation_code;
  const activation = { identifier: 'newcomer', activation_code: code, source_hash };
  assert.equal((await rpc('activation_mode', activation)).required, 'pin');
  await assert.rejects(finish('newcomer', code, newPassword), { code: '22023', message: 'account_pin_policy' });
  await rpc('activation_finish', { ...activation, mode: 'pin', credential: pinSecret });
  assert.equal(await acceptsPassword(newUser, pinSecret), true);
  await assert.rejects(rpc('activation_finish', { ...activation, credential: pinSecret }), { code: '42501' });
  const resetCode = (await reset(coAdmin, legacy)).activation_code;
  await assert.rejects(profile(legacy, id(52)), signInRequired);
  assert.equal(await acceptsPassword(legacy, pinSecret), false);
  await rpc('activation_finish', { identifier: 'legacy', activation_code: resetCode, source_hash, mode: 'pin', credential: newPinSecret });
  assert.equal(await acceptsPassword(legacy, newPinSecret), true);
  assert.equal(await acceptsPassword(legacy, pinSecret), false);
});

