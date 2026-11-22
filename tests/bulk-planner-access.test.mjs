import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const db = new PGlite();
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [owner, delegate, first, second, deleted, missing] = [1, 2, 3, 4, 5, 6].map(id);

async function rpc(actor, name, ...args) {
  const parameters = args.map((_, index) => '$' + (index + 1)).join(', ');
  return db.transaction(async tx => {
    await tx.exec('set local role authenticated');
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [actor]);
    return (await tx.query('select public.' + name + '(' + parameters + ') as value', args)).rows[0].value;
  });
}

const bulk = (actor, users, action, tabs = []) => rpc(actor, 'uat_admin_bulk_planner_access', users, action, tabs);

async function account(user) {
  return (await rpc(owner, 'uat_admin_users')).find(member => member.user_id === user);
}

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
  for (const migration of [
    '20261115103118_uat_planner_clip_recovery.sql',
    '20261115110119_uat_account_control.sql',
    '20261115113758_uat_planner_tab_access.sql',
    '20261115115408_uat_bulk_planner_access.sql',
    '20261115120733_uat_bulk_co_admin.sql'
  ]) {
    await db.exec(await readFile(new URL('../supabase/migrations/' + migration, import.meta.url), 'utf8'));
  }
  for (const [userId, username, systemRole] of [
    [owner, 'admin', 'admin'], [delegate, 'delegate', 'co_admin'], [first, 'first', 'user'],
    [second, 'second', 'user'], [deleted, 'deleted', 'user']
  ]) {
    await db.query('insert into auth.users values ($1, $2)', [userId, username + '@example.test']);
    await db.query(`insert into public.uat_members(user_id, username, full_name, department, system_role, planner_role)
      values ($1,$2,$2,'Production',$3,'admin')`, [userId, username, systemRole]);
  }
  await rpc(owner, 'uat_admin_update_user', deleted, { status: 'deleted' });
});

beforeEach(async () => {
  await db.query('update public.uat_members set planner_tabs = $1, active = true where user_id = $2', [['w'], first]);
  await db.query('update public.uat_members set planner_tabs = $1, active = true where user_id = $2', [['s', 'e'], second]);
});

after(() => db.close());

test('bulk tab grants and revocations preserve individual access to other tabs', async () => {
  assert.deepEqual(await bulk(delegate, [first, second], 'grant_tabs', ['l', 'w']), { updated_count: 2 });
  assert.deepEqual((await account(first)).planner_tabs, ['l', 'w']);
  assert.deepEqual((await account(second)).planner_tabs, ['l', 's', 'w', 'e']);
  await bulk(owner, [first, second], 'revoke_tabs', ['l', 'e']);
  assert.deepEqual((await account(first)).planner_tabs, ['w']);
  assert.deepEqual((await account(second)).planner_tabs, ['s', 'w']);
});

test('a failed bulk action rolls back every selected account', async () => {
  for (const [target, error] of [[owner, '42501'], [missing, 'PT404'], [deleted, '22023']]) {
    await assert.rejects(bulk(delegate, [first, target], 'grant_tabs', ['k']), { code: error });
    assert.deepEqual((await account(first)).planner_tabs, ['w']);
  }
  await assert.rejects(bulk(first, [second], 'grant_tabs', ['k']), { code: '42501' });
  await assert.rejects(bulk(owner, [first, first], 'grant_tabs', ['k']), { code: '22023' });
  await assert.rejects(bulk(owner, [], 'grant_tabs', ['k']), { code: '22023' });
  await assert.rejects(bulk(owner, [first], 'grant_tabs', ['invalid']), { code: '22023' });
  await assert.rejects(bulk(owner, [first], 'suspend', ['w']), { code: '22023' });
  await assert.rejects(bulk(owner, [first], 'delete'), { code: '22023' });
});

test('bulk suspension blocks access and reactivation restores the assigned tabs', async () => {
  await assert.rejects(bulk(delegate, [first, delegate], 'suspend'), { code: '42501' });
  await rpc(first, 'uat_profile');
  assert.deepEqual(await bulk(delegate, [first, second], 'suspend'), { updated_count: 2 });
  await assert.rejects(rpc(first, 'uat_profile'), { code: '42501' });
  await assert.rejects(rpc(second, 'uat_profile'), { code: '42501' });
  assert.deepEqual(await bulk(delegate, [first, second], 'reactivate'), { updated_count: 2 });
  assert.deepEqual((await rpc(first, 'uat_profile')).planner_tabs, ['w']);
  assert.deepEqual((await rpc(second, 'uat_profile')).planner_tabs, ['s', 'e']);
});

test('bulk Co-Admin changes grant account management and preserve planner access', async () => {
  await assert.rejects(bulk(first, [second], 'grant_co_admin'), { code: '42501' });
  assert.deepEqual(await bulk(delegate, [first, second], 'grant_co_admin'), { updated_count: 2 });
  assert.equal((await account(first)).system_role, 'co_admin');
  assert.equal((await account(second)).system_role, 'co_admin');
  await rpc(first, 'uat_admin_users');
  assert.deepEqual(await bulk(owner, [first, second], 'revoke_co_admin'), { updated_count: 2 });
  await assert.rejects(rpc(first, 'uat_admin_users'), { code: '42501' });
  assert.deepEqual((await account(first)).planner_tabs, ['w']);
  assert.deepEqual((await account(second)).planner_tabs, ['s', 'e']);
  assert.equal((await account(first)).planner_role, 'admin');
  assert.equal((await account(first)).active, true);
});

test('bulk Co-Admin changes protect the primary admin and the acting account', async () => {
  await assert.rejects(bulk(delegate, [first, owner], 'grant_co_admin'), { code: '42501' });
  assert.equal((await account(first)).system_role, 'user');
  await assert.rejects(bulk(delegate, [delegate], 'revoke_co_admin'), { code: '42501' });
  assert.equal((await account(delegate)).system_role, 'co_admin');
  await assert.rejects(bulk(owner, [first], 'grant_co_admin', ['w']), { code: '22023' });
});

