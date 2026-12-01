import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

const db = new PGlite({ extensions: { pgcrypto } });
const admin = '00000000-0000-4000-8000-000000000001';
const team = '00000000-0000-4000-8000-000000000002';
const hr = '00000000-0000-4000-8000-000000000003';
const accounting = '00000000-0000-4000-8000-000000000004';
const other = '00000000-0000-4000-8000-000000000005';
const cashId = '00000000-0000-4000-8000-000000000011';
const scopedMigration = /_uat_planner_(scoped_windows|patch_conflict|daily_parent_scope)\.sql$/;
const migrationDirectory = new URL('../supabase/migrations/', import.meta.url);
let scopedMigrationsReady;
const state = {
  ch: [], t: [], o: [], w: [], pp: [{ id: 'staff', n: 'ทีม UAT' }],
  st: [{ n: 'รอตรวจ', c: '#6b7280' }, { n: 'ลงแล้ว', c: '#15803d', adm: 1 }],
  cfg: {}
};

async function asUser(user, fn) {
  return db.transaction(async (tx) => {
    await tx.exec('set local role authenticated');
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [user]);
    return fn(tx);
  });
}

async function rpc(user, name, args = []) {
  const parameters = args.map((_, index) => '$' + (index + 1)).join(', ');
  return asUser(user, async (tx) => (
    await tx.query('select public.' + name + '(' + parameters + ') as value', args)
  ).rows[0].value);
}

function applyScopedMigrations() {
  scopedMigrationsReady ??= (async () => {
    const migrations = (await readdir(migrationDirectory)).filter(name => scopedMigration.test(name)).sort();
    for (const migration of migrations) await db.exec(await readFile(new URL(migration, migrationDirectory), 'utf8'));
  })();
  return scopedMigrationsReady;
}

before(async () => {
  await db.exec(`
    create schema auth;
    create schema storage;
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create table auth.users(id uuid primary key, email text, encrypted_password text, deleted_at timestamptz);
    create table auth.sessions(id uuid primary key, user_id uuid references auth.users on delete cascade);
    create function auth.jwt() returns jsonb language sql stable
      as 'select jsonb_build_object(''session_id'', nullif(current_setting(''request.jwt.claim.sub'', true), ''''))';
    create function auth.uid() returns uuid language sql stable
      as 'select nullif(current_setting(''request.jwt.claim.sub'', true), '''')::uuid';
    create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects(bucket_id text, name text);
    alter table storage.objects enable row level security;
    grant usage on schema auth, storage to authenticated;
    grant select, insert on storage.objects to authenticated;
  `);
  const files = (await readdir(migrationDirectory)).filter(name => name.endsWith('.sql')).sort();
  for (const file of files.filter(file => !scopedMigration.test(file) && !file.endsWith('_uat_disable_cash_api.sql'))) {
    await db.exec(await readFile(new URL(file, migrationDirectory), 'utf8'));
  }
  for (const id of [admin, team, hr, accounting, other]) {
    await db.query('insert into auth.users (id) values ($1)', [id]);
    await db.query('insert into auth.sessions (id, user_id) values ($1, $1)', [id]);
  }
  await db.query(`
    insert into public.uat_members(user_id, full_name, department, planner_role, planner_person_id, cash_role)
    values ($1, 'Planner admin', 'Production', 'admin', null, 'none'),
           ($2, 'ทีม UAT', 'จัดซื้อ', 'team', 'staff', 'requester'),
           ($3, 'HR', 'HR', 'none', null, 'reviewer'),
           ($4, 'บัญชี', 'บัญชี', 'none', null, 'accounting'),
           ($5, 'Other', 'จัดซื้อ', 'none', null, 'requester')
  `, [admin, team, hr, accounting, other]);
});

test('planner rejects disallowed data types for recurring clips and daily metrics', async () => {
  const plan = await rpc(admin, 'uat_planner_read');
  const clip = { id: 'typed-clip', n: 'ตรวจชนิดข้อมูล', md: [1, 15], eh: 2.5, from: '2026-11-16' };
  const daily = { tid: clip.id, k: '2026-11-16', n: 1, v: 20, sc: 3.5, oeh: 1, vp: { ig: 20 } };
  for (const [t, o] of [
    [{ ...clip, md: ['15'] }, daily],
    [{ ...clip, eh: '2.5' }, daily],
    [clip, { ...daily, sc: '3.5' }],
    [clip, { ...daily, vp: { ig: '20' } }],
    [clip, { ...daily, ete: 'next week' }],
  ]) {
    await assert.rejects(rpc(admin, 'uat_planner_save', [plan.version, { ...plan.state, t: [t], o: [o] }]),
      { code: '22023', message: 'invalid_planner' });
  }
});

after(() => db.close());

test('planner saves from the first editor survive a concurrent stale save', async () => {
  const initial = await rpc(admin, 'uat_planner_read');
  const saved = await rpc(admin, 'uat_planner_save', [initial.version, state]);
  assert.equal(saved.version, initial.version + 1);
  await assert.rejects(rpc(admin, 'uat_planner_save', [initial.version, { ...state, pp: [] }]), { code: '40001' });
  assert.deepEqual((await rpc(team, 'uat_planner_read')).state.pp, state.pp);
  await assert.rejects(rpc(other, 'uat_planner_read'), { code: '42501' });
});

test('team can save its task, but is blocked from changing other tasks and planner settings', async () => {
  const initial = await rpc(team, 'uat_planner_read');
  const work = { id: 'w1', n: 'จัดทำคลิป', a: ['staff'], h: 2, src: 'team' };
  const saved = await rpc(team, 'uat_planner_save', [initial.version, { ...initial.state, w: [work] }]);
  assert.equal(saved.version, initial.version + 1);
  const version = saved.version;
  await assert.rejects(rpc(team, 'uat_planner_save', [version, { ...initial.state, w: [{ ...work, a: ['other'] }] }]), { code: '42501' });
  await assert.rejects(rpc(team, 'uat_planner_save', [version, { ...initial.state, st: [] }]), { code: '42501' });
  assert.equal((await rpc(team, 'uat_planner_read')).state.w[0].n, 'จัดทำคลิป');
});

test('planner work saves validate the dates and hours used by the edit dialog', async () => {
  const member = await rpc(team, 'uat_planner_read');
  const work = {
    id: 'work-fields-test', n: 'ตรวจรายละเอียดงาน', a: ['staff'], src: 'team',
    s: '2026-11-16', e: '2026-11-17', h: 2.25,
  };
  for (const invalid of [{ h: 'two hours' }, { s: 20261116 }, { e: 'next week' }, { n: null }, { n: ' \t ' }, { n: undefined }]) {
    const incoming = { ...member.state, w: [...member.state.w, { ...work, ...invalid }] };
    await assert.rejects(rpc(team, 'uat_planner_save_tab', [member.version, incoming, 'w']), {
      code: '22023', message: 'invalid_planner',
    });
  }
  const incoming = { ...member.state, w: [...member.state.w, work] };
  await rpc(team, 'uat_planner_save_tab', [member.version, incoming, 'w']);
  const saved = await rpc(team, 'uat_planner_read');
  assert.deepEqual(saved.state.w.find(item => item.id === work.id), work);
});

test('an administrator can restore the last deleted clip and all its daily records after reload', async () => {
  const kept = { id: 'kept', n: 'คงไว้' };
  const older = { id: 'older', n: 'รายการที่ลบก่อน' };
  const removed = { id: 'restore-me', n: 'ทดสอบกู้คืน', ded: ['staff'], tags: ['QA'] };
  const oldRows = [
    { tid: removed.id, k: '2026-11-15', n: 1, note: 'รายละเอียด', v: 0, sc: 0, edx: 1, ed: [] },
    { tid: removed.id, k: '2026-11-15', n: 2, skip: 1, vm: 'p', vp: { ig: 120 } },
    { tid: removed.id, k: '2026-11-16', n: 1, et: '2026-11-11', ete: '2026-11-13' },
  ];
  const unrelated = { tid: kept.id, k: '2026-11-15', n: 1, note: 'เดิม' };
  const initial = await rpc(admin, 'uat_planner_read');
  const save = (version, incoming) => rpc(admin, 'uat_planner_save_with_recovery', [version, incoming]);
  const seeded = await save(initial.version, { ...state, t: [removed, kept, older], o: [...oldRows, unrelated] });
  assert.equal(seeded.can_restore, false);
  const firstDeletion = await save(seeded.version, { ...state, t: [removed, kept], o: [...oldRows, unrelated] });
  assert.equal(firstDeletion.can_restore, true);
  const deleted = await save(firstDeletion.version, { ...state, t: [kept], o: [unrelated] });
  assert.equal(deleted.can_restore, true);
  assert.equal((await rpc(admin, 'uat_planner_read')).can_restore, true);
  assert.equal((await rpc(team, 'uat_planner_read')).can_restore, false);
  await assert.rejects(rpc(team, 'uat_planner_restore_clip', [deleted.version]), { code: '42501' });
  const edited = { ...unrelated, note: 'แก้หลังลบคลิป' };
  const newer = await save(deleted.version, { ...state, t: [kept], o: [edited] });
  await assert.rejects(rpc(admin, 'uat_planner_restore_clip', [deleted.version]), { code: 'PT409' });
  const restored = await rpc(admin, 'uat_planner_restore_clip', [newer.version]);
  assert.equal(restored.version, newer.version + 1);
  assert.equal(restored.can_restore, false);
  assert.deepEqual(restored.state.t, [removed, kept]);
  assert.deepEqual(restored.state.o, [edited, ...oldRows]);
  await assert.rejects(rpc(admin, 'uat_planner_restore_clip', [restored.version]), { code: 'PT404' });
});

test('cash request evidence, return, approval and payment stay linked to one request', async () => {
  const draft = await rpc(team, 'uat_cash_save', [cashId, 'ค่าอุปกรณ์', 27950]);
  assert.equal(draft.status, 'draft');
  assert.equal(draft.amount_satang, 27950);
  await assert.rejects(rpc(team, 'uat_cash_transition', [cashId, 'submit', '']), { code: '22023' });
  const receipt = team + '/' + cashId + '/receipt.pdf';
  await asUser(team, tx => tx.query("insert into storage.objects values ('uat-receipts', $1)", [receipt]));
  await assert.rejects(asUser(other, tx => tx.query("insert into storage.objects values ('uat-receipts', $1)", [receipt])), { code: '42501' });
  assert.equal((await rpc(team, 'uat_cash_attach', [cashId, receipt])).receipt_path, receipt);
  assert.equal((await rpc(team, 'uat_cash_transition', [cashId, 'submit', ''])).status, 'submitted');
  assert.deepEqual(await rpc(other, 'uat_cash_list'), []);
  await assert.rejects(rpc(team, 'uat_cash_transition', [cashId, 'approve', '']), { code: '42501' });
  await assert.rejects(rpc(accounting, 'uat_cash_transition', [cashId, 'pay', 'PV-001']), { code: '22023' });
  assert.equal((await rpc(hr, 'uat_cash_transition', [cashId, 'return', 'ระบุรายละเอียดเพิ่ม'])).status, 'returned');
  assert.equal((await rpc(team, 'uat_cash_save', [cashId, 'ค่าอุปกรณ์ตัดต่อ', 27950])).status, 'returned');
  await rpc(team, 'uat_cash_transition', [cashId, 'submit', '']);
  await rpc(hr, 'uat_cash_transition', [cashId, 'approve', '']);
  assert.equal((await rpc(accounting, 'uat_cash_transition', [cashId, 'pay', 'PV-001'])).payment_ref, 'PV-001');
  assert.equal((await rpc(accounting, 'uat_cash_transition', [cashId, 'pay', 'PV-001'])).status, 'paid');
  const { history } = await rpc(accounting, 'uat_cash_detail', [cashId]);
  assert.equal(history.filter(event => event.action === 'pay').length, 1);
  assert.equal(history.find(event => event.action === 'return').note, 'ระบุรายละเอียดเพิ่ม');
  assert.equal((await rpc(accounting, 'uat_cash_transition', [cashId, 'close', ''])).status, 'closed');
});

test('My Task allows assignees to plan before a Bangkok deadline and protects other users’ tasks', async () => {
  await db.query("update public.uat_members set can_assign_tasks = true where user_id = $1", [admin]);
  await assert.rejects(rpc(team, 'uat_task_create', [
    'งานไม่มีสิทธิ์', '', admin, '2030-02-10T17:00:00+07:00',
  ]), { code: '42501' });

  const task = await rpc(admin, 'uat_task_create', [
    'ส่งไฟล์', 'งานทั่วไป', team, '2030-02-10T00:15:00+07:00',
  ]);
  const taskId = task.id;
  let listing = await rpc(team, 'uat_tasks');
  const received = listing.tasks.find(row => row.id === taskId);
  assert.equal(received.assigned_by, 'Planner admin');
  assert.ok(received.assigned_at);
  assert.equal(received.source, 'general');
  assert.ok(!(await rpc(admin, 'uat_tasks')).tasks.some(row => row.id === taskId));
  await assert.rejects(rpc(admin, 'uat_task_plan', [taskId, '2030-02-10']), { code: 'PT404' });
  await assert.rejects(rpc(team, 'uat_task_plan', [taskId, '2030-02-11']), { code: '22023' });
  await rpc(team, 'uat_task_plan', [taskId, '2030-02-10']);
  listing = await rpc(team, 'uat_tasks');
  assert.equal(listing.tasks.find(row => row.id === taskId).planned_on, '2030-02-10');
  await rpc(team, 'uat_task_plan', [taskId, null]);
  await rpc(team, 'uat_task_complete', [taskId, true]);
  const completed = (await rpc(team, 'uat_tasks')).tasks.find(row => row.id === taskId);
  assert.equal(completed.planned_on, null);
  assert.equal(completed.done, true);
});

test('only account administrators can set planner tabs and revoked tabs are rejected', async () => {
  await db.query("update public.uat_members set system_role = 'admin', username = 'admin' where user_id = $1", [admin]);
  await db.query("update public.uat_members set system_role = 'co_admin' where user_id = $1", [other]);

  const original = await rpc(team, 'uat_profile');
  assert.deepEqual(original.planner_tabs, ['l', 'c', 's', 'd', 'w', 'e', 'ec', 'k', 'tm']);
  await assert.rejects(rpc(team, 'uat_admin_update_user', [team, { planner_tabs: ['w'] }]), { code: '42501' });
  await assert.rejects(rpc(other, 'uat_admin_update_user', [admin, { planner_tabs: ['w'] }]), { code: '42501' });
  await assert.rejects(rpc(admin, 'uat_admin_update_user', [team, { planner_tabs: ['bad-tab'] }]), { code: '22023' });
  await assert.rejects(rpc(admin, 'uat_admin_update_user', [team, { planner_tabs: ['w', 'w'] }]), { code: '22023' });

  const updated = await rpc(other, 'uat_admin_update_user', [team, { planner_tabs: ['w', 'e'] }]);
  assert.deepEqual(updated.planner_tabs, ['w', 'e']);
  assert.equal(updated.planner_role, original.planner_role);
  const allowed = await rpc(team, 'uat_planner_open_tab', ['w']);
  assert.deepEqual(allowed.planner_tabs, ['w', 'e']);
  await assert.rejects(rpc(team, 'uat_planner_open_tab', ['k']), { code: '42501' });
  await assert.rejects(rpc(team, 'uat_planner_read_tab', ['k']), { code: '42501' });
  const plan = await rpc(team, 'uat_planner_read');
  assert.deepEqual(await rpc(team, 'uat_planner_read_tab', ['e']), plan);
  await assert.rejects(rpc(team, 'uat_planner_save_tab', [plan.version, plan.state, 'k']), { code: '42501' });
  assert.equal((await rpc(team, 'uat_planner_save_tab', [plan.version, plan.state, 'w'])).version, plan.version + 1);

  await rpc(admin, 'uat_admin_update_user', [team, { planner_tabs: [] }]);
  await assert.rejects(rpc(team, 'uat_planner_read'), { code: '42501' });
  await assert.rejects(rpc(team, 'uat_planner_save', [plan.version + 1, plan.state]), { code: '42501' });
  await assert.rejects(rpc(team, 'uat_planner_open_tab', ['w']), { code: '42501' });
  assert.ok(Array.isArray((await rpc(team, 'uat_tasks')).tasks));
});

test('scoped planner windows and patches protect data outside the selected tab and range', async () => {
  await db.query("update public.uat_members set planner_tabs = array['w','c'] where user_id = $1", [team]);
  const work = { id: 'window-work', n: 'Inside window', a: ['staff'], src: 'team', s: '2026-11-15', e: '2026-11-18', h: 1 };
  const distant = { ...work, id: 'window-distant', s: '2027-04-01', e: '2027-04-02' };
  const before = {
    ...state, w: [work, distant],
    t: [{ id: 'window-clip', n: 'Clip' }, { id: 'closed-clip', n: 'Closed', done: 1 }],
    o: [{ tid: 'window-clip', k: '2026-11-17', n: 1 }, { tid: 'window-clip', k: '2027-04-01', n: 1, st: 'รอตรวจ' }],
  };
  await db.query('update public.uat_planner set state = $1 where id', [before]);
  await applyScopedMigrations();

  const dates = ['2026-11-16', '2026-11-20'];
  const calendar = await rpc(team, 'uat_planner_slice', ['c', ...dates]);
  assert.deepEqual(calendar.state.t.map(clip => clip.id), ['window-clip']);
  assert.deepEqual(calendar.state.o.map(row => row.k), ['2026-11-17']);
  assert.deepEqual(calendar.state.w, []);
  assert(!calendar.export_tables.includes('w'));
  const view = await rpc(team, 'uat_planner_slice', ['w', ...dates]);
  assert.deepEqual(view.state.t, []);
  assert.deepEqual(view.state.w, [work]);
  assert.deepEqual(view.export_tables, ['w']);
  await assert.rejects(rpc(team, 'uat_planner_slice', ['tm', ...dates]), { code: '42501' });
  await assert.rejects(rpc(team, 'uat_planner_read'), { code: '42501' });
  await assert.rejects(rpc(team, 'uat_planner_read_tab', ['w']), { code: '42501' });
  await assert.rejects(rpc(team, 'uat_planner_save', [view.version, before]), { code: '42501' });

  const patch = { w: { upsert: [{ ...work, h: 2 }], remove: [] } };
  await assert.rejects(rpc(team, 'uat_planner_patch', [view.version, 'c', patch]), { code: '42501' });
  const changed = await rpc(team, 'uat_planner_patch', [view.version, 'w', patch]);
  assert.equal(changed.version, view.version + 1);
  await assert.rejects(rpc(team, 'uat_planner_patch', [view.version, 'w', patch]), { code: 'PT409' });
  const stored = (await db.query('select state from public.uat_planner where id')).rows[0].state;
  assert.deepEqual(stored.o, before.o);
  assert.deepEqual(stored.w, [{ ...work, h: 2 }, distant]);
  const tasks = (await rpc(team, 'uat_tasks_active')).tasks;
  assert(tasks.some(task => task.id === 'work:window-distant'));

  const renamed = await rpc(admin, 'uat_planner_patch', [changed.version, 'c', {
    st: state.st.map(status => status.n === 'รอตรวจ' ? { ...status, n: 'พร้อมตรวจ' } : status),
    status_changes: [{ from: 'รอตรวจ', to: 'พร้อมตรวจ' }],
  }]);
  const far = await rpc(admin, 'uat_planner_slice', ['c', '2027-04-01', '2027-04-02']);
  assert.equal(far.state.o[0].st, 'พร้อมตรวจ');
  await assert.rejects(rpc(admin, 'uat_planner_patch', [renamed.version, 'c', {
    t: { upsert: [], remove: ['closed-clip'] },
  }]), { code: '42501' });
  const dropped = await rpc(admin, 'uat_planner_patch', [renamed.version, 'l', {
    t: { upsert: [], remove: ['window-clip'] },
  }]);
  assert.equal(dropped.can_restore, true);
  const restored = await rpc(admin, 'uat_planner_restore_scoped', [dropped.version, 'l']);
  assert(!('state' in restored));
  assert.equal((await rpc(admin, 'uat_planner_slice', ['c','2027-04-01','2027-04-02'])).state.o[0].st, 'พร้อมตรวจ');
});

test('scoped planner writes carry a calendar clip and its assignments through the full lifecycle', async () => {
  await applyScopedMigrations();
  const originalWeek = [1, 2, 3, 4, 5];
  await db.query('update public.uat_planner set state = $1 where id', [{ ...state, cfg: { wd: originalWeek } }]);
  await db.query("update public.uat_members set planner_tabs = array['w','c'] where user_id = $1", [team]);
  const firstDay = '2026-11-17';
  const clearedDay = '2026-11-18';
  const movedDay = '2026-11-19';
  const dates = ['2026-11-16', '2026-11-20'];
  const clipId = 'scoped-lifecycle';
  const channel = { id: 'scoped-lifecycle-channel', n: 'QA channel', c: '#223344', on: 1 };
  const clip = {
    id: clipId, n: 'QA calendar clip', chs: [channel.id], c: '#445566',
    f: 'w', d: [], dt: [firstDay, clearedDay], st: 'รอตรวจ', ded: ['staff'], eh: 1.5,
  };
  const assigned = { tid: clipId, k: firstDay, n: 1, ed: ['staff'], edx: 1, note: 'มอบหมายแล้ว' };
  const cleared = { tid: clipId, k: clearedDay, n: 1, ed: [], edx: true, note: 'ยกเลิกคนตัดเฉพาะวันนี้' };
  const rowKey = row => `${row.tid}|${row.k}|${row.n}`;
  const taskId = day => `clip:${clipId}:${day}:1`;
  const changes = (upsert = [], remove = []) => ({ upsert, remove });
  const view = (user, tab) => rpc(user, 'uat_planner_slice', [tab, ...dates]);
  const tasks = async user => (await rpc(user, 'uat_tasks_active')).tasks.filter(task => task.id.startsWith(`clip:${clipId}:`));
  const save = (user, version, tab, delta) => rpc(user, 'uat_planner_patch', [version, tab, delta]);
  const initial = await view(admin, 'c');

  const created = await save(admin, initial.version, 'c', {
    ch: changes([channel]), t: changes([clip]), o: changes([assigned, cleared]),
  });
  assert.deepEqual((await tasks(team)).map(task => task.id), [taskId(firstDay)]);
  assert.deepEqual(await tasks(other), []);
  assert((await view(team, 'c')).state.t.some(item => item.id === clipId));
  const noted = { ...assigned, note: 'ผู้รับผิดชอบบันทึกเอง' };
  const editedByTeam = await save(team, created.version, 'c', { o: changes([noted]) });
  assert.equal((await tasks(team))[0].description, noted.note);
  for (const row of [{ ...cleared, note: 'ไม่ได้รับมอบหมาย' }, { ...noted, ed: [] }, { ...noted, st: 'ลงแล้ว' }]) {
    await assert.rejects(save(team, editedByTeam.version, 'c', { o: changes([row]) }), {
      code: '42501', message: 'planner_forbidden',
    });
  }

  const onNewDay = { ...noted, k: movedDay };
  const movedClip = { ...clip, dt: [clearedDay, movedDay] };
  const moved = await save(admin, editedByTeam.version, 'c', {
    t: changes([movedClip]), o: changes([onNewDay], [rowKey(assigned)]),
  });
  assert.deepEqual((await tasks(team)).map(task => task.id), [taskId(movedDay)]);
  const edited = { ...onNewDay, et: firstDay, ete: clearedDay, oeh: 2.25 };
  const changedWeek = [...originalWeek, 6];
  const scheduled = await save(admin, moved.version, 'ec', { o: changes([edited]), cfg: { wd: changedWeek } });
  for (const tab of ['l', 'c', 's', 'e', 'ec', 'k', 'tm']) {
    const snapshot = await view(admin, tab);
    assert.equal(snapshot.version, scheduled.version);
    assert.deepEqual(snapshot.state.o.find(row => row.tid === clipId && row.k === movedDay), edited);
  }
  assert.deepEqual((await view(admin, 'e')).state.cfg.wd, changedWeek);
  assert((await tasks(team))[0].due_at.startsWith(clearedDay));

  const closedClip = { ...movedClip, done: 1 };
  const closed = await save(admin, scheduled.version, 'l', { t: changes([closedClip]) });
  assert(!(await view(admin, 'c')).state.t.some(item => item.id === clipId));
  assert.deepEqual((await view(admin, 'd')).state.t.find(item => item.id === clipId), closedClip);
  assert.deepEqual(await tasks(team), []);

  const archived = await save(admin, closed.version, 'd', { t: changes([], [clipId]) });
  assert(!(await view(admin, 'd')).state.t.some(item => item.id === clipId));
  assert((await view(admin, 'c')).can_restore);
  await assert.rejects(rpc(team, 'uat_planner_restore_scoped', [archived.version, 'c']), { code: '42501' });
  const restoredArchive = await rpc(admin, 'uat_planner_restore_scoped', [archived.version, 'c']);
  const reopened = await save(admin, restoredArchive.version, 'd', { t: changes([{ ...closedClip, done: 0 }]) });
  assert.deepEqual((await view(admin, 'c')).state.o.filter(row => row.tid === clipId), [cleared, edited]);
  assert.deepEqual((await tasks(team)).map(task => task.id), [taskId(movedDay)]);

  const removed = await save(admin, reopened.version, 'c', {
    t: changes([], [clipId]), o: changes([], [rowKey(cleared), rowKey(edited)]),
  });
  assert(removed.can_restore);
  assert.deepEqual(await tasks(team), []);
  await rpc(admin, 'uat_planner_restore_scoped', [removed.version, 'c']);
  const afterRestore = await view(admin, 'c');
  assert.deepEqual(afterRestore.state.o.filter(row => row.tid === clipId), [cleared, edited]);
  assert.equal(afterRestore.can_restore, false);
  assert.deepEqual((await tasks(team)).map(task => task.id), [taskId(movedDay)]);
  await save(admin, afterRestore.version, 'e', { cfg: { wd: originalWeek } });
  assert.deepEqual((await view(admin, 'ec')).state.cfg.wd, originalWeek);
});

test('planner-only release disables cash RPCs and receipt policies even for cash roles', async () => {
  const migration = new URL('../supabase/migrations/20261115214048_uat_disable_cash_api.sql', import.meta.url);
  await db.exec(await readFile(migration, 'utf8'));
  await assert.rejects(rpc(team, 'uat_cash_list'), { code: '42501' });
  await assert.rejects(rpc(team, 'uat_receipt_allowed', ['staff/sample.pdf', false]), { code: '42501' });
  const { rows } = await db.query("select policyname from pg_policies where schemaname = 'storage' and policyname in ('uat_receipt_upload','uat_receipt_download')");
  assert.equal(rows.length, 0);
});

