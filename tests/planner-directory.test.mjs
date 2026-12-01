import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const db = new PGlite();
const admin = '00000000-0000-4000-b000-000000000001';
const linked = '00000000-0000-4000-b000-000000000002';
const unlinked = '00000000-0000-4000-b000-000000000003';
const outside = '00000000-0000-4000-b000-000000000004';
const fresh = '00000000-0000-4000-b000-000000000005';
const snapshot = {
  ch: [], t: [], o: [],
  pp: [{ id: 'legacy', n: 'คีน', c: '#1144ee' }, { id: 'history', n: 'เบญ', c: '#518812' },
    { id: 'admin-history', n: 'ผู้ดูแลเก่า', c: '#118888' }],
  w: [{ id: 'account-work', n: 'ตัดคลิปตัวอย่าง', s: '2026-11-16', a: ['acct-' + unlinked] }],
  st: [], cfg: {}
};

async function sql(filename) {
  await db.exec(await readFile(new URL('../supabase/' + filename, import.meta.url), 'utf8'));
}

async function rpc(user, name, ...args) {
  return db.transaction(async tx => {
    await tx.exec('set local role authenticated');
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [user]);
    const values = args.map((_, i) => '$' + (i + 1)).join(', ');
    return (await tx.query('select public.' + name + '(' + values + ') as value', args)).rows[0].value;
  });
}

before(async () => {
  await db.exec(`
    create schema auth;
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create table auth.users(id uuid primary key, email text not null);
    create function auth.uid() returns uuid language sql stable
      as 'select nullif(current_setting(''request.jwt.claim.sub'', true), '''')::uuid';
  `);
  for (const filename of [
    'clip-planner-uat.sql',
    'migrations/20261115103118_uat_planner_clip_recovery.sql',
    'migrations/20261115110119_uat_account_control.sql',
    'migrations/20261115110141_uat_my_task_planner_projection.sql',
    'migrations/20261115110212_uat_my_tasks.sql',
    'migrations/20261115113758_uat_planner_tab_access.sql'
  ]) await sql(filename);

  for (const [i, id] of [admin, linked, unlinked, outside, fresh].entries()) {
    await db.query('insert into auth.users values ($1, $2)', [id, 'fixture-' + i + '@example.test']);
  }
  await db.query(`
    insert into public.uat_members(user_id, username, system_role, full_name, department, planner_role, planner_person_id)
    values ($1, 'admin', 'admin', 'ผู้ควบคุม', 'Production', 'admin', 'admin-history'),
           ($2, 'keane', 'user', 'ชื่อบัญชีต่างจากแพลน', 'Production', 'team', 'legacy'),
           ($3, 'doh', 'user', 'โด้', 'Production', 'none', null),
           ($4, 'coadmin', 'co_admin', 'ผู้ช่วยดูแล', 'Production', 'none', null)
  `, [admin, linked, unlinked, outside]);
  await db.query('update public.uat_planner set state = $1 where id', [snapshot]);
  await sql('migrations/20261115115403_uat_sync_planner_directory.sql');
  await sql('migrations/20261115121728_uat_team_groups.sql');
});

after(() => db.close());

test('the planner preserves old identities and derives assignable people from active accounts', async () => {
  const loaded = await rpc(admin, 'uat_planner_read');
  assert.deepEqual(loaded.state, snapshot);
  assert.equal(loaded.version, 0);
  assert.deepEqual(loaded.directory.people.slice(0, 3), snapshot.pp);
  assert.deepEqual(loaded.directory.assignable_ids, ['legacy', 'acct-' + outside, 'acct-' + unlinked]);
  const doh = loaded.directory.people.find(person => person.id === 'acct-' + unlinked);
  assert.equal(doh.n, 'โด้');
  assert.match(doh.c, /^#[a-f0-9]{6}$/i);
  assert.deepEqual((await rpc(linked, 'uat_planner_open_tab', 'w')).directory, loaded.directory);
  assert.ok((await rpc(admin, 'uat_admin_people')).some(person => person.id === doh.id && person.name === doh.n));
  await assert.rejects(rpc(linked, 'uat_admin_people'), { code: '42501' });

  await rpc(admin, 'uat_admin_update_user', linked, { status: 'suspended' });
  const suspended = (await rpc(admin, 'uat_planner_read')).directory;
  assert.ok(suspended.people.some(person => person.id === 'legacy' && person.n === 'คีน'));
  assert.ok(!suspended.assignable_ids.includes('legacy'));
  await rpc(admin, 'uat_admin_update_user', linked, { status: 'active' });
  assert.ok((await rpc(admin, 'uat_planner_read')).directory.assignable_ids.includes('legacy'));
});

test('new recipients get stable identities and keep My Task without planner tabs', async () => {
  await db.query(`
    insert into public.uat_members(user_id, username, full_name, department, planner_role)
    values ($1, 'new-editor', 'คนใหม่', 'Production', 'team')
  `, [fresh]);
  assert.equal((await rpc(fresh, 'uat_profile')).planner_person_id, 'acct-' + fresh);
  assert.equal((await rpc(admin, 'uat_admin_update_user', unlinked, {
    planner_person_id: null
  })).planner_person_id, 'acct-' + unlinked);

  const tasks = await rpc(unlinked, 'uat_tasks');
  assert.ok(tasks.tasks.some(task => task.id === 'work:account-work'));
  await assert.rejects(rpc(unlinked, 'uat_planner_read'), { code: '42501' });
});

test('general task selectors and writes exclude the protected admin', async () => {
  const eligible = await rpc(admin, 'uat_task_assignees');
  assert.ok(!eligible.some(account => account.user_id === admin));
  assert.ok(eligible.some(account => account.user_id === outside));
  await assert.rejects(rpc(admin, 'uat_task_create', 'QA', '', admin, '2026-11-16T17:00:00+07:00'), {
    code: '22023', message: 'invalid_task_assignee'
  });
  const created = await rpc(admin, 'uat_task_create', 'QA', '', outside, '2026-11-16T17:00:00+07:00');
  assert.match(created.id, /^task:/);
});

test('account administrators can create, edit and remove planner groups', async () => {
  const save = (actor, groupId, name, members) => rpc(actor, 'uat_admin_save_team_group', groupId, name, members);
  await assert.rejects(rpc(linked, 'uat_admin_team_groups'), { code: '42501' });
  await assert.rejects(save(linked, null, 'ตัดต่อ', [linked]), { code: '42501' });
  await assert.rejects(save(admin, null, 'ตัดต่อ', [admin]), { code: '22023', message: 'invalid_team_member' });

  const group = await save(outside, null, ' ตัดต่อ ', [linked, unlinked]);
  assert.deepEqual(await rpc(admin, 'uat_admin_team_groups'), [
    { id: group.id, name: 'ตัดต่อ', member_ids: [linked, unlinked] }
  ]);
  await assert.rejects(save(admin, null, 'ตัดต่อ', []), { code: 'PT409', message: 'team_group_name_taken' });
  const directory = (await rpc(linked, 'uat_planner_open_tab', 'tm')).directory;
  assert.deepEqual(directory.groups, [{ id: group.id, name: 'ตัดต่อ', person_ids: ['acct-' + unlinked, 'legacy'] }]);
  await rpc(admin, 'uat_admin_update_user', linked, { status: 'suspended' });
  assert.deepEqual((await rpc(admin, 'uat_planner_read')).directory.groups[0].person_ids, ['acct-' + unlinked]);
  assert.deepEqual((await rpc(admin, 'uat_admin_team_groups'))[0].member_ids, [linked, unlinked]);
  await rpc(admin, 'uat_admin_update_user', linked, { status: 'active' });

  await save(admin, group.id, 'ทีมตัดต่อ', [linked]);
  assert.deepEqual((await rpc(admin, 'uat_planner_read')).directory.groups, [
    { id: group.id, name: 'ทีมตัดต่อ', person_ids: ['legacy'] }
  ]);
  await assert.rejects(rpc(linked, 'uat_admin_delete_team_group', group.id), { code: '42501' });
  await rpc(outside, 'uat_admin_delete_team_group', group.id);
  const planner = await rpc(admin, 'uat_planner_read');
  assert.deepEqual(planner.directory.groups, []);
  assert.deepEqual(planner.state, snapshot);
  assert.equal(planner.version, 0);
});

